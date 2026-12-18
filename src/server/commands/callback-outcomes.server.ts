import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { outcomeEffect, outcomeInput } from "@/lib/callback-outcome";
import { requireResolvedCapability } from "@/server/auth/authorization.server";
import { query, queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { callbackCode } from "@/server/native-ops/callback-code.server";
import { visible } from "@/server/native-ops/briefing-access.server";
import { canUseWorkforce } from "@/server/native-ops/workforce.server";
import { readSession, unavailable } from "@/server/repositories/campaign-sessions";
import { updateTask } from "@/server/repositories/tasks";
import { callbackNotHeld, holdContact, lockContactHolds } from "./callback-holds.server";
import { openPreview, previewKey, sealPreview } from "./draft-preview.server";
import { draftAccess } from "./lead-draft.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";

export const outcomesEnabled = () => process.env.CLIENTOPS_CALLBACK_OUTCOMES === "true";
export const prepareOutcomeInput = z.strictObject({
  reference: z.string().regex(/^[a-f0-9]{64}$/),
  details: outcomeInput,
  correct: z.literal(true).optional(),
});
const snapshot = prepareOutcomeInput.extend({ stamp: z.string() });
const scope = "campaign.callback.outcome";
type Access = Awaited<ReturnType<typeof draftAccess>>;
type LinkedTask = {
  task_id: string;
  campaign_id: string;
  session_id: string;
  member_id: string;
  title: string;
  campaign: string;
  session: string;
  status: "open" | "in_progress" | "done";
  due: string | null;
  version: number;
  evidence: string;
  held: boolean;
  lead_linked: boolean;
  can_hold_email: boolean;
  can_hold_whatsapp: boolean;
};
type StoredOutcome = {
  outcome: z.infer<typeof outcomeInput>["outcome"];
  status: LinkedTask["status"];
  due: string | null;
  version: number;
  qualification_review: boolean;
};

async function access(owner: string, db: Queryable) {
  if (!outcomesEnabled()) return unavailable();
  const result = await draftAccess(owner, db, "no key update");
  if (!canUseWorkforce(result.auth, "callback")) return unavailable();
  const clock = await queryOne<{ timezone: string; today: string }>(
    `select zone.name timezone,(clock_timestamp() at time zone zone.name)::date::text today
     from profiles p join pg_timezone_names zone on zone.name=coalesce(p.timezone,'Asia/Singapore')
     where p.id=$1`,
    [owner],
    db,
  );
  return clock ? { ...result, ...clock } : unavailable();
}

async function linked(current: Access, db: Queryable, taskId: string | null, lock = false) {
  const rows = await query<LinkedTask>(
    `select t.id task_id,l.campaign_id,l.session_id,l.member_id,t.title,c.name campaign,s.title session,
     t.status,t.due_date::text due,coalesce((select max(o.version) from callback_outcomes o where o.task_id=t.id),0) version,
     jsonb_build_array(t.title,t.status,t.due_date,t.assigned_to,m.follow_up_status,m.follow_up_owner,
       p.evidence_version,s.report_version,s.finalized_at)::text evidence,
     not (${callbackNotHeld("m.id", "person.email", "m.raw_phone")}) held,
     exists(select 1 from sales_consultation_leads link where link.member_id=m.id) lead_linked,
     nullif(campaign_endpoint('email',person.email),'') is not null can_hold_email,
     exists(select 1 from campaign_channel_permissions permission where permission.channel='whatsapp'
       and permission.permitted and permission.withdrawn_at is null
       and campaign_endpoint('whatsapp',permission.endpoint)=campaign_endpoint('whatsapp',m.raw_phone)) can_hold_whatsapp
     from callback_task_links l join tasks t on t.id=l.task_id
     left join callback_reviews r on r.id=l.callback_review_id and r.receipt_id=l.creation_receipt_id and r.state='saved'
     left join command_receipts hr on hr.id=l.historical_link_receipt_id
       and hr.scope='campaign.callback.historical-link' and hr.actor_id=l.actor_id
       and hr.idempotency_key=l.task_id::text and hr.result->>'status'='linked'
     join campaigns c on c.id=l.campaign_id join campaign_sessions s on s.id=l.session_id
     join campaign_members m on m.id=l.member_id and m.campaign_id=l.campaign_id
     join campaign_participation p on p.member_id=m.id and p.session_id=s.id
     left join campaign_private_people person on person.member_id=m.id
     where l.actor_id=$1 and t.assigned_to=$1 and m.follow_up_owner=$1 and c.owner=$1
     and ((l.callback_review_id is not null and l.creation_receipt_id is not null and r.id is not null)
       or (l.callback_review_id is null and l.creation_receipt_id is null and hr.id is not null))
     and p.consultation and not p.unresolved and p.registration<>'cancelled'
     and not exists(select 1 from campaign_report_issues issue where issue.session_id=s.id and issue.resolved_at is null)
     and ($2::uuid is null or t.id=$2)
     and (t.status<>'done' or exists(select 1 from callback_outcomes o where o.task_id=t.id))
     order by t.due_date nulls last,t.id limit 50 ${lock ? "for update of t,m,p,s" : ""}`,
    [current.c.owner, taskId],
    db,
  );
  const visibleRows: LinkedTask[] = [];
  for (const row of rows) {
    try {
      await readSession(current.auth, row.session_id, db, true);
      if (
        !visible(current.auth, "campaign", row.campaign_id) ||
        !visible(current.auth, "campaign_session", row.session_id) ||
        !visible(current.auth, "campaign_member", row.member_id) ||
        !visible(current.auth, "task", row.task_id)
      )
        throw new Error("Callback unavailable");
      for (const [resourceType, resourceId] of [
        ["task", row.task_id],
        ["campaign_member", row.member_id],
      ]) {
        requireResolvedCapability(current.auth, "tasks.view", {
          resourceType,
          resourceId,
          ownerProfileId: current.c.owner,
        });
        requireResolvedCapability(current.auth, "tasks.update", {
          resourceType,
          resourceId,
          ownerProfileId: current.c.owner,
        });
      }
      visibleRows.push(row);
    } catch (error) {
      if (taskId) throw error;
    }
  }
  return visibleRows;
}

export async function interestedConsultation(
  owner: string,
  receipt: string,
  db: Queryable,
  lock = false,
) {
  const current = await access(owner, db);
  if (lock) await lockContactHolds(db);
  const record = await queryOne<{ task_id: string; version: number }>(
    `select r.task_id,o.version from callback_outcome_reviews r
     join callback_outcomes o on o.review_id=r.id and o.task_id=r.task_id and o.actor_id=r.actor_id
     join command_receipts cr on cr.id=r.receipt_id and cr.scope=$4 and cr.actor_id=r.actor_id
     where r.actor_id=$1 and r.consent_digest=$2 and r.state='saved' and r.receipt_id=$3 and o.outcome='interested'
     and cr.result->>'outcome'='interested' and cr.result->>'version'=o.version::text`,
    [owner, current.binding, receipt, scope],
    db,
  );
  if (!record) return unavailable();
  const [row] = await linked(current, db, record.task_id, lock);
  if (!row || row.version !== record.version || row.held) return unavailable();
  return {
    current,
    row,
    stamp: stamp(row),
    code: callbackCode(owner, row.session_id, row.member_id),
  };
}

const stamp = (row: LinkedTask) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        row.evidence,
        row.version,
        row.held,
        row.lead_linked,
        row.can_hold_email,
        row.can_hold_whatsapp,
      ]),
    )
    .digest("hex");
const reference = (current: Access, row: LinkedTask) =>
  previewKey(current.c.key, [
    "callback-outcome-ref",
    current.c.owner,
    current.binding,
    row.task_id,
    stamp(row),
  ]).toString("hex");
const key = (current: Access, id: string) =>
  previewKey(current.c.key, [
    "callback-outcome-review",
    current.c.owner,
    current.c.client,
    current.binding,
    id,
  ]);
const label = (value: string) => value.trim().slice(0, 160);

export async function listOutcomeTasks(owner: string, receipt?: string) {
  return transaction(async (db) => {
    const current = await access(owner, db);
    if (receipt) {
      const saved = await queryOne<{ task_id: string; receipt: string; result: StoredOutcome }>(
        `select r.task_id,cr.id receipt,cr.result from callback_outcome_reviews r
         join command_receipts cr on cr.id=r.receipt_id and cr.scope=$4 and cr.actor_id=r.actor_id
         where r.actor_id=$1 and r.consent_digest=$2 and r.state='saved' and r.receipt_id=$3`,
        [owner, current.binding, receipt, scope],
        db,
      );
      if (!saved || !(await linked(current, db, saved.task_id)).length) return unavailable();
      const { status, ...details } = saved.result;
      return { status: "saved", receipt: saved.receipt, task_status: status, ...details };
    }
    return {
      status: "choose",
      items: (await linked(current, db, null)).map((row) => ({
        code: callbackCode(owner, row.session_id, row.member_id),
        campaign: label(row.campaign),
        session: label(row.session),
        status: row.status,
        due_date: row.due,
        timezone: current.timezone,
        restricted: row.held,
        version: row.version,
        reference: reference(current, row),
      })),
    };
  });
}

function effectFor(row: LinkedTask, input: z.infer<typeof prepareOutcomeInput>, today: string) {
  if (
    (row.status === "done" && (!input.correct || input.details.next_date)) ||
    (input.correct && !row.version)
  )
    return unavailable();
  if (row.held && input.details.next_date) return unavailable();
  return outcomeEffect(input.details, today);
}

export async function prepareOutcome(owner: string, input: z.infer<typeof prepareOutcomeInput>) {
  return transaction(async (db) => {
    const current = await access(owner, db);
    await db.query("select pg_advisory_xact_lock(hashtext($1))", [scope + owner]);
    const matches = (await linked(current, db, null)).filter(
      (row) => reference(current, row) === input.reference,
    );
    if (matches.length !== 1) return unavailable();
    const row = matches[0];
    effectFor(row, input, current.today);
    const id = randomUUID();
    await db.query(
      `update callback_outcome_reviews set state='superseded',sealed=null
       where task_id=$1 and actor_id=$2 and state='pending'`,
      [row.task_id, owner],
    );
    const saved = await queryOne<{ expires_at: Date }>(
      `insert into callback_outcome_reviews(id,task_id,actor_id,consent_digest,sealed,expires_at)
       values($1,$2,$3,$4,$5,clock_timestamp()+interval '1 hour') returning expires_at`,
      [
        id,
        row.task_id,
        owner,
        current.binding,
        sealPreview(key(current, id), { ...input, stamp: stamp(row) }),
      ],
      db,
    );
    return {
      status: "awaiting_browser",
      saved: false,
      expires_at: saved?.expires_at,
      review_url: current.c.origin + "/api/callback-outcome-review?id=" + id,
    };
  });
}

export async function reviewOutcome(
  owner: string,
  id: string,
  action?: "save" | "cancel" | "receipt",
) {
  return transaction(async (db) => {
    const current = await access(owner, db);
    const review = await queryOne<{
      task_id: string;
      state: string;
      sealed: string | null;
      receipt_id: string | null;
    }>(
      `select task_id,state,sealed,receipt_id from callback_outcome_reviews
       where id=$1 and actor_id=$2 and consent_digest=$3
       and (state='saved' or (state='pending' and expires_at>clock_timestamp())) for update`,
      [id, owner, current.binding],
      db,
    );
    if (!review) return unavailable();
    if (action === "save" && review.state === "pending") await lockContactHolds(db, true);
    const [row] = await linked(current, db, review.task_id, action === "save");
    if (!row) return unavailable();
    if (review.state === "saved" && review.receipt_id)
      return { kind: "saved" as const, receipt: review.receipt_id };
    if (!review.sealed || action === "receipt") return unavailable();
    if (action === "cancel") {
      await db.query(
        "update callback_outcome_reviews set state='cancelled',sealed=null where id=$1",
        [id],
      );
      return { kind: "cancelled" as const };
    }
    const input = snapshot.parse(openPreview(key(current, id), review.sealed));
    if (input.stamp !== stamp(row) || input.reference !== reference(current, row))
      return unavailable();
    const effect = effectFor(row, input, current.today);
    const preview = {
      code: callbackCode(owner, row.session_id, row.member_id),
      channelVerified:
        input.details.channel === "email" ? row.can_hold_email : row.can_hold_whatsapp,
      campaign: label(row.campaign),
      session: label(row.session),
      currentStatus: row.status,
      currentDue: row.due,
      timezone: current.timezone,
      details: input.details,
      status: row.status === "done" ? row.status : effect.status,
      due: row.status === "done" ? row.due : effect.due,
    };
    if (!action) return { kind: "preview" as const, ...preview };
    const ticket = await claimCommandReceipt(db, {
      scope,
      actorId: owner,
      idempotencyKey: id,
      payload: input,
    });
    if (ticket.kind !== "new") return unavailable();
    const version = row.version + 1;
    if (row.status !== "done") {
      await updateTask(row.task_id, { status: effect.status, due_date: effect.due }, db);
      await db.query("update campaign_members set follow_up_status=$2 where id=$1", [
        row.member_id,
        effect.member,
      ]);
    }
    if (input.details.outcome === "stop_contact" || input.details.outcome === "wrong_contact")
      await holdContact(
        db,
        id,
        row.member_id,
        input.details.outcome === "wrong_contact" ? "member" : (input.details.channel ?? "all"),
      );
    await db.query(
      `insert into callback_outcomes(task_id,version,review_id,actor_id,outcome,snapshot,correction_of)
       values($1,$2,$3,$4,$5,$6,$7)`,
      [
        row.task_id,
        version,
        id,
        owner,
        input.details.outcome,
        sealPreview(key(current, id), input.details),
        input.correct ? row.version : null,
      ],
    );
    const result: StoredOutcome = {
      outcome: input.details.outcome,
      status: preview.status,
      due: preview.due,
      version,
      qualification_review: Boolean(input.correct && row.lead_linked),
    };
    await completeCommandReceipt(db, ticket.id, result);
    if (
      !(await queryOne(
        `update callback_outcome_reviews set state='saved',sealed=null,receipt_id=$2
       where id=$1 and state='pending' and expires_at>clock_timestamp() returning id`,
        [id, ticket.id],
        db,
      ))
    )
      return unavailable();
    return { kind: "saved" as const, receipt: ticket.id };
  });
}
