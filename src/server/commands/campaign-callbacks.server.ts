import { callbackCode, callbackPreviewEnabled } from "@/server/native-ops/callback-code.server";
import { z } from "zod";
import { createHash } from "node:crypto";
import { query, transaction, type Queryable } from "@/server/db/neon.server";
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
