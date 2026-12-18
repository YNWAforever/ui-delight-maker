import { callbackCode, callbackPreviewEnabled } from "@/server/native-ops/callback-code.server";
import { z } from "zod";
import { createHash } from "node:crypto";
import { query, queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { createTask } from "@/server/repositories/tasks";
import {
  campaignPilotEnabled,
  readSession,
  unavailable,
} from "@/server/repositories/campaign-sessions";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { callbackNotHeld, lockContactHolds } from "./callback-holds.server";

export const callbackRequest = z.strictObject({
  campaignId: z.uuid(),
  sessionId: z.uuid(),
  version: z.string().length(64),
  memberIds: z.array(z.uuid()).min(1).max(100),
  ownerId: z.string().min(1),
  dueDate: z.iso.date(),
  receiptId: z.uuid(),
});

const historicalLinkScope = "campaign.callback.historical-link";
export type HistoricalCallbackLinkResult =
  | { status: "linked"; receipt: string }
  | { status: "unavailable" };

function historicalMemberId(description: string | null) {
  if (!description) return null;
  const matches = [...description.matchAll(/Campaign member:\s*([^\s]+)/g)];
  if (matches.length !== 1) return null;
  const parsed = z.uuid().safeParse(matches[0][1]);
  return parsed.success ? parsed.data.toLowerCase() : null;
}

/**
 * Links one pre-existing consultation task to the verified campaign member.
 * Historical links use their own receipt and never claim a saved callback review.
 */
export async function linkHistoricalCallback(
  owner: string,
  taskId: string,
): Promise<HistoricalCallbackLinkResult> {
  if (!z.string().trim().min(1).safeParse(owner).success || !z.uuid().safeParse(taskId).success)
    return { status: "unavailable" };
  return transaction(async (db) => {
    const profile = await queryOne<{ role: string; status: string }>(
      "select role,status from profiles where id=$1",
      [owner],
      db,
    );
    if (!profile || profile.role !== "sales" || profile.status !== "active")
      return { status: "unavailable" };
    const task = await queryOne<{
      id: string;
      description: string | null;
      assigned_to: string | null;
    }>("select id,description,assigned_to from tasks where id=$1 for update", [taskId], db);
    if (!task || task.assigned_to !== owner) return { status: "unavailable" };
    const memberId = historicalMemberId(task.description);
    if (!memberId) return { status: "unavailable" };
    const member = await queryOne<{
      campaign_id: string;
      follow_up_owner: string | null;
      follow_up_status: string;
      campaign_owner: string | null;
    }>(
      `select m.campaign_id,m.follow_up_owner,m.follow_up_status,c.owner campaign_owner
       from campaign_members m join campaigns c on c.id=m.campaign_id
       where m.id=$1 for update of m`,
      [memberId],
      db,
    );
    if (
      !member ||
      member.follow_up_owner !== owner ||
      member.follow_up_status !== "task_created" ||
      member.campaign_owner !== owner
    )
      return { status: "unavailable" };
    const participation = await query<{ session_id: string; campaign_id: string }>(
      `select p.session_id,p.campaign_id
       from campaign_participation p
       join campaign_sessions s on s.id=p.session_id and s.campaign_id=p.campaign_id
       where p.member_id=$1 and p.campaign_id=$2
         and p.consultation and not p.unresolved and p.registration<>'cancelled'
         and not exists(select 1 from campaign_report_issues issue
           where issue.session_id=s.id and issue.resolved_at is null)`,
      [memberId, member.campaign_id],
      db,
    );
    if (participation.length !== 1) return { status: "unavailable" };
    const { session_id: sessionId, campaign_id: campaignId } = participation[0];
    const existing = await query<{
      task_id: string;
      actor_id: string;
      campaign_id: string;
      session_id: string;
      member_id: string;
      callback_review_id: string | null;
      creation_receipt_id: string | null;
      historical_link_receipt_id: string | null;
    }>(
      `select task_id,actor_id,campaign_id,session_id,member_id,
        callback_review_id,creation_receipt_id,historical_link_receipt_id
       from callback_task_links where task_id=$1 or member_id=$2 for update`,
      [taskId, memberId],
      db,
    );
    const existingTaskLink = existing.find((link) => link.task_id === taskId);
    if (existingTaskLink) {
      if (
        existingTaskLink.historical_link_receipt_id &&
        existingTaskLink.actor_id === owner &&
        existingTaskLink.member_id === memberId &&
        existingTaskLink.campaign_id === campaignId &&
        existingTaskLink.session_id === sessionId &&
        existingTaskLink.callback_review_id === null &&
        existingTaskLink.creation_receipt_id === null
      ) {
        const saved = await queryOne<{ id: string }>(
          `select id from command_receipts
           where id=$1 and scope=$2 and actor_id=$3 and idempotency_key=$4
             and result->>'status'='linked'`,
          [existingTaskLink.historical_link_receipt_id, historicalLinkScope, owner, taskId],
          db,
        );
        if (saved) return { status: "linked", receipt: saved.id };
      }
      return { status: "unavailable" };
    }
    if (existing.some((link) => link.member_id === memberId)) return { status: "unavailable" };
    const claim = await claimCommandReceipt<{ status: "linked" }>(db, {
      scope: historicalLinkScope,
      actorId: owner,
      idempotencyKey: taskId,
      payload: { taskId, memberId, campaignId, sessionId },
    });
    if (claim.kind !== "new") return { status: "unavailable" };
    await db.query(
      `insert into callback_task_links
        (task_id,callback_review_id,creation_receipt_id,historical_link_receipt_id,actor_id,campaign_id,session_id,member_id)
       values($1,null,null,$2,$3,$4,$5,$6)`,
      [taskId, claim.id, owner, campaignId, sessionId, memberId],
    );
    await completeCommandReceipt(db, claim.id, {
      status: "linked",
      taskId,
      memberId,
      campaignId,
      sessionId,
    });
    return { status: "linked", receipt: claim.id };
  });
}

async function candidates(ctx: RequestAuthorization, sessionId: string, db?: Queryable) {
  if (!campaignPilotEnabled()) return unavailable();
  if (db) await lockContactHolds(db);
  const s = await readSession(ctx, sessionId, db, true);
  const actor = ctx.actor.profileId;
  requireResolvedCapability(ctx, "tasks.create", {
    resourceType: "campaign",
    resourceId: s.campaign_id,
    ownerProfileId: actor,
  });
  const items = await query<{ id: string; label: string }>(
    `select m.id,coalesce(nullif(person.display_name,''),person.email,'Participant '||left(m.id::text,8)) label from campaign_participation p join campaign_members m on m.id=p.member_id join campaign_private_people person on person.member_id=m.id
 where p.session_id=$1 and p.consultation and not p.unresolved and p.registration<>'cancelled'
 and m.follow_up_status='not_started' and coalesce(m.follow_up_owner,$2)=$2 and m.contact_id is null and m.account_id is null
 and ${callbackNotHeld("m.id", "person.email", "m.raw_phone")}
 order by m.id` + (db ? " for update of m" : ""),
    [s.id, actor],
    db,
  );
  const version = createHash("sha256")
    .update(JSON.stringify([s.id, s.report_version, actor, items]))
    .digest("hex");
  return { items, version, ownerId: actor, campaignId: s.campaign_id, title: s.title };
}
export async function listConsultations(ctx: RequestAuthorization, sessionId: string) {
  const batch = await candidates(ctx, sessionId);
  const showCode = callbackPreviewEnabled() && ctx.actor.role === "sales";
  return {
    ...batch,
    items: batch.items.map((row) => ({
      ...row,
      code: showCode ? callbackCode(batch.ownerId, sessionId, row.id) : null,
    })),
  };
}
export async function saveCallbacks(
  ctx: RequestAuthorization,
  request: z.infer<typeof callbackRequest>,
) {
  const input = callbackRequest.parse(request);
  if (
    input.ownerId !== ctx.actor.profileId ||
    new Set(input.memberIds).size !== input.memberIds.length
  )
    return unavailable();
  return transaction(async (db) => {
    const batch = await candidates(ctx, input.sessionId, db);
    if (batch.campaignId !== input.campaignId) return unavailable();
    return applyCallbacks(db, batch, input);
  });
}
export async function saveOneCallback(
  ctx: RequestAuthorization,
  db: Queryable,
  request: {
    campaignId: string;
    sessionId: string;
    memberId: string;
    dueDate: string;
    receiptId: string;
  },
) {
  const batch = await candidates(ctx, request.sessionId, db);
  if (batch.campaignId !== request.campaignId) return unavailable();
  const input = callbackRequest.parse({
    campaignId: request.campaignId,
    sessionId: request.sessionId,
    receiptId: request.receiptId,
    ownerId: ctx.actor.profileId,
    version: batch.version,
    dueDate: request.dueDate,
    memberIds: [request.memberId],
  });
  const result = await applyCallbacks(db, batch, input, true);
  if (result.created !== 1) return unavailable();
  const receipt = await db.query<{ id: string }>(
    "select id from command_receipts where scope='campaign.selected.callbacks' and actor_id=$1 and idempotency_key=$2 and result is not null",
    [ctx.actor.profileId, request.receiptId],
  );
  if (!receipt.rows[0]) return unavailable();
  return receipt.rows[0].id;
}
async function applyCallbacks(
  db: Queryable,
  batch: Awaited<ReturnType<typeof candidates>>,
  input: z.infer<typeof callbackRequest>,
  confirmedSingle = false,
) {
  const receipt = await claimCommandReceipt<{ created: number; skipped: number }>(db, {
    scope: "campaign.selected.callbacks",
    actorId: input.ownerId,
    idempotencyKey: input.receiptId,
    payload: input,
  });
  if (receipt.kind === "replay") return receipt.result;
  if (batch.version !== input.version) throw new Error("Refresh the consultation list first");
  for (const id of input.memberIds) {
    const row = batch.items.find((r) => r.id === id);
    if (!row) return unavailable();
    const task = await createTask(
      {
        title: ("Consultation · " + batch.title).slice(0, 160),
        description: row.label + "\nCampaign member: " + id,
        assigned_to: input.ownerId,
        due_date: input.dueDate,
        priority: "medium",
      },
      db,
    );
    await db.query(
      "update campaign_members set follow_up_owner=$2,follow_up_status='task_created' where id=$1",
      [id, input.ownerId],
    );
    if (confirmedSingle && process.env.CLIENTOPS_CALLBACK_OUTCOMES === "true") {
      await db.query(
        `insert into callback_task_links(task_id,callback_review_id,creation_receipt_id,actor_id,campaign_id,session_id,member_id)
         values($1,$2,$3,$4,$5,$6,$7)`,
        [
          task.id,
          input.receiptId,
          receipt.id,
          input.ownerId,
          input.campaignId,
          input.sessionId,
          id,
        ],
      );
    }
  }
  const result = { created: input.memberIds.length, skipped: 0 };
  await completeCommandReceipt(db, receipt.id, result);
  return result;
}
