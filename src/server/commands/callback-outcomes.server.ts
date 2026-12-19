import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { outcomeInput } from "@/lib/callback-outcome";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { callbackCode } from "@/server/native-ops/callback-code.server";
import { unavailable } from "@/server/repositories/campaign-sessions";
import { updateTask } from "@/server/repositories/tasks";
import { holdContact, lockContactHolds } from "./callback-holds.server";
import { sealPreview } from "./draft-preview.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import {
  access,
  effectFor,
  key,
  linked,
  openOutcome,
  reference,
  stamp,
  type LinkedTask,
  type prepareOutcomeInput,
} from "./callback-eligibility.server";

export { outcomesEnabled, prepareOutcomeInput } from "./callback-eligibility.server";

const scope = "campaign.callback.outcome";
type StoredOutcome = {
  outcome: z.infer<typeof outcomeInput>["outcome"];
  status: LinkedTask["status"];
  due: string | null;
  version: number;
  qualification_review: boolean;
};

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
  const [row] = await linked(current, db, record.task_id, { lock });
  if (!row || row.version !== record.version || row.held) return unavailable();
  return {
    current,
    row,
    stamp: stamp(row),
    code: callbackCode(owner, row.session_id, row.member_id),
  };
}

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
      if (!saved || !(await linked(current, db, saved.task_id, { history: true })).length)
        return unavailable();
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

// Acquire the grant last, after linked() locks the session and campaign.
// FOR SHARE blocks revocation through commit but cannot stop time passing.
async function lockOutcomeGrant(db: Queryable, owner: string) {
  const grant = await queryOne(
    "select 1 from campaign_pilot_access where profile_id=$1 and can_reconcile and expires_at>clock_timestamp() for share",
    [owner],
    db,
  );
  if (!grant) return unavailable();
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
    await lockOutcomeGrant(db, owner);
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
    const [row] = await linked(current, db, review.task_id, {
      lock: action === "save",
      history: review.state === "saved",
    });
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
    const { input, effect } = openOutcome(current, row, id, review.sealed, current.today);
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
    await lockOutcomeGrant(db, owner);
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
       where id=$1 and state='pending' and expires_at>clock_timestamp()
         and exists (select 1 from campaign_pilot_access g where g.profile_id=callback_outcome_reviews.actor_id
           and g.can_reconcile and g.expires_at>clock_timestamp()) returning id`,
        [id, ticket.id],
        db,
      ))
    )
      return unavailable();
    return { kind: "saved" as const, receipt: ticket.id };
  });
}
