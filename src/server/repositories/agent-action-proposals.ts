import type { AgentActionProposalSummary, GovernedDraftReplyStatus } from "@/lib/agent-actions";
import {
  AGENT_ACTION_NOTE_MAX_LENGTH,
  AGENT_ACTION_REFERENCE_MAX_LENGTH,
  AGENT_ACTION_REFERENCE_MIN_LENGTH,
  GOVERNED_REPLY_WORKFLOW_TYPE,
  isAgentActionType,
  normalizeAgentActionOccurredAt,
  type GovernedReplyWorkflowType,
} from "@/lib/agent-actions";
import { AdminError } from "@/lib/admin/errors";
import type { ApprovalStatus, HumanApproval } from "@/lib/types";
import type { MessageHandoff } from "@/server/commands/message-handoff.server";
import { query, type Queryable } from "@/server/db/neon.server";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROPOSAL_STATUSES: readonly ApprovalStatus[] = [
  "pending",
  "approved",
  "rejected",
  "escalated",
  "superseded",
];

export function isApprovalUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/**
 * The persisted proposal payload, one variant per allowlisted action.
 *
 * `context_data` is the only store for a proposal's action and its target; it is read back at
 * decision time and re-validated there (fail closed on any drift). Keys are snake_case because
 * `context_data` is exposed to the existing approval surfaces untouched. A payload that does not
 * match one of these variants exactly is unavailable ??never coerced into a guessed action.
 */
type AgentActionProposalPayloadBase = {
  proposalKey: string;
  proposedByProfileId: string;
  proposedByTokenId: string;
  tokenName: string;
};

export type RecordManualMessageSentPayload = AgentActionProposalPayloadBase & {
  action: "record_manual_message_sent";
  targetApprovalId: string;
  reference: string;
};

export type ProposeTouchpointNotePayload = AgentActionProposalPayloadBase & {
  action: "propose_touchpoint_note";
  clientId: string;
  note: string;
  occurredAt: string;
};

export type ProposeAgentDispatchPayload = AgentActionProposalPayloadBase & {
  action: "propose_agent_dispatch";
  leadId: string;
  workflowType: GovernedReplyWorkflowType;
};

export type AgentActionProposalPayload =
  | RecordManualMessageSentPayload
  | ProposeTouchpointNotePayload
  | ProposeAgentDispatchPayload;

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseProposalPayloadBase(
  payload: Record<string, unknown>,
): AgentActionProposalPayloadBase | null {
  const proposalKey = nonEmptyString(payload.proposal_key);
  const proposedByProfileId = nonEmptyString(payload.proposed_by_profile_id);
  const proposedByTokenId = payload.proposed_by_token_id;
  const tokenName = nonEmptyString(payload.token_name);
  if (!proposalKey || !proposedByProfileId || !isApprovalUuid(proposedByTokenId) || !tokenName) {
    return null;
  }
  return { proposalKey, proposedByProfileId, proposedByTokenId, tokenName };
}

/** Strict reader: a malformed payload is an unavailable proposal, never a guessed action. */
export function parseAgentActionProposalPayload(value: unknown): AgentActionProposalPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  const action = payload.action;
  if (!isAgentActionType(action)) return null;
  const base = parseProposalPayloadBase(payload);
  if (!base) return null;

  switch (action) {
    case "record_manual_message_sent": {
      const targetApprovalId = payload.target_approval_id;
      const reference = nonEmptyString(payload.reference);
      if (
        !isApprovalUuid(targetApprovalId) ||
        !reference ||
        reference.length < AGENT_ACTION_REFERENCE_MIN_LENGTH ||
        reference.length > AGENT_ACTION_REFERENCE_MAX_LENGTH
      ) {
        return null;
      }
      return { action, targetApprovalId, reference, ...base };
    }
    case "propose_touchpoint_note": {
      const clientId = payload.client_id;
      const note = nonEmptyString(payload.note);
      const occurredAt = normalizeAgentActionOccurredAt(payload.occurred_at);
      if (
        !isApprovalUuid(clientId) ||
        !note ||
        note.length > AGENT_ACTION_NOTE_MAX_LENGTH ||
        !occurredAt
      ) {
        return null;
      }
      return { action, clientId, note, occurredAt, ...base };
    }
    case "propose_agent_dispatch": {
      const leadId = payload.lead_id;
      const workflowType = payload.workflow_type;
      // One action, one workflow: the literal is part of the payload and re-validated here, so a
      // tampered row can never turn the proposal into a dispatch of a different agent.
      if (!isApprovalUuid(leadId) || workflowType !== GOVERNED_REPLY_WORKFLOW_TYPE) {
        return null;
      }
      return { action, leadId, workflowType: GOVERNED_REPLY_WORKFLOW_TYPE, ...base };
    }
  }
}

/** The columns a proposal summary needs; status reads project exactly these. */
export type AgentActionProposalRow = Pick<
  HumanApproval,
  | "id"
  | "status"
  | "created_at"
  | "decided_at"
  | "reviewer_notes"
  | "context_summary"
  | "context_data"
>;

export function agentActionProposalSummary(
  approval: AgentActionProposalRow,
): AgentActionProposalSummary | null {
  const payload = parseAgentActionProposalPayload(approval.context_data);
  if (!payload) return null;
  const isTouchpointNote = payload.action === "propose_touchpoint_note";
  const isDispatch = payload.action === "propose_agent_dispatch";
  return {
    id: approval.id,
    action: payload.action,
    targetApprovalId:
      payload.action === "record_manual_message_sent" ? payload.targetApprovalId : null,
    clientId: isTouchpointNote ? payload.clientId : null,
    note: isTouchpointNote ? payload.note : null,
    leadId: isDispatch ? payload.leadId : null,
    workflowType: isDispatch ? payload.workflowType : null,
    status: approval.status,
    createdAt: approval.created_at,
    decidedAt: approval.decided_at,
    reviewerNotes: approval.reviewer_notes,
    summary: approval.context_summary,
  };
}

/**
 * Proposals for the token owner only: the MCP `list_my_proposals` tool is personal, so the
 * profile id is the server-derived proposer id and never a tool argument. Rows whose payload
 * no longer parses are omitted rather than returned with an invented action.
 */
export async function listAgentActionProposalsForProfile(
  profileId: string,
  input: { status?: ApprovalStatus; limit?: number } = {},
): Promise<AgentActionProposalSummary[]> {
  if (!profileId) throw new AdminError("VALIDATION_FAILED", "A proposing profile is required");
  if (input.status !== undefined && !PROPOSAL_STATUSES.includes(input.status)) {
    throw new AdminError("VALIDATION_FAILED", "Invalid proposal status");
  }
  const limit = Math.min(50, Math.max(1, Math.trunc(input.limit ?? 20)));
  const rows = await query<HumanApproval>(
    `select * from human_approvals
     where requested_by_profile_id=$1
       and approval_type='agent_action'
       and ($2::text is null or status=$2)
     order by created_at desc, id desc
     limit $3`,
    [profileId, input.status ?? null, limit],
  );
  return rows.flatMap((row) => {
    const summary = agentActionProposalSummary(row);
    return summary ? [summary] : [];
  });
}

/**
 * The caller-owned governed proposal an exact status lookup may read, resolved before any status
 * metadata is queried.
 *
 * Only the fields the lookup needs are read, and the row must be the token owner's own
 * `agent_action` proposal whose payload is a `draft_reply` dispatch. A missing id, another
 * owner's proposal, a legacy action and a malformed payload all resolve to the same `null`.
 */
export type OwnedGovernedProposalTarget = { proposalId: string; leadId: string };

export async function getOwnedGovernedProposalTarget(
  profileId: string,
  proposalId: string,
): Promise<OwnedGovernedProposalTarget | null> {
  if (!profileId || !isApprovalUuid(proposalId)) return null;
  const row = (
    await query<{ id: string; lead_id: string | null }>(
      `select id, lower(context_data->>'lead_id') as lead_id
         from human_approvals
        where id=$1::uuid and requested_by_profile_id=$2::text
          and approval_type='agent_action'
          and context_data->>'action'='propose_agent_dispatch'
          and context_data->>'workflow_type'=$3::text`,
      [proposalId, profileId, GOVERNED_REPLY_WORKFLOW_TYPE],
    )
  )[0];
  if (!row || !isApprovalUuid(row.lead_id)) return null;
  return { proposalId: row.id, leadId: row.lead_id.toLowerCase() };
}

export type GovernedProposalStatus = {
  summary: AgentActionProposalSummary;
  draftReply: GovernedDraftReplyStatus;
};

/**
 * Read the committed status rows behind one caller-owned governed proposal.
 *
 * The authorized lead id is bound into this query, so the two-step exact lookup cannot read
 * metadata for a proposal whose payload changed after the caller was authorized: the payload's
 * `lead_id`, the run's governed proposal marker, workflow, subject type and subject id must all
 * agree with the same bound values. Every join is deliberately left: a proposal no approver has
 * decided has no dispatch row, a queued dispatch has a running run, and a received callback has
 * a review row. Each column is the raw database value and stays `null` while its row has not
 * committed, and only the summary columns are projected — never `a.*`.
 */
export async function getGovernedProposalStatusForProfile(
  profileId: string,
  proposalId: string,
  leadId: string,
): Promise<GovernedProposalStatus | null> {
  if (!profileId || !isApprovalUuid(proposalId) || !isApprovalUuid(leadId)) return null;
  const row = (
    await query<
      AgentActionProposalRow & {
        dispatch_state: string | null;
        run_status: string | null;
        review_status: string | null;
      }
    >(
      `select a.id,a.status,a.context_data,a.context_summary,a.created_at,a.decided_at,
              a.reviewer_notes,
              d.state as dispatch_state,
              r.status as run_status,
              rv.status as review_status
         from human_approvals a
         left join governed_reply_dispatches d on d.proposal_id=a.id
         left join agent_runs r
           on r.id=d.agent_run_id
          and r.workflow_type=$4::text
          and r.subject_type='lead'
          and r.subject_id=($3::text)::uuid
          and r.input_data->>'governed_reply_proposal_id'=a.id::text
         left join human_approvals rv
           on rv.agent_run_id=r.id and rv.approval_type='reply_draft_review'
        where a.id=$1::uuid and a.requested_by_profile_id=$2::text
          and a.approval_type='agent_action'
          and a.context_data->>'action'='propose_agent_dispatch'
          and a.context_data->>'workflow_type'=$4::text
          and lower(a.context_data->>'lead_id')=lower($3::text)`,
      [proposalId, profileId, leadId, GOVERNED_REPLY_WORKFLOW_TYPE],
    )
  )[0];
  if (!row) return null;
  const summary = agentActionProposalSummary(row);
  if (!summary || summary.action !== "propose_agent_dispatch") return null;
  return {
    summary,
    draftReply: {
      dispatchState: row.dispatch_state ?? null,
      runStatus: row.run_status ?? null,
      reviewStatus: row.review_status ?? null,
    },
  };
}

export type MessageSendTarget = {
  approval: HumanApproval;
  handoff: MessageHandoff | null;
};

/**
 * The supervised target of a proposal, locked for the rest of the transaction.
 *
 * A proposal is only meaningful while the target is an approved `message_send` approval whose
 * handoff is still `awaiting_manual_send`; callers must check that themselves so the failure
 * message can say which condition failed. Lock order (approval, then handoff) matches the
 * manual-send command so concurrent proposal/execution paths cannot deadlock.
 */
export async function loadMessageSendTargetForUpdate(
  db: Queryable,
  targetApprovalId: string,
): Promise<MessageSendTarget | null> {
  const approval = (
    await db.query<HumanApproval>("select * from human_approvals where id=$1 for update", [
      targetApprovalId,
    ])
  ).rows[0];
  if (!approval) return null;
  const handoff = (
    await db.query<MessageHandoff>(
      "select * from approval_message_handoffs where approval_id=$1 for update",
      [targetApprovalId],
    )
  ).rows[0];
  return { approval, handoff: handoff ?? null };
}

export type TouchpointClientTarget = {
  clientId: string;
  clientName: string;
};

/**
 * Why a client target cannot be written. `client_invalid` is a value that is not a client id at
 * all (a validation failure); `client_missing` is an id no client row resolves to, which reads as
 * a conflict at execution time because the target existed when the proposal was made.
 */
export type TouchpointClientTargetFailure = { kind: "client_invalid" } | { kind: "client_missing" };

export type TouchpointClientTargetLookup =
  | { kind: "ready"; target: TouchpointClientTarget }
  | TouchpointClientTargetFailure;

/**
 * Load the insert target of a touchpoint proposal: the client row itself.
 *
 * `touchpoints.client_id` is the only scope a touchpoint has, so the proposal names the client
 * directly and nothing is guessed from an account (an account may own zero, one or many client
 * workspaces, and none of that is a touchpoint target). The row is locked for the rest of the
 * transaction so a concurrent delete cannot turn the existence check into a dangling insert.
 */
export async function loadTouchpointClientTargetForUpdate(
  db: Queryable,
  clientId: string,
): Promise<TouchpointClientTargetLookup> {
  if (!isApprovalUuid(clientId)) return { kind: "client_invalid" };
  const client = (
    await db.query<{ id: string; company_name: string }>(
      "select id, company_name from clients where id=$1 for update",
      [clientId],
    )
  ).rows[0];
  if (!client) return { kind: "client_missing" };
  return {
    kind: "ready",
    target: { clientId: client.id, clientName: client.company_name },
  };
}

export type LeadDispatchTarget = {
  leadId: string;
  companyName: string;
  /** Owner as read under this row lock; the caller re-evaluates `agents.run` against it. */
  assignedToProfileId: string | null;
};

/**
 * Why a lead dispatch target cannot be proposed. `lead_missing` is an id no lead row resolves to;
 * the caller reports it as a validation failure because the proposal named something that does
 * not exist.
 */
export type LeadDispatchTargetLookup =
  | { kind: "ready"; target: LeadDispatchTarget }
  | { kind: "lead_missing" };

/**
 * Load the target of an agent dispatch proposal: the lead row, locked for the rest of the
 * transaction.
 *
 * Ownership is enforced by the caller's `agents.run` capability check on this same lead id (the
 * policy resolves the lead's owner), so this loader only proves the row still exists and gives
 * the queue summary its human name. The lock keeps a concurrent delete from turning the
 * existence check into a proposal for a lead that is gone.
 */
export async function loadLeadDispatchTargetForUpdate(
  db: Queryable,
  leadId: string,
): Promise<LeadDispatchTargetLookup> {
  const lead = (
    await db.query<{ id: string; company_name: string; assigned_to: string | null }>(
      "select id, company_name, assigned_to from leads where id=$1 for update",
      [leadId],
    )
  ).rows[0];
  if (!lead) return { kind: "lead_missing" };
  return {
    kind: "ready",
    target: {
      leadId: lead.id,
      companyName: lead.company_name,
      assignedToProfileId: lead.assigned_to ?? null,
    },
  };
}

/** The open proposal for one agent intent, used to collapse duplicate concurrent inserts. */
export async function findOpenAgentActionProposalByKey(
  db: Queryable,
  proposalKey: string,
): Promise<HumanApproval | null> {
  const row = (
    await db.query<HumanApproval>(
      `select * from human_approvals
       where approval_type='agent_action'
         and status in ('pending','escalated')
         and context_data->>'proposal_key'=$1
       for update`,
      [proposalKey],
    )
  ).rows[0];
  return row ?? null;
}

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}
