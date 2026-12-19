import { AdminError } from "@/lib/admin/errors";
import { businessDayAfter, capFollowUpDate } from "@/lib/guided-quotation-followthrough";
import { nativeCutover } from "@/lib/native-cutover";
import { OperationError } from "@/lib/operations/errors";
import { localDay } from "@/lib/sales-briefing";
import type { Profile, Task } from "@/lib/types";
import {
  loadAuthorizationForProfile,
  type RequestAuthorization,
  requireResolvedCapability,
} from "@/server/auth/authorization.server";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { readGuidedIssue, type GuidedIssue } from "./guided-quotation-issue.server";
import { createTask } from "@/server/repositories/tasks";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { denied } from "./sales-brief.server";
import { z } from "zod";
import { guidedQuoteSubject } from "./guided-quote-subject.server";

export const SEND_SCOPE = "sales.guided_quotation.send";
export const OUTCOME_SCOPE = "sales.guided_quotation.outcome";
export const sendPath = (id: string) => "/api/guided-quotation-send?id=" + id;
export const outcomePath = (id: string) => "/api/guided-quotation-outcome?id=" + id;

const channel = z.enum(["email", "whatsapp", "other"]);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const reviewProof = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  expires: z.number().int(),
});
const sendInput = z.strictObject({
  channel,
  reportedSentAt: z.iso.datetime({ offset: true }),
  followUpDate: date,
  externalReference: z.string().trim().min(1).max(120).optional(),
  correction: z.boolean().default(false),
  expectedSendId: z.union([z.uuid(), z.literal("none")]),
  review: reviewProof,
  idempotencyKey: z.uuid(),
});
const outcomeKind = z.enum([
  "no_response",
  "interested",
  "changes_requested",
  "client_indicated_acceptance",
  "declined",
  "wrong_contact",
]);
const outcomeInput = z.strictObject({
  kind: outcomeKind,
  summary: z.string().trim().min(1).max(1000).optional(),
  nextFollowUpDate: date.optional(),
  previousOutcomeId: z.uuid().optional(),
  correction: z.boolean().default(false),
  expectedSendId: z.uuid(),
  expectedOutcomeId: z.union([z.uuid(), z.literal("none")]),
  review: reviewProof,
  idempotencyKey: z.uuid(),
});
export type QuotationOutcomeKind = z.infer<typeof outcomeKind>;
export type ManualSendInput = z.input<typeof sendInput>;
export type QuotationOutcomeInput = z.input<typeof outcomeInput>;
export type FollowthroughStage =
  | "send_required"
  | "awaiting_response"
  | "follow_up_due"
  | "changes_requested"
  | "acceptance_pending"
  | "declined"
  | "wrong_contact"
  | "reconcile";

type SendRow = {
  id: string;
  channel: string;
  reported_sent_at: string;
  external_reference: string | null;
  receipt_id: string;
  created_at: string;
  superseded_at: string | null;
};
type OutcomeRow = {
  id: string;
  send_id: string;
  kind: z.infer<typeof outcomeKind>;
  summary: string | null;
  next_follow_up_date: string | null;
  is_correction: boolean;
  receipt_id: string;
  created_at: string;
};
type FollowupRow = {
  id: string;
  task_id: string;
  due_date: string;
  last_outcome_id: string | null;
};

export function followthroughEnabled() {
  return nativeCutover() && process.env.CLIENTOPS_QUOTE_FOLLOWTHROUGH === "true";
}

function requireFollowthroughCapabilities(auth: RequestAuthorization, id: string) {
  for (const capability of ["quotes.update", "tasks.create", "tasks.update"] as const)
    requireResolvedCapability(auth, capability, {
      resourceType: "quote",
      resourceId: id,
      ownerProfileId: auth.actor.profileId,
    });
}

async function issuedFor(db: Queryable, owner: string, id: string, lock: boolean) {
  if (!followthroughEnabled()) return denied();
  const issue = await readGuidedIssue(db, owner, id, lock);
  if (issue.status !== "issued" || !issue.current) return denied();
  const profile = await queryOne<Profile>(
    `select * from profiles where id=$1 and role='sales' and status='active' ${lock ? "for update" : ""}`,
    [owner],
    db,
  );
  if (!profile) return denied();
  const auth = await loadAuthorizationForProfile(profile, db);
  requireFollowthroughCapabilities(auth, id);
  const today = localDay(new Date(), "Asia/Singapore");
  if (issue.validUntil < today) return denied();
  const brief = await queryOne<{
    id: string;
    created_by: string | null;
    lead_id: string | null;
    client_id: string | null;
  }>(
    `select id,created_by,lead_id,client_id from sales_briefs where id=$1 and created_by=$2 ${
      lock ? "for update" : ""
    }`,
    [issue.briefId, owner],
    db,
  );
  if (!brief) return denied();
  const links = await queryOne<{
    lead_id: string | null;
    client_id: string | null;
    contact_id: string | null;
    account_id: string | null;
    deal_id: string | null;
  }>(
    "select lead_id,client_id,contact_id,account_id,deal_id from quotes where id=$1 and created_by=$2",
    [id, owner],
    db,
  );
  if (!links) return denied();
  if (
    links.lead_id !== brief.lead_id ||
    links.client_id !== brief.client_id ||
    (!links.lead_id && !links.client_id)
  )
    return denied();
  if (links.lead_id) {
    const lead = await queryOne<{ assigned_to: string | null }>(
      `select assigned_to from leads where id=$1 and assigned_to=$2 ${lock ? "for update" : ""}`,
      [links.lead_id, owner],
      db,
    );
    if (!lead) return denied();
  }
  if (links.client_id) {
    const client = await queryOne<{ account_owner: string | null }>(
      `select account_owner from clients where id=$1 and account_owner=$2 ${lock ? "for update" : ""}`,
      [links.client_id, owner],
      db,
    );
    if (!client) return denied();
  }
  if (
    !(await guidedQuoteSubject(db, auth, {
      id,
      created_by: owner,
      lead_id: links.lead_id,
      client_id: links.client_id,
    }))
  )
    return denied();
  return { issue, links, today, auth };
}

async function currentSend(db: Queryable, versionId: string) {
  return queryOne<SendRow>(
    `select id,channel,reported_sent_at::text,external_reference,receipt_id,created_at::text,superseded_at::text
     from guided_quotation_sends where version_id=$1 and superseded_at is null`,
    [versionId],
    db,
  );
}
async function outcomesFor(db: Queryable, sendId: string) {
  return (
    await db.query<OutcomeRow>(
      `select id,send_id,kind,summary,next_follow_up_date::text,is_correction,receipt_id,created_at::text
     from guided_quotation_outcomes where send_id=$1 and superseded_at is null order by created_at,id`,
      [sendId],
    )
  ).rows;
}
async function activeFollowup(db: Queryable, versionId: string) {
  return queryOne<FollowupRow>(
    `select id,task_id,due_date::text,last_outcome_id from guided_quotation_followups
     where version_id=$1 and state='active' for update`,
    [versionId],
    db,
  );
}

async function reviewFor(
  db: Queryable,
  owner: string,
  id: string,
  lock = false,
  review?: z.infer<typeof reviewProof>,
) {
  const { issue, links, today, auth } = await issuedFor(db, owner, id, lock);
  if (review && (review.digest !== issue.reviewDigest || review.expires <= Date.now()))
    return denied();
  const send = await currentSend(db, issue.versionId);
  const outcomes = send ? await outcomesFor(db, send.id) : [];
  return { issue, links, today, auth, send, outcomes, latest: outcomes.at(-1) ?? null };
}

export async function followthroughStatus(db: Queryable, owner: string, id: string) {
  if (!followthroughEnabled()) return null;
  let value: Awaited<ReturnType<typeof reviewFor>>;
  try {
    value = await reviewFor(db, owner, id, false);
  } catch (error) {
    if (error instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(error.code))
      return null;
    throw error;
  }
  const followup = value.send
    ? await queryOne<FollowupRow>(
        `select id,task_id,due_date::text,last_outcome_id from guided_quotation_followups
     where version_id=$1 and state='active'`,
        [value.issue.versionId],
        db,
      )
    : null;
  return projectFollowthrough(id, value, followup);
}

function projectFollowthrough(
  id: string,
  value: Pick<Awaited<ReturnType<typeof reviewFor>>, "issue" | "today" | "send" | "latest">,
  followup: FollowupRow | null,
) {
  const latest = value.latest;
  let stage: FollowthroughStage = "send_required";
  if (value.send) {
    if (!latest)
      stage = followup && followup.due_date <= value.today ? "follow_up_due" : "awaiting_response";
    else if (latest.kind === "changes_requested") stage = "changes_requested";
    else if (latest.kind === "client_indicated_acceptance") stage = "acceptance_pending";
    else if (latest.kind === "declined") stage = "declined";
    else if (latest.kind === "wrong_contact") stage = "wrong_contact";
    else
      stage = followup && followup.due_date <= value.today ? "follow_up_due" : "awaiting_response";
  }
  return {
    stage,
    quote: value.issue,
    send: value.send,
    latest,
    followup,
    sendUrl: `https://clientops-uat-20260930.vercel.app${sendPath(id)}`,
    outcomeUrl: `https://clientops-uat-20260930.vercel.app${outcomePath(id)}`,
    ...(stage === "acceptance_pending"
      ? {
          accountingUrl:
            "https://clientops-uat-20260930.vercel.app/api/renewal-acceptance?id=" +
            id +
            "&version=" +
            value.issue.versionId,
        }
      : {}),
  };
}

/** Follow-through uses the issued snapshot already verified for the same owner and transaction. */
export async function followthroughStatuses(
  db: Queryable,
  auth: RequestAuthorization,
  issues: ReadonlyMap<string, GuidedIssue>,
  now: string,
) {
  const statuses = new Map<string, ReturnType<typeof projectFollowthrough>>();
  if (!followthroughEnabled()) return statuses;
  const today = localDay(now, "Asia/Singapore");
  const eligible = new Map<string, Extract<GuidedIssue, { status: "issued" }>>();
  for (const issue of issues.values()) {
    if (issue.status !== "issued" || !issue.current || issue.validUntil < today) continue;
    try {
      requireFollowthroughCapabilities(auth, issue.quoteId);
      eligible.set(issue.versionId, issue);
    } catch (error) {
      if (!(error instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(error.code)))
        throw error;
    }
  }
  if (!eligible.size) return statuses;
  const { rows } = await db.query<{
    version_id: string;
    send: SendRow | null;
    latest: OutcomeRow | null;
    followup: FollowupRow | null;
  }>(
    `select versions.id version_id,to_jsonb(s) send,to_jsonb(o) latest,to_jsonb(f) followup
       from unnest($1::uuid[]) versions(id)
       left join lateral (
         select id,channel,reported_sent_at::text,external_reference,receipt_id,created_at::text,superseded_at::text
         from guided_quotation_sends where version_id=versions.id and superseded_at is null
       ) s on true
       left join lateral (
         select id,send_id,kind,summary,next_follow_up_date::text,is_correction,receipt_id,created_at::text
         from guided_quotation_outcomes where send_id=s.id and superseded_at is null
         order by created_at desc,id desc limit 1
       ) o on true
       left join lateral (
         select id,task_id,due_date::text,last_outcome_id from guided_quotation_followups
         where version_id=versions.id and state='active'
       ) f on s.id is not null`,
    [[...eligible.keys()]],
  );
  for (const row of rows) {
    const issue = eligible.get(row.version_id)!;
    statuses.set(
      issue.quoteId,
      projectFollowthrough(issue.quoteId, { ...row, issue, today }, row.followup),
    );
  }
  return statuses;
}

export async function sendReview(owner: string, id: string) {
  return transaction(async (db) => {
    const value = await reviewFor(db, owner, id, false);
    return {
      status: "ready" as const,
      quote: value.issue,
      existing: value.send,
      followup: value.send ? await activeFollowup(db, value.issue.versionId) : null,
      canCorrect: !!value.send && value.outcomes.length === 0,
      defaultFollowUpDate: capFollowUpDate(
        businessDayAfter(value.today, 2),
        value.issue.validUntil,
      ),
      earliestSentAt: value.issue.at,
    };
  });
}

function sendResult(row: SendRow, task: Task, followUpDate: string) {
  return {
    status: "recorded" as const,
    sendId: row.id,
    receiptId: row.receipt_id,
    channel: row.channel,
    reportedSentAt: new Date(row.reported_sent_at).toISOString(),
    followUpTaskId: task.id,
    followUpDate,
  };
}

export async function recordManualSend(owner: string, id: string, raw: ManualSendInput) {
  const parsed = sendInput.parse(raw);
  return transaction(async (db) => {
    const state = await reviewFor(db, owner, id, true, parsed.review);
    const claim = await claimCommandReceipt(db, {
      scope: SEND_SCOPE,
      actorId: owner,
      idempotencyKey: parsed.idempotencyKey,
      payload: { quote: id, version: state.issue.versionId, ...parsed },
    });
    if (claim.kind === "replay") return claim.result as ReturnType<typeof sendResult>;
    if ((state.send?.id ?? "none") !== parsed.expectedSendId)
      throw new OperationError("CONFLICT", "Send review is stale. Request a fresh review.");
    if (state.send && !parsed.correction)
      throw new OperationError("CONFLICT", "Use the correction review for this issued version");
    if (state.send && state.outcomes.length)
      throw new OperationError(
        "CONFLICT",
        "A send cannot be corrected after an outcome is recorded",
      );
    const reported = Date.parse(parsed.reportedSentAt);
    const issued = Date.parse(state.issue.at);
    if (!Number.isFinite(reported) || reported < issued || reported > Date.now())
      throw new OperationError(
        "INVALID_INPUT",
        "Sent time must be after issuance and not in the future",
      );
    const sentDay = localDay(new Date(reported), "Asia/Singapore");
    if (parsed.followUpDate < sentDay || parsed.followUpDate > state.issue.validUntil)
      throw new OperationError(
        "INVALID_INPUT",
        "Follow-up date must be after the send and within quotation validity",
      );
    if (state.send) {
      const oldFollowup = await activeFollowup(db, state.issue.versionId);
      if (oldFollowup) {
        await db.query("update tasks set status='done' where id=$1 and status<>'done'", [
          oldFollowup.task_id,
        ]);
        await db.query(
          "update guided_quotation_followups set state='superseded',closed_at=clock_timestamp() where id=$1",
          [oldFollowup.id],
        );
      }
      await db.query(
        "update guided_quotation_sends set superseded_at=clock_timestamp() where id=$1 and superseded_at is null",
        [state.send.id],
      );
    }
    const previousFamilies = (
      await db.query<{ id: string }>(
        "select id from guided_quotation_followups where brief_id=$1 and state='active' for update",
        [state.issue.briefId],
      )
    ).rows;
    for (const followup of previousFamilies) {
      await db.query(
        "update tasks set status='done' where id=(select task_id from guided_quotation_followups where id=$1) and status<>'done'",
        [followup.id],
      );
      await db.query(
        "update guided_quotation_followups set state='superseded',closed_at=clock_timestamp() where id=$1",
        [followup.id],
      );
    }
    const task = await createTask(
      {
        title: `Follow up quotation ${state.issue.number} v${state.issue.version}`,
        description:
          "Sales to check the client response for the issued quotation. Internal guided quotation follow-up.",
        assigned_to: owner,
        due_date: parsed.followUpDate,
        priority: "medium",
        lead_id: state.links.lead_id ?? undefined,
        client_id: state.links.client_id ?? undefined,
        contact_id: state.links.contact_id ?? undefined,
        account_id: state.links.account_id ?? undefined,
        deal_id: state.links.deal_id ?? undefined,
      },
      db,
    );
    const send = await queryOne<SendRow>(
      `insert into guided_quotation_sends(quote_id,brief_id,version_id,owner_id,channel,reported_sent_at,external_reference,receipt_id,supersedes_id)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9)
       returning id,channel,reported_sent_at::text,external_reference,receipt_id,created_at::text,superseded_at::text`,
      [
        id,
        state.issue.briefId,
        state.issue.versionId,
        owner,
        parsed.channel,
        new Date(reported).toISOString(),
        parsed.externalReference ?? null,
        claim.id,
        state.send?.id ?? null,
      ],
      db,
    );
    if (!send) throw new Error("Failed to record send");
    await db.query(
      `insert into guided_quotation_followups(quote_id,brief_id,version_id,send_id,task_id,owner_id,due_date,receipt_id)
       values($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        id,
        state.issue.briefId,
        state.issue.versionId,
        send.id,
        task.id,
        owner,
        parsed.followUpDate,
        claim.id,
      ],
    );
    await db.query(
      `insert into activity_logs(actor_type,actor_id,action,object_type,object_id,diff_data)
       values('user',$1,'quote.manual_send_recorded','quote',$2,$3::jsonb)`,
      [owner, id, JSON.stringify({ send: send.id, task: task.id, channel: parsed.channel })],
    );
    const result = sendResult(send, task, parsed.followUpDate);
    await completeCommandReceipt(db, claim.id, result);
    return result;
  });
}

export async function outcomeReview(owner: string, id: string, previousOutcomeId?: string) {
  return transaction(async (db) => {
    const value = await reviewFor(db, owner, id, false);
    if (!value.send) throw new AdminError("CONFLICT", "Record the manual send first");
    const followup = await queryOne<FollowupRow>(
      "select id,task_id,due_date::text,last_outcome_id from guided_quotation_followups where version_id=$1 and state='active'",
      [value.issue.versionId],
      db,
    );
    const correctable = !!previousOutcomeId && value.outcomes.at(-1)?.id === previousOutcomeId;
    return {
      status: "ready" as const,
      quote: value.issue,
      send: value.send,
      outcomes: value.outcomes,
      latest: value.outcomes.at(-1) ?? null,
      followup,
      correctable,
      defaultFollowUpDate: capFollowUpDate(
        businessDayAfter(value.today, 2),
        value.issue.validUntil,
      ),
    };
  });
}

type OutcomeResult = {
  status: "recorded";
  outcomeId: string;
  receiptId: string;
  kind: z.infer<typeof outcomeKind>;
  nextFollowUpDate: string | null;
  followUpTaskId: string | null;
};
export async function recordQuotationOutcome(
  owner: string,
  id: string,
  raw: QuotationOutcomeInput,
) {
  const parsed = outcomeInput.parse(raw);
  return transaction(async (db) => {
    const state = await reviewFor(db, owner, id, true, parsed.review);
    if (!state.send) throw new AdminError("CONFLICT", "Record the manual send first");
    const claim = await claimCommandReceipt(db, {
      scope: OUTCOME_SCOPE,
      actorId: owner,
      idempotencyKey: parsed.idempotencyKey,
      payload: { quote: id, version: state.issue.versionId, send: state.send.id, ...parsed },
    });
    if (claim.kind === "replay") return claim.result as OutcomeResult;
    const latest = state.outcomes.at(-1) ?? null;
    if (parsed.expectedSendId !== state.send.id)
      throw new OperationError("CONFLICT", "Send evidence changed. Request a fresh review.");
    if ((latest?.id ?? "none") !== parsed.expectedOutcomeId)
      throw new OperationError("CONFLICT", "Client outcome changed. Request a fresh review.");
    if (parsed.correction) {
      if (!latest || latest.id !== parsed.previousOutcomeId)
        throw new OperationError("CONFLICT", "Only the latest outcome can be corrected");
    } else if (latest?.kind === "client_indicated_acceptance")
      throw new OperationError("INVALID_STATE", "Quotation is waiting for Accounting verification");
    else if (["declined", "changes_requested"].includes(latest?.kind ?? ""))
      throw new OperationError("INVALID_STATE", "This quotation has a terminal client outcome");
    let followup = await activeFollowup(db, state.issue.versionId);
    const continuesFollowUp = ["no_response", "interested"].includes(parsed.kind);
    if (!followup && continuesFollowUp) {
      const task = await createTask(
        {
          title: `Follow up quotation ${state.issue.number} v${state.issue.version}`,
          description: "Sales to resume follow-up after contact and evidence reconciliation.",
          assigned_to: owner,
          due_date: parsed.nextFollowUpDate!,
          priority: "medium",
          lead_id: state.links.lead_id ?? undefined,
          client_id: state.links.client_id ?? undefined,
          contact_id: state.links.contact_id ?? undefined,
          account_id: state.links.account_id ?? undefined,
          deal_id: state.links.deal_id ?? undefined,
        },
        db,
      );
      const inserted = await queryOne<FollowupRow>(
        `insert into guided_quotation_followups(quote_id,brief_id,version_id,send_id,task_id,owner_id,due_date,receipt_id)
         values($1,$2,$3,$4,$5,$6,$7,$8) returning id,task_id,due_date::text,last_outcome_id`,
        [
          id,
          state.issue.briefId,
          state.issue.versionId,
          state.send.id,
          task.id,
          owner,
          parsed.nextFollowUpDate!,
          claim.id,
        ],
        db,
      );
      if (!inserted) throw new Error("Failed to reopen follow-up");
      followup = inserted;
    }
    if (!followup && continuesFollowUp)
      throw new OperationError("INVALID_STATE", "No active follow-up for this quotation");
    if (followup) {
      const task = await queryOne<Task>(
        "select * from tasks where id=$1 for update",
        [followup.task_id],
        db,
      );
      if (!task || task.assigned_to !== owner) return denied();
      requireResolvedCapability(state.auth, "tasks.update", {
        resourceType: "task",
        resourceId: task.id,
        ownerProfileId: owner,
      });
      if (continuesFollowUp && task.status === "done")
        throw new OperationError("INVALID_STATE", "The follow-up task has changed");
    }
    const nextFollowUpDate = continuesFollowUp ? parsed.nextFollowUpDate : undefined;
    if (continuesFollowUp) {
      if (
        !nextFollowUpDate ||
        nextFollowUpDate < state.today ||
        nextFollowUpDate > state.issue.validUntil
      )
        throw new OperationError(
          "INVALID_INPUT",
          "Next follow-up date is required within quotation validity",
        );
      await db.query("update tasks set due_date=$2,status='open' where id=$1", [
        followup!.task_id,
        nextFollowUpDate,
      ]);
      await db.query("update guided_quotation_followups set due_date=$2 where id=$1", [
        followup!.id,
        nextFollowUpDate,
      ]);
    } else {
      if (
        ["changes_requested", "declined", "wrong_contact"].includes(parsed.kind) &&
        !parsed.summary
      )
        throw new OperationError("INVALID_INPUT", "A factual note is required for this outcome");
      if (followup) {
        await db.query("update tasks set status='done' where id=$1", [followup.task_id]);
        await db.query(
          "update guided_quotation_followups set state='completed',closed_at=clock_timestamp() where id=$1",
          [followup.id],
        );
      }
    }
    if (parsed.correction) {
      await db.query(
        "update guided_quotation_outcomes set superseded_at=clock_timestamp() where id=$1",
        [latest!.id],
      );
    }
    const outcome = await queryOne<OutcomeRow>(
      `insert into guided_quotation_outcomes(
        send_id,quote_id,brief_id,version_id,owner_id,kind,summary,next_follow_up_date,
        previous_outcome_id,is_correction,receipt_id
      ) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      returning id,send_id,kind,summary,next_follow_up_date::text,is_correction,receipt_id,created_at::text`,
      [
        state.send.id,
        id,
        state.issue.briefId,
        state.issue.versionId,
        owner,
        parsed.kind,
        parsed.summary ?? null,
        nextFollowUpDate ?? null,
        latest?.id ?? null,
        parsed.correction,
        claim.id,
      ],
      db,
    );
    if (!outcome) throw new Error("Failed to record outcome");
    if (followup)
      await db.query("update guided_quotation_followups set last_outcome_id=$2 where id=$1", [
        followup.id,
        outcome.id,
      ]);
    await db.query(
      `insert into activity_logs(actor_type,actor_id,action,object_type,object_id,diff_data)
       values('user',$1,'quote.client_outcome_recorded','quote',$2,$3::jsonb)`,
      [owner, id, JSON.stringify({ outcome: outcome.id, send: state.send.id, kind: parsed.kind })],
    );
    const result: OutcomeResult = {
      status: "recorded",
      outcomeId: outcome.id,
      receiptId: outcome.receipt_id,
      kind: outcome.kind,
      nextFollowUpDate: outcome.next_follow_up_date,
      followUpTaskId: continuesFollowUp && followup ? followup.task_id : null,
    };
    await completeCommandReceipt(db, claim.id, result);
    return result;
  });
}
