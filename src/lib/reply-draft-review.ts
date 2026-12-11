/**
 * Governed reply drafts: the shared vocabulary of a `reply_draft_review` approval.
 *
 * A governed run is one dispatched from a `governed_reply_proposal_id`; its callback must be
 * bound to the run and its DB-generated attempt, and its review is always human, draft-only.
 * These helpers are free of server imports so the approval UI, the BFF, the writeback and the
 * finalization command all agree on the same fields and the same fail-closed reading of a
 * malformed marker.
 */

/** Longest final draft a reviewer may record. Bounded well under the writeback byte limit. */
export const REPLY_DRAFT_MAX_LENGTH = 20_000;

/** `agent_runs.input_data` key that marks a run as governed by a reply proposal. */
export const GOVERNED_REPLY_PROPOSAL_INPUT_KEY = "governed_reply_proposal_id";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Whether a run's `input_data` marks it as governed.
 *
 * Three outcomes, because "not governed" and "governed but unreadable" must not collapse: a
 * callback for a malformed marker is refused instead of silently taking the legacy path.
 */
export type GovernedReplyRunMarker =
  | { kind: "legacy" }
  | { kind: "governed"; proposalId: string }
  | { kind: "invalid" };

export function readGovernedReplyRunMarker(inputData: unknown): GovernedReplyRunMarker {
  if (!inputData || typeof inputData !== "object" || Array.isArray(inputData)) {
    return { kind: "legacy" };
  }
  const payload = inputData as Record<string, unknown>;
  if (!Object.hasOwn(payload, GOVERNED_REPLY_PROPOSAL_INPUT_KEY)) return { kind: "legacy" };
  const value = payload[GOVERNED_REPLY_PROPOSAL_INPUT_KEY];
  const proposalId = typeof value === "string" ? value.trim() : "";
  if (!UUID_PATTERN.test(proposalId)) return { kind: "invalid" };
  return { kind: "governed", proposalId };
}

/**
 * The review material stored on a `reply_draft_review` approval.
 *
 * `draft_message` is the agent's original text and stays on the approval as the immutable
 * evidence; the reviewer's final text is written to the run on approval. Risk notes and the
 * proposal/attempt ids are shown to the reviewer and copied into the run evidence by id only.
 */
export type ReplyDraftReviewContext = {
  leadId: string | null;
  originalDraftMessage: string | null;
  contextSummary: string | null;
  confidenceScore: number | null;
  riskNotes: string[];
  governedReplyProposalId: string | null;
  attemptId: string | null;
};

function nonEmptyText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 ? text : null;
}

export function parseReplyDraftReviewContext(contextData: unknown): ReplyDraftReviewContext {
  const payload =
    contextData && typeof contextData === "object" && !Array.isArray(contextData)
      ? (contextData as Record<string, unknown>)
      : {};
  const confidence =
    typeof payload.confidence_score === "number" && Number.isFinite(payload.confidence_score)
      ? payload.confidence_score
      : null;
  const riskNotes = Array.isArray(payload.risk_notes)
    ? payload.risk_notes.filter(
        (note): note is string => typeof note === "string" && note.trim() !== "",
      )
    : [];
  return {
    leadId: nonEmptyText(payload.lead_id),
    originalDraftMessage: nonEmptyText(payload.draft_message),
    contextSummary: nonEmptyText(payload.context_summary),
    confidenceScore: confidence,
    riskNotes,
    governedReplyProposalId: nonEmptyText(payload.governed_reply_proposal_id),
    attemptId: nonEmptyText(payload.attempt_id),
  };
}

export function isReplyDraftReviewType(type: string | null | undefined): boolean {
  return type === "reply_draft_review";
}

/** Trim and bound a human final draft; null means it is not a usable reply. */
export function normalizeReplyDraft(value: unknown): string | null {
  const text = nonEmptyText(value);
  if (!text || text.length > REPLY_DRAFT_MAX_LENGTH) return null;
  return text;
}
