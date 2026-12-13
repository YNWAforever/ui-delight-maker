import { createHash } from "node:crypto";
import { z } from "zod";
import { AdminError } from "@/lib/admin/errors";
import { GOVERNED_REPLY_PROPOSAL_INPUT_KEY, normalizeReplyDraft } from "@/lib/reply-draft-review";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { buildVisibilityScope } from "@/server/auth/visibility-scope.server";
import { query, type Queryable } from "@/server/db/neon.server";

export const replyDraftStage = z.enum([
  "awaiting_dispatch_approval",
  "request_declined",
  "draft_in_progress",
  "delivery_unconfirmed",
  "awaiting_draft_review",
  "draft_approved",
  "draft_rejected",
  "completed_without_review",
  "stopped",
  "status_unavailable",
]);
type Stage = z.infer<typeof replyDraftStage>;
type Source = "proposal" | "manual";
type TrackerInput = { limit: number; stage?: Stage; cursor?: string; runId?: string };

const uuidPattern = "^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$";

const cursorSchema = z.strictObject({
  v: z.literal(1),
  signature: z.string(),
  requestedAt: z.iso.datetime({ precision: 6 }),
  source: z.enum(["proposal", "manual"]),
  id: z.uuid(),
});

function readCursor(token: string, signature: string) {
  try {
    const value = cursorSchema.parse(JSON.parse(Buffer.from(token, "base64url").toString("utf8")));
    if (value.signature === signature) return value;
  } catch {
    // Bad encoding and mismatched filters have the same client-facing error.
  }
  throw new AdminError("VALIDATION_FAILED", "Invalid reply draft cursor");
}

type CopyEvidence =
  | string
  | { runOriginal: unknown; reviewOriginal: unknown; final: unknown; edited: unknown };

function verifiedCopy(evidence: CopyEvidence | null | undefined): string | null {
  // The SQL has already matched a manual handoff and its immutable snapshot.
  if (typeof evidence === "string") return evidence.trim() ? evidence : null;
  if (
    !evidence ||
    typeof evidence.runOriginal !== "string" ||
    typeof evidence.reviewOriginal !== "string"
  )
    return null;
  const original = evidence.reviewOriginal.trim();
  const saved = normalizeReplyDraft(evidence.final);
  if (!original || original !== evidence.runOriginal.trim() || !saved || saved !== evidence.final)
    return null;
  return evidence.edited === (saved !== original) ? saved : null;
}

type DraftRow = {
  requestId: string;
  source: Source;
  requestedAt: string;
  leadId: string;
  companyName: string;
  runId: string | null;
  stage: Stage;
  copyEvidence?: CopyEvidence | null;
  approvalId: string;
  decidedAt: string;
};

const nextActor: Record<Stage, "reviewer" | "worker" | "operator" | null> = {
  awaiting_dispatch_approval: "reviewer",
  request_declined: null,
  draft_in_progress: "worker",
  delivery_unconfirmed: "operator",
  awaiting_draft_review: "reviewer",
  draft_approved: null,
  draft_rejected: null,
  completed_without_review: null,
  stopped: null,
  status_unavailable: null,
};

const hasLinkedReview = `exists (select 1 from human_approvals h where h.agent_run_id=r.id
                                 and h.approval_type in ('message_send','reply_draft_review'))`;

// The same classification drives both the displayed stage and filtering before pagination.
const classify = `case
  when q.source='proposal' and q.run_id is null and q.proposal_status in ('pending','escalated') then 'awaiting_dispatch_approval'
  when q.source='proposal' and q.run_id is null and q.proposal_status='rejected' then 'request_declined'
  when q.source='proposal' and q.run_id is null and q.proposal_status='superseded' then 'stopped'
  when r.id is null or (q.source='proposal' and q.proposal_status<>'approved') then 'status_unavailable'
  when r.status='running' and (r.output_data->>'approval_id' is not null or ${hasLinkedReview}) then 'status_unavailable'
  when r.status='failed' and ((r.output_data->>'approval_id' is null and not ${hasLinkedReview})
    or rv.status='superseded'
    or (rv.status='rejected' and r.outcome_code in ('cancelled','expired') and rv.recovery_outcome_code=r.outcome_code))
    then 'stopped'
  when r.status='running' and q.delivery='unconfirmed' then 'delivery_unconfirmed'
  when r.status='running' and (q.source='manual' or q.delivery in ('queued','dispatching','accepted')) then 'draft_in_progress'
  when q.source='proposal' and q.delivery is distinct from 'received' then 'status_unavailable'
  when r.status='waiting_approval' and rv.status in ('pending','escalated') then 'awaiting_draft_review'
  when r.status='completed' and rv.decided_at is not null and rv.status='approved' then 'draft_approved'
  when r.status='completed' and rv.decided_at is not null and rv.status='rejected' then 'draft_rejected'
  when rv.status='superseded' then 'stopped'
  when q.source='manual' and r.status='completed' and r.output_data->>'approval_id' is null
    and jsonb_typeof(r.output_data->'draft_message')='string'
    and nullif(btrim(r.output_data->>'draft_message'),'') is not null and not r.human_review_required
    and not ${hasLinkedReview} then 'completed_without_review'
  else 'status_unavailable' end`;

/** Only exact reads select text. The approval page's row permission also applies to its saved copy. */
function copyProjection(context: RequestAuthorization, values: unknown[]) {
  const scope = buildVisibilityScope(context, "human_approval", "rv");
  const offset = values.length;
  const visible = scope.sql.replace(/\$(\d+)/g, (_, n: string) => "$" + (offset + Number(n)));
  values.push(...scope.values);
  return `, case when s.stage='draft_approved' and ${visible} then
    case
      when q.source='proposal' and r.output_data->>'reply_draft_approval_id'=rv.id::text
        and nullif(r.output_data->>'finalized_by','') is not null
        and nullif(r.output_data->>'finalized_at','') is not null
        then jsonb_build_object('runOriginal',r.output_data->'draft_message',
              'reviewOriginal',rv.context_data->'draft_message','final',r.output_data->'final_draft_message',
              'edited',r.output_data->'final_draft_edited')
      when q.source='manual' and exists (select 1 from approval_message_handoffs h where h.approval_id=rv.id
          and h.handoff_status=r.outcome_code and h.handoff_status=r.output_data->>'handoff_status')
        and jsonb_typeof(rv.context_data->'draft_message')='string'
        and rv.context_data->'draft_message'=r.output_data->'draft_message'
        then rv.context_data->'draft_message'
    end
  end as "copyEvidence"`;
}

type BriefingWindow = { since: string; zone: string; now: string; db: Queryable };
async function draftRows(
  context: RequestAuthorization,
  input: TrackerInput,
  window?: BriefingWindow,
) {
  const leadScope = buildVisibilityScope(context, "lead", "l");
  const values = [...leadScope.values];
  const bind = (value: unknown) => "$" + values.push(value);
  const profile = bind(context.actor.profileId);
  const signature = createHash("sha256")
    .update(JSON.stringify([context.actor.profileId, input.stage ?? null]))
    .digest("hex");
  const cursor = input.cursor ? readCursor(input.cursor, signature) : null;
  const conditions = [leadScope.sql];
  if (input.stage) conditions.push(`s.stage=${bind(input.stage)}`);
  if (input.runId) conditions.push(`r.id=${bind(input.runId)}::uuid`);
  if (cursor) {
    conditions.push(`(q.requested_at,q.source,q.request_id) <
      (${bind(cursor.requestedAt)}::timestamptz,${bind(cursor.source)}::text,${bind(cursor.id)}::uuid)`);
  }
  if (window) {
    conditions.push(`l.assigned_to=${profile} and rv.superseded_by is null and rv.decided_at>=(${bind(window.since)}::date::timestamp at time zone ${bind(window.zone)}) and rv.decided_at<=${bind(window.now)}::timestamptz
      and r.outcome_code is distinct from 'manual_send_recorded'
      and not exists(select 1 from approval_message_handoffs h where h.approval_id=rv.id and (h.recorded_at is not null or h.handoff_status<>'awaiting_manual_send'))`);
  }
  const copy = input.runId || window ? copyProjection(context, values) : "";
  const limit = window ? "all" : bind(input.limit + 1);
  // The manual path records its requester on the run. Governed runs record the approver there.
  const rows = await query<DraftRow>(
    `with requests as (
       select 'proposal'::text as source, p.id as request_id,p.created_at as requested_at,
              case when p.context_data->>'lead_id' ~* '${uuidPattern}'
                then (p.context_data->>'lead_id')::uuid end as lead_id,
              p.status as proposal_status,d.state as delivery,d.agent_run_id as run_id
         from human_approvals p
         left join governed_reply_dispatches d on d.proposal_id=p.id
        where p.requested_by_profile_id=${profile}
          and p.approval_type='agent_action' and p.context_data->>'action'='propose_agent_dispatch'
          and p.context_data->>'workflow_type'='draft_reply'
          and jsonb_typeof(p.context_data->'proposed_by_profile_id')='string'
          and p.context_data->>'proposed_by_profile_id'=p.requested_by_profile_id
          and p.context_data->>'proposed_by_token_id' ~* '${uuidPattern}'
          and jsonb_typeof(p.context_data->'token_name')='string'
          and p.context_data->>'token_name' ~ '[^[:space:]]'
          and jsonb_typeof(p.context_data->'proposal_key')='string'
          and p.context_data->>'proposal_key' ~ '[^[:space:]]'
       union all
       select 'manual',m.id,m.created_at,m.subject_id,null,null,m.id
         from agent_runs m
        where m.created_by=${profile} and m.trigger_type='manual'
          and m.workflow_type='draft_reply' and m.subject_type='lead'
          and not coalesce(m.input_data ? '${GOVERNED_REPLY_PROPOSAL_INPUT_KEY}',false)
          and (not coalesce(m.input_data ? 'lead_id',false) or lower(m.input_data->>'lead_id')=m.subject_id::text)
          and not exists (select 1 from governed_reply_dispatches d where d.agent_run_id=m.id)
     )
     select q.request_id as "requestId",q.source,
            to_char(q.requested_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "requestedAt",
            l.id as "leadId",l.company_name as "companyName",r.id as "runId",rv.id as "approvalId",rv.decided_at as "decidedAt",s.stage${copy}
       from requests q join leads l on l.id=q.lead_id
       left join agent_runs r on r.id=q.run_id and r.workflow_type='draft_reply'
        and r.subject_type='lead' and r.subject_id=l.id
        and (q.source='manual' or r.input_data->>'${GOVERNED_REPLY_PROPOSAL_INPUT_KEY}'=q.request_id::text)
       left join human_approvals rv on rv.agent_run_id=r.id and rv.id::text=r.output_data->>'approval_id'
        and lower(rv.context_data->>'lead_id')=l.id::text
        and ((q.source='manual' and rv.approval_type='message_send')
          or (q.source='proposal' and rv.approval_type='reply_draft_review'
            and rv.context_data->>'governed_reply_proposal_id'=q.request_id::text
            and rv.context_data->>'attempt_id'=r.attempt_id::text
            and r.output_data->>'governed_reply_proposal_id'=q.request_id::text
            and r.output_data->>'attempt_id'=r.attempt_id::text))
       cross join lateral (select ${classify} as stage) s
      where ${conditions.join(" and ")}
      order by q.requested_at desc,q.source desc,q.request_id desc limit ${limit}`,
    values,
    window?.db,
  );
  return { rows, signature };
}
export async function readyBriefingReplies(
  ctx: RequestAuthorization,
  day: Omit<BriefingWindow, "db">,
  db: Queryable,
) {
  const { rows } = await draftRows(ctx, { limit: 0, stage: "draft_approved" }, { ...day, db });
  return rows.flatMap((r) =>
    r.runId && verifiedCopy(r.copyEvidence)
      ? [
          {
            runId: r.runId,
            requestId: r.requestId,
            approvalId: r.approvalId,
            decidedAt: r.decidedAt,
            leadId: r.leadId,
            companyName: r.companyName,
          },
        ]
      : [],
  );
}
export async function listRequestedReplyDrafts(context: RequestAuthorization, input: TrackerInput) {
  const { rows, signature } = await draftRows(context, input);
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  return {
    items: page.map((row) => ({
      source: row.source,
      leadId: row.leadId,
      companyName: row.companyName,
      requestedAt: row.requestedAt,
      proposalId: row.source === "proposal" ? row.requestId : null,
      runId: row.runId,
      stage: row.stage,
      nextActor: nextActor[row.stage],
      ...(input.runId ? { finalDraftMessage: verifiedCopy(row.copyEvidence) } : {}),
    })),
    nextCursor:
      rows.length > input.limit && last
        ? Buffer.from(
            JSON.stringify({
              v: 1,
              signature,
              requestedAt: last.requestedAt,
              source: last.source,
              id: last.requestId,
            }),
          ).toString("base64url")
        : null,
  };
}
