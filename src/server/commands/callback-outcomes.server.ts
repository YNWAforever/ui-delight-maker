import { randomUUID } from "node:crypto";
import { requireResolvedCapability } from "@/server/auth/authorization.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import { clientSessionStepKey } from "@/server/native-ops/client-session-continuation.server";
import {
  decideCommercialReview,
  reviewPreparation,
  reviewStillLive,
  reviewStopped,
} from "./review-guard.server";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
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
  actionAvailability,
  actionTask,
  callbackNext,
  effectFor,
  key,
  linked,
  openOutcome,
  reference,
  reviewLink,
  stamp,
  type CallbackAvailability,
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

type Verification = { review_id: string; receipt: string };
export type VerifiedOutcome = Verification &
  Omit<StoredOutcome, "status"> & {
    status: "saved";
    task_status: StoredOutcome["status"];
    action_reference: string;
  };

const savedFields = z.object({
  status: z.enum(["done", "in_progress"]),
  due: z.iso.date().nullable(),
  qualification_review: z.boolean(),
});

export async function readActionOutcome(
  owner: string,
  actionReference: string,
  verification?: Verification,
): Promise<CallbackAvailability | VerifiedOutcome> {
  return transaction(async (db) => {
    const current = await access(owner, db);
    const taskId = await actionTask(owner, db, actionReference);
    if (!taskId) return { status: "unavailable" } as const;
    if (!verification) return actionAvailability(current, db, taskId);
    const result = await savedActionOutcome(
      db,
      owner,
      current.binding,
      taskId,
      actionReference,
      verification,
    );
    if (!result || !(await linked(current, db, taskId, { history: true })).length)
      return { status: "unavailable" } as const;
    return result;
  });
}

/** Caller must independently verify current task visibility, including completed work. */
export async function savedActionOutcome(
  db: Queryable,
  owner: string,
  binding: string,
  taskId: string,
  actionReference: string,
  verification: Verification,
): Promise<VerifiedOutcome | null> {
  // Verify this save, even after a subsequent correction or completion.
  // The current task grants visibility but does not supply historical facts.
  const saved = await queryOne<
    Verification & Pick<StoredOutcome, "outcome" | "version"> & { result: unknown }
  >(
    `select r.id review_id, cr.id receipt, o.outcome, o.version, cr.result
       from callback_outcome_reviews r
       join callback_outcomes o on o.review_id=r.id and o.task_id=r.task_id and o.actor_id=r.actor_id
       join command_receipts cr on cr.id=r.receipt_id and cr.actor_id=r.actor_id
         and cr.scope=$6 and cr.idempotency_key=r.id::text
         and cr.result->'outcome'=to_jsonb(o.outcome) and cr.result->'version'=to_jsonb(o.version)
       where r.actor_id=$1 and r.consent_digest=$2 and r.task_id=$3 and r.id=$4
         and r.receipt_id=$5 and r.state='saved'`,
    [owner, binding, taskId, verification.review_id, verification.receipt, scope],
    db,
  );
  const fields = savedFields.safeParse(saved?.result);
  if (!saved || !fields.success) return null;
  return {
    status: "saved" as const,
    receipt: saved.receipt,
    review_id: saved.review_id,
    action_reference: actionReference,
    version: saved.version,
    outcome: saved.outcome,
    task_status: fields.data.status,
    due: fields.data.due,
    qualification_review: fields.data.qualification_review,
  };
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
  const [row] = await linked(current, db, record.task_id, { lock });
  if (!row || row.version !== record.version || row.held) return unavailable();
  if (lock) await lockOutcomeGrant(db, owner);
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
export async function lockOutcomeGrant(db: Queryable, owner: string) {
  const grant = await queryOne(
    "select 1 from campaign_pilot_access where profile_id=$1 and can_reconcile and expires_at>clock_timestamp() for share",
    [owner],
    db,
  );
  if (!grant) return unavailable();
}

// The task, campaign, grant and any consultation parent and pending row
// must already be locked. A new override or first fallback permission can
// commit while waiting for those rows. Re-read on the same read-committed
// connection and require the original evidence to still be exact.
export async function recheckCallbackScope(
  db: Queryable,
  current: Awaited<ReturnType<typeof access>>,
  row: LinkedTask,
  leadId?: string | null,
) {
  const owner = current.c.owner;
  const fresh = await access(owner, db);
  if (fresh.binding !== current.binding || fresh.today !== current.today) return unavailable();
  const [verified] = await linked(fresh, db, row.task_id, { lock: true });
  if (
    !verified ||
    verified.held ||
    verified.pending_id !== row.pending_id ||
    stamp(verified) !== stamp(row)
  )
    return unavailable();
  const { reviewRelationships } =
    await import("@/server/native-ops/client-session-directory.server");
  const nodes = await reviewRelationships(fresh.auth, db, verified);
  const task = nodes.get(refFor(owner, "client-session:callback:" + row.task_id));
  if (task?.locator.source !== "callback") return unavailable();
  if (leadId) {
    if (nodes.get(refFor(owner, "client-session:lead:" + leadId))?.locator.source !== "lead")
      return unavailable();
    requireResolvedCapability(fresh.auth, "leads.update", {
      resourceType: "lead",
      resourceId: leadId,
      ownerProfileId: owner,
    });
  }
  const parent = task.parentReference;
  return {
    auth: fresh.auth,
    opportunity: parent && nodes.get(parent)?.locator.source === "deal" ? parent : null,
  };
}

function outcomeStep(
  owner: string,
  row: LinkedTask,
  reference: string,
  ref: string,
  pending?: ReturnType<typeof reviewLink> & { id: string },
) {
  const base = { owner: "You", due: row.due, reason: "Consultation callback" };
  const version = row.version + 1;
  return clientSessionStepKey(
    owner,
    ref,
    pending
      ? {
          ...base,
          action: "callback_outcome",
          expectation: { version, review_id: pending.id },
          label: callbackNext({ status: "review", ...pending }),
          link: {
            label: "Record callback outcome",
            audience: "you",
            url: pending.review_url,
            expires_at: pending.expires_at,
          },
        }
      : {
          ...base,
          action: "prepare_callback_outcome",
          expectation: { version },
          label: callbackNext({ status: "ready", reference }),
          call: {
            name: "prepare_callback_outcome",
            arguments: { action_reference: refFor(owner, "task:" + row.task_id), reference },
          },
        },
  );
}

function matchesOutcomeStep(
  db: Queryable,
  current: Awaited<ReturnType<typeof access>>,
  row: LinkedTask,
  pending?: ReturnType<typeof reviewLink> & { id: string },
) {
  const owner = current.c.owner;
  const task = refFor(owner, "client-session:callback:" + row.task_id);
  const fresh = reference(current, row);
  return async (step: string, pinned: boolean) => {
    const matches = (ref: string) =>
      step === outcomeStep(owner, row, fresh, ref) ||
      (pinned && !!pending && step === outcomeStep(owner, row, fresh, ref, pending));
    const { opportunity } = await recheckCallbackScope(db, current, row);
    return matches(task) || (!!opportunity && matches(opportunity));
  };
}

export const prepareOutcome = reviewPreparation(
  async (owner: string, input: z.infer<typeof prepareOutcomeInput>, request) => {
    return transaction(async (db) => {
      if (request) await db.query("set transaction isolation level read committed");
      const current = await access(owner, db);
      await db.query("select pg_advisory_xact_lock(hashtext($1))", [scope + owner]);
      const { action_reference } = input;
      const guided = action_reference !== undefined;
      if (request && !guided) return reviewStopped();
      // Resolve a standalone choice without locking unrelated sessions or taking
      // a session lock ahead of the task. Only the exact, locked read may authorize a write.
      let choice: LinkedTask | undefined;
      if (!guided) {
        const matches = (await linked(current, db, null, { resolveOnly: true })).filter(
          (row) => reference(current, row) === input.reference,
        );
        if (matches.length !== 1) return unavailable();
        choice = matches[0];
      }
      const taskId = guided ? await actionTask(owner, db, action_reference) : choice?.task_id;
      if (!taskId) return unavailable();
      await lockContactHolds(db);
      const locked = await linked(current, db, taskId, { lock: true });
      if (locked.length !== 1) return unavailable();
      let [row] = locked;
      if (guided && row.status === "done") return unavailable();
      await lockOutcomeGrant(db, owner);
      if (
        reference(current, row) !== input.reference ||
        (choice && choice.pending_id !== row.pending_id)
      )
        return unavailable();
      effectFor(row, input, current.today);
      let id: string = randomUUID();
      const pendingId = row.pending_id;
      if (request && (!pendingId || !row.pending_valid)) {
        const decision = await decideCommercialReview(
          db,
          current,
          request,
          "outcome",
          taskId,
          matchesOutcomeStep(db, current, row),
          null,
          () => false,
        );
        if (decision.status !== "create")
          return reviewStopped(decision.status === "gone" ? "gone" : "conflict");
        // Eligibility remains check_required until the existing expiry worker runs.
        if (pendingId) return reviewStopped("gone");
        id = decision.id;
      } else if (pendingId) {
        // A lock wait may outlast the pending review. Read the live sealed
        // facts and the earlier deadline again before returning any link.
        const pending = await queryOne<{ sealed: string; expires_at: string; deadline: Date }>(
          `select r.sealed,r.expires_at::text,least(r.expires_at,g.expires_at) deadline
         from callback_outcome_reviews r join campaign_pilot_access g on g.profile_id=r.actor_id
         where r.id=$1 and r.task_id=$2 and r.actor_id=$3 and r.consent_digest=$4
           and r.state='pending' and g.can_reconcile
           and least(r.expires_at,g.expires_at)>clock_timestamp() for update of r`,
          [pendingId, row.task_id, owner, current.binding],
          db,
        );
        if (!pending) return unavailable();
        if (!guided) {
          // A first fallback permission has no row to lock. Take a fresh snapshot
          // under the existing locks after waiting for the review, before replacing it.
          const refreshed = await linked(current, db, taskId);
          if (refreshed.length !== 1) return unavailable();
          [row] = refreshed;
          if (row.pending_id !== pendingId || reference(current, row) !== input.reference)
            return unavailable();
        }
        const prior = openOutcome(current, row, pendingId, pending.sealed, current.today).input;
        if (request) {
          const review = reviewLink(current, pendingId, pending.deadline);
          const decision = await decideCommercialReview(
            db,
            current,
            request,
            "outcome",
            taskId,
            matchesOutcomeStep(db, current, row, { ...review, id: pendingId }),
            { id: pendingId, expires_at: pending.deadline },
            () =>
              prior.correct === input.correct && isDeepStrictEqual(prior.details, input.details),
          );
          if (!("id" in decision)) return decision;
          await lockOutcomeGrant(db, owner);
          if (decision.status === "reuse") {
            if (!(await reviewStillLive(db, owner, "outcome", taskId, pendingId)))
              return reviewStopped("gone");
            return {
              ...review,
              review_id: pendingId,
              status: "awaiting_browser" as const,
              saved: false,
            };
          }
          if (decision.status !== "replace") return reviewStopped();
          id = decision.id;
        } else if (guided) {
          const review = reviewLink(current, pendingId, pending.deadline);
          if (prior.correct !== input.correct || !isDeepStrictEqual(prior.details, input.details))
            return {
              ...review,
              status: "review" as const,
              saved: false,
              next: "Inspect the existing review or cancel it before preparing different facts.",
            };
          return {
            ...review,
            review_id: pendingId,
            status: "awaiting_browser" as const,
            saved: false,
          };
        }
        // A standalone replacement is allowed only for the same live review
        // observed during resolution, even if the wait crossed a deadline.
        if (
          !request &&
          (!choice ||
            choice.pending_sealed !== pending.sealed ||
            choice.pending_expires_at !== pending.expires_at)
        )
          return unavailable();
        const replaced = await queryOne(
          `update callback_outcome_reviews set state='superseded',sealed=null
         where id=$1 and state='pending' and expires_at>clock_timestamp() returning id`,
          [pendingId],
          db,
        );
        if (!replaced) return unavailable();
      }
      const saved = await queryOne<{ expires_at: Date }>(
        `insert into callback_outcome_reviews(id,task_id,actor_id,consent_digest,sealed,expires_at)
       select $1,$2,$3,$4,$5,case when $6 then least(g.expires_at,clock_timestamp()+interval '1 hour')
         else clock_timestamp()+interval '1 hour' end
       from campaign_pilot_access g where g.profile_id=$3 and g.can_reconcile
         and g.expires_at>clock_timestamp() returning expires_at`,
        [
          id,
          row.task_id,
          owner,
          current.binding,
          sealPreview(key(current, id), { ...input, stamp: stamp(row) }),
          guided,
        ],
        db,
      );
      if (!saved) return unavailable();
      if (request) await lockOutcomeGrant(db, owner);
      return {
        status: "awaiting_browser",
        saved: false,
        review_id: id,
        review_url: current.c.origin + "/api/callback-outcome-review?id=" + id,
        expires_at: guided ? new Date(saved.expires_at).toISOString() : saved.expires_at,
      };
    });
  },
);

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
      expires_at: Date;
    }>(
      `select task_id,state,sealed,receipt_id,expires_at from callback_outcome_reviews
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
      channelVerified: Boolean(
        input.details.channel === "email" ? row.email_digest : row.whatsapp_digest,
      ),
      campaign: label(row.campaign),
      session: label(row.session),
      currentStatus: row.status,
      currentDue: row.due,
      timezone: current.timezone,
      details: input.details,
      status: row.status === "done" ? row.status : effect.status,
      due: row.status === "done" ? row.due : effect.due,
    };
    if (!action)
      return {
        kind: "preview" as const,
        ...preview,
        expires: new Date(review.expires_at).getTime(),
      };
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
    // An absent fallback permission has no row to lock. If one appeared
    // before holdContact ran, never commit a hold outside the sealed evidence.
    if (
      !(await queryOne(
        `update callback_outcome_reviews set state='saved',sealed=null,receipt_id=$2
       where id=$1 and state='pending' and expires_at>clock_timestamp()
         and not exists (select 1 from callback_contact_holds h where h.review_id=$1
           and h.channel<>'member' and h.endpoint_digest is distinct from
             case h.channel when 'email' then $3::text when 'whatsapp' then $4::text end)
         and exists (select 1 from campaign_pilot_access g where g.profile_id=callback_outcome_reviews.actor_id
           and g.can_reconcile and g.expires_at>clock_timestamp()) returning id`,
        [id, ticket.id, row.email_digest, row.whatsapp_digest],
        db,
      ))
    )
      return unavailable();
    return { kind: "saved" as const, receipt: ticket.id };
  });
}
