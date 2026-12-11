import type { ApprovalType } from "@/lib/types";
import type { AgentActionType } from "@/lib/agent-actions";

/**
 * What an approval request is, and what deciding it actually does.
 *
 * Both maps are keyed on `ApprovalType`, which is the set of values
 * `human_approvals.approval_type` is constrained to (the original seven live in
 * `neon/migrations/001_clientops_runtime.sql`, `agent_action` in 030 and `reply_draft_review`
 * in the governed reply migration). A new approval type is therefore a compile error here
 * rather than an unlabelled row with an invented description.
 *
 * Both review surfaces use these shared labels and truthful effect descriptions.
 */
export const APPROVAL_TYPE_LABELS: Record<ApprovalType, string> = {
  quote_send: "Quote send",
  message_send: "Message send",
  discount: "Discount",
  qualification_review: "Qualification review",
  campaign_send: "Campaign send",
  forecast_review: "Forecast review",
  cs_risk_review: "Risk review",
  agent_action: "Agent action",
  reply_draft_review: "Reply draft review",
};

export function approvalTypeLabel(type: string | null | undefined): string {
  if (!type) return "Approval";
  const labels: Record<string, string | undefined> = APPROVAL_TYPE_LABELS;
  return labels[type] ?? type.replace(/_/g, " ");
}

/**
 * The sentence under "Proposed action" — what the product will do on approval, traced to the
 * code that does it. This is the one piece of copy on the review screen a reader is entitled
 * to trust literally, so each line was written against the write path rather than the label.
 *
 * - Quote-send approval closes the request and approves the quote; issuance is a separate
 *   privileged action.
 * - `cs_risk_review` → `applyRiskReviewDecisionInTransaction`
 *   (src/server/workflows/decide-risk-review.server.ts): writes the held health score, risk
 *   and next action onto the engagement.
 * - `message_send` → approval decision creates a manual handoff. The approved draft is
 *   readable in the Approvals workbench for copying and an operator may record a send
 *   reference. Neither action is a platform delivery receipt or an automatic send.
 * - `agent_action` → `applyAgentActionDecisionInTransaction`
 *   (src/server/commands/agent-action-execution.server.ts): the effect depends on the proposed
 *   action, so it comes from `AGENT_ACTION_PROPOSED_ACTION` below rather than this map.
 * - `reply_draft_review` → `finalizeReplyDraftReviewInTransaction`
 *   (src/server/commands/reply-draft-review.server.ts): records the reviewer's final draft on the
 *   agent run and closes the review. There is no send and no manual handoff.
 * - The remaining types have no writeback that creates them today and no handler that acts on
 *   them, so they say exactly that.
 */
export const APPROVAL_PROPOSED_ACTION: Record<ApprovalType, string> = {
  quote_send:
    "Approving marks the quote approved and closes this request. Issuing an immutable version is a separate authorized action.",
  message_send:
    "Approving clears the draft and creates a manual handoff in Approvals. A person must send it and record a reference; ClientOps does not send or confirm delivery.",
  discount:
    "Approving records the decision and releases the agent run. No pricing change is applied automatically.",
  qualification_review:
    "Approving records that the agent's qualification is accepted and releases the agent run. The lead score was already written when the run completed.",
  campaign_send:
    "Approving records the decision and releases the agent run. No campaign is dispatched by ClientOps.",
  forecast_review:
    "Approving records the decision and releases the agent run. No forecast is rewritten automatically.",
  cs_risk_review:
    "Approving writes the health score, renewal risk and suggested next action onto the engagement, then closes this request.",
  agent_action:
    "Approving executes the single action recorded on this proposal and closes it. Nothing else is written and no message is sent.",
  reply_draft_review:
    "Approving records your final reply draft on the agent run and closes this review. ClientOps does not send the reply, creates no manual-send handoff, and cannot confirm delivery.",
};

/**
 * The per-action effect of approving an `agent_action` proposal. A proposal is only ever one of
 * the allowlisted actions, so the reviewer reads the effect of *that* action, not a generic
 * promise: the message variant records a send reference, the touchpoint variant inserts a row,
 * and the dispatch variant starts exactly one governed `draft_reply` run for the named lead.
 */
const AGENT_ACTION_PROPOSED_ACTION: Record<AgentActionType, string> = {
  record_manual_message_sent:
    "Approving records the proposed manual send reference on the target approved draft and completes the handoff, then closes this proposal. ClientOps does not send the message and does not confirm delivery.",
  propose_touchpoint_note:
    "Approving inserts one new touchpoint note on the client and closes this proposal. No existing touchpoint is changed or deleted, and nothing is sent.",
  propose_agent_dispatch:
    "Approving dispatches one governed draft_reply agent run for the lead named on this proposal and closes it. Nothing is sent to the customer; the resulting draft is reviewed separately.",
};

/**
 * The per-action effect of rejecting an `agent_action` proposal: the untouched target differs by
 * action, and the reviewer is told which one stays as it is.
 */
const AGENT_ACTION_REJECTION_EFFECT: Record<AgentActionType, string> = {
  record_manual_message_sent:
    "Rejecting closes this proposal without executing it. The target draft still waits for a person to record the manual send.",
  propose_touchpoint_note:
    "Rejecting closes this proposal without inserting the note. No touchpoint is created.",
  propose_agent_dispatch:
    "Rejecting closes this proposal without dispatching. No agent run is started.",
};

/** The action literal persisted in an approval's `context_data`, or null when absent. */
export function agentActionFromContext(contextData: unknown): string | null {
  if (!contextData || typeof contextData !== "object" || Array.isArray(contextData)) return null;
  const action = (contextData as Record<string, unknown>).action;
  return typeof action === "string" && action.trim().length > 0 ? action.trim() : null;
}

function agentActionCopy(
  copy: Record<AgentActionType, string>,
  action: string | null | undefined,
): string | null {
  if (!action) return null;
  const actions: Record<string, string | undefined> = copy;
  return actions[action] ?? null;
}

/**
 * What approving does. `agentAction` is the proposal's action literal for `agent_action` rows;
 * an unknown or missing one falls back to the generic sentence rather than inventing an effect.
 */
export function approvalProposedAction(
  type: string | null | undefined,
  agentAction?: string | null,
): string {
  if (type === "agent_action") {
    const copy = agentActionCopy(AGENT_ACTION_PROPOSED_ACTION, agentAction);
    if (copy) return copy;
  }
  if (!type)
    return "Deciding records the outcome and releases the agent run that is waiting on it.";
  const actions: Record<string, string | undefined> = APPROVAL_PROPOSED_ACTION;
  return actions[type] ?? "Deciding records the outcome and releases the agent run waiting on it.";
}

/**
 * Rejecting is uniform apart from quote sends, which also mark the quote itself rejected
 * through `rejectQuote`, agent actions, whose untouched target depends on the action, and reply
 * draft reviews, whose agent draft stays on the closed review as evidence.
 */
export function approvalRejectionEffect(
  type: string | null | undefined,
  agentAction?: string | null,
): string {
  if (type === "quote_send") {
    return "Rejecting marks the quote rejected and closes this request. Reopening it means revising the quote and requesting approval again.";
  }
  if (type === "reply_draft_review") {
    return "Rejecting closes this review without recording a final draft. The agent's original draft stays on the closed review as evidence, and nothing is sent.";
  }
  if (type === "agent_action") {
    const copy = agentActionCopy(AGENT_ACTION_REJECTION_EFFECT, agentAction);
    if (copy) return copy;
    return "Rejecting closes this proposal without executing the recorded action. Nothing is written.";
  }
  return "Rejecting closes this request and releases the agent run. There is no undo.";
}
