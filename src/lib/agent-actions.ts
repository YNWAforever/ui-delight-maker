import type { ApprovalStatus } from "@/lib/types";

/**
 * Governed agent actions — the only writes an MCP write-scoped token may propose.
 *
 * This module is deliberately free of server imports: the MCP tool registry and the approvals
 * UI both read these types and labels. A proposal is a normal `human_approvals` row; nothing
 * here writes, and no action ever executes without a person with `approvals.decide`. The frozen
 * design is `docs/ai/mcp-write-proposals.md`; a new action is added here first and hand-written
 * against an existing supervised command.
 *
 * `context_data` is data, never code: an action is one of the literals below, parsed back with a
 * per-action schema, so a proposal can never be replayed as an arbitrary script.
 */
export const AGENT_ACTION_TYPES = [
  "record_manual_message_sent",
  "propose_touchpoint_note",
  "propose_agent_dispatch",
] as const;

export type AgentActionType = (typeof AGENT_ACTION_TYPES)[number];

export const AGENT_ACTION_LABELS: Record<AgentActionType, string> = {
  record_manual_message_sent: "Record manual message sent",
  propose_touchpoint_note: "Propose touchpoint note",
  propose_agent_dispatch: "Propose agent dispatch",
};

export function isAgentActionType(value: unknown): value is AgentActionType {
  return typeof value === "string" && (AGENT_ACTION_TYPES as readonly string[]).includes(value);
}

/** Bounds shared by the command, the persisted payload parser and the MCP tool schema. */
export const AGENT_ACTION_NOTE_MIN_LENGTH = 1;
export const AGENT_ACTION_NOTE_MAX_LENGTH = 2000;
export const AGENT_ACTION_REFERENCE_MIN_LENGTH = 3;
export const AGENT_ACTION_REFERENCE_MAX_LENGTH = 255;
export const AGENT_ACTION_IDEMPOTENCY_KEY_MIN_LENGTH = 8;
export const AGENT_ACTION_IDEMPOTENCY_KEY_MAX_LENGTH = 128;
export const AGENT_ACTION_TOKEN_NAME_MAX_LENGTH = 80;

/**
 * The one workflow an agent dispatch proposal may start.
 *
 * `propose_agent_dispatch` is deliberately single-workflow: it is not a general "run any agent"
 * switch, so the workflow literal is part of the persisted payload and is re-validated when the
 * payload is read back at decision time.
 */
export const GOVERNED_REPLY_WORKFLOW_TYPE = "draft_reply" as const;

export type GovernedReplyWorkflowType = typeof GOVERNED_REPLY_WORKFLOW_TYPE;

/**
 * Raw committed state behind one governed reply proposal, for the exact proposal lookup.
 *
 * Each field is the database value verbatim and `null` until that row commits: a proposal no
 * approver has decided has no dispatch row, a dispatch that has not created a run has no run
 * status, and a run whose callback has not produced a review has no review status. Nothing here
 * is derived, mapped to a label or guessed — an absent row is an explicit `null`, not an empty
 * string or an invented state.
 */
export type GovernedDraftReplyStatus = {
  dispatchState: string | null;
  runStatus: string | null;
  reviewStatus: string | null;
};

const ISO_CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Normalise an ISO calendar date (`2026-11-12`) or ISO 8601 instant to a UTC instant string.
 *
 * A date-only value is midnight UTC, matching the repository's `occurred_at timestamptz`
 * column; anything else (including a bare local time) is rejected rather than guessed. The
 * round-trip check rejects calendar dates JavaScript would silently roll over (`2026-02-30`).
 */
export function normalizeAgentActionOccurredAt(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const occurredAt = value.trim();
  const isCalendarDate = ISO_CALENDAR_DATE.test(occurredAt);
  if (!isCalendarDate && !ISO_INSTANT.test(occurredAt)) return null;
  const parsed = new Date(occurredAt);
  if (Number.isNaN(parsed.getTime())) return null;
  const normalized = parsed.toISOString();
  if (isCalendarDate && normalized.slice(0, 10) !== occurredAt) return null;
  return normalized;
}

/** The verified token identity is passed by the MCP layer, never by the calling agent. */
type AgentActionProposalEvidence = {
  idempotencyKey: string;
  tokenId: string;
  tokenName: string;
};

/**
 * The proposal input is a discriminated union keyed on `action`, so a caller can only supply the
 * fields that action reads. Adding an action here is a compile error at every switch that has to
 * handle it.
 */
export type RecordManualMessageSentProposalInput = AgentActionProposalEvidence & {
  action: "record_manual_message_sent";
  /** uuid of an approved message_send approval whose handoff awaits a manual send. */
  targetApprovalId: string;
  /** Trimmed, 3..255. */
  reference: string;
};

export type ProposeTouchpointNoteProposalInput = AgentActionProposalEvidence & {
  action: "propose_touchpoint_note";
  /** uuid of the client the touchpoint belongs to; `touchpoints` is client-scoped. */
  clientId: string;
  /** Trimmed, 1..2000, rendered as data in the approval queue and the touchpoint note. */
  note: string;
  /** ISO calendar date or ISO 8601 instant. */
  occurredAt: string;
};

export type ProposeAgentDispatchProposalInput = AgentActionProposalEvidence & {
  action: "propose_agent_dispatch";
  /** uuid of the lead whose governed draft_reply run is being proposed. */
  leadId: string;
  /** Fixed to the only workflow this action may dispatch. */
  workflowType: GovernedReplyWorkflowType;
};

export type AgentActionProposalInput =
  | RecordManualMessageSentProposalInput
  | ProposeTouchpointNoteProposalInput
  | ProposeAgentDispatchProposalInput;

export type AgentActionProposalResult = {
  status: "pending_approval";
  approvalId: string;
  /** Null for actions without an approval target (the touchpoint note variant). */
  targetApprovalId: string | null;
  requiresApproval: true;
  message: string;
};

export type AgentActionProposalSummary = {
  id: string;
  action: AgentActionType;
  /** Null when the action has no target approval (the touchpoint and dispatch variants). */
  targetApprovalId: string | null;
  /** The client a touchpoint note would be logged against; null for the other variants. */
  clientId: string | null;
  /** The proposed note text, present only on the touchpoint note variant. */
  note: string | null;
  /** The lead a governed dispatch would start on; null for the other variants. */
  leadId: string | null;
  /** The workflow a dispatch would start, fixed to `draft_reply`; null for the other variants. */
  workflowType: GovernedReplyWorkflowType | null;
  status: ApprovalStatus;
  createdAt: string;
  decidedAt: string | null;
  reviewerNotes: string | null;
  summary: string | null;
};

/** Tool-result copy: a proposal is recorded work, never a completed action. */
export const AGENT_ACTION_PENDING_MESSAGE =
  "Proposal recorded. It is waiting for a person with approval authority in ClientOps; " +
  "nothing has been executed.";
