import { legacyWorkflowsRetired } from "@/lib/native-cutover";
import { requireCurrentReply } from "@/server/native-ops/reply-scope.server";
import { AdminError } from "@/lib/admin/errors";
import {
  normalizeReplyDraft,
  parseReplyDraftReviewContext,
  REPLY_DRAFT_MAX_LENGTH,
  type ReplyDraftReviewContext,
} from "@/lib/reply-draft-review";
import type { HumanApproval } from "@/lib/types";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { queryOne, type Queryable } from "@/server/db/neon.server";
import { createActivityLog } from "@/server/repositories/activity-logs";
import { isGovernedReplyEnabled } from "@/server/workflows/governed-reply-config.server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Finalize a `reply_draft_review` decision.
 *
 * Called by `decideApprovalCommand` inside the decision transaction. The agent's original draft
 * stays on the (now terminal) approval as immutable evidence — unbounded in length, because the
 * writeback bounds it only by request size and it must never become unapprovable. The reviewer's
 * final text is bounded, written to the run's `output_data`, and `activity_logs` records ids and
 * an edited flag only — never customer text. There is deliberately no send, handoff or dispatch
 * here: approving a governed reply draft records a reviewed draft and nothing else.
 *
 * The function is also the single place that enforces "a final draft is only meaningful for an
 * approved reply-draft review": a caller that supplies one for any other approval type, a
 * rejection or an escalation fails closed instead of having it silently ignored.
 */
export async function finalizeReplyDraftReviewInTransaction(
  db: Queryable,
  approval: HumanApproval,
  context: RequestAuthorization,
  finalDraftMessage?: string,
): Promise<void> {
  if (approval.approval_type !== "reply_draft_review") {
    if (finalDraftMessage !== undefined) {
      throw new AdminError(
        "VALIDATION_FAILED",
        "A final reply draft is only accepted for a reply draft review",
      );
    }
    return;
  }
  if (approval.status !== "approved") {
    if (finalDraftMessage !== undefined) {
      throw new AdminError(
        "VALIDATION_FAILED",
        "A final reply draft cannot be recorded on a review that was not approved",
      );
    }
    return;
  }
  if (!approval.agent_run_id) {
    throw new AdminError("CONFLICT", "The reviewed reply draft has no agent run");
  }
  // Acceptance is a sandbox-governed action for this approval type only. The switch alone gates
  // it: once disabled the decision rolls back and the review stays pending; a missing worker URL
  // does not matter for a draft that has already been delivered. Rejection, closing and
  // historical reads stay available.
  if (!isGovernedReplyEnabled()) {
    throw new AdminError("CONFLICT", "Sandbox reply dispatch is unavailable");
  }

  const review = parseReplyDraftReviewContext(approval.context_data);
  // Every binding is re-read from the persisted run inside the decision transaction. The
  // approval payload alone is presentation evidence; the run is the record of which proposal,
  // attempt, lead and original draft this review was created from.
  const conflict = (message: string) => new AdminError("CONFLICT", message);
  if (!review.leadId || !UUID.test(review.leadId)) {
    throw conflict("The reply draft review has no bound lead");
  }
  if (!review.attemptId || !UUID.test(review.attemptId)) {
    throw conflict("The reply draft review has no bound attempt");
  }
  if (!review.governedReplyProposalId || !UUID.test(review.governedReplyProposalId)) {
    throw conflict("The reply draft review has no governed proposal");
  }
  // The original is immutable evidence: only its presence matters here. The writeback bounds it
  // solely by the request body size, so a long draft is preserved rather than made unapprovable;
  // the reviewer may shorten it, and REPLY_DRAFT_MAX_LENGTH applies to the final text only.
  const originalDraftMessage = review.originalDraftMessage;
  if (!originalDraftMessage) {
    // Deliberately not repairable from `finalDraftMessage`: a review whose original agent text
    // is missing cannot be approved by supplying replacement text.
    throw conflict("The original agent draft is unavailable");
  }

  type ReplyDraftRunEvidence = {
    status: string;
    workflow_type: string;
    subject_type: string;
    subject_id: string;
    attempt_id: string | null;
    proposal_id: string | null;
    approval_id: string | null;
    draft_message: string | null;
  };
  const run = await queryOne<ReplyDraftRunEvidence>(
    `
      select status, workflow_type, subject_type, subject_id, attempt_id,
             input_data->>'governed_reply_proposal_id' as proposal_id,
             output_data->>'approval_id' as approval_id,
             output_data->>'draft_message' as draft_message
      from agent_runs
      where id=$1
      for update
    `,
    [approval.agent_run_id],
    db,
  );
  if (!run) throw conflict("The reviewed reply draft run is unavailable");
  if (run.status !== "completed") {
    throw conflict("The reply draft run is not awaiting this review decision");
  }
  if (
    run.workflow_type !== "draft_reply" ||
    run.subject_type !== "lead" ||
    run.subject_id !== review.leadId
  ) {
    throw conflict("The reply draft review does not match its agent run");
  }
  if (run.attempt_id !== review.attemptId) {
    throw conflict("The reply draft review does not match the run attempt");
  }
  if (run.proposal_id !== review.governedReplyProposalId) {
    throw conflict("The reply draft review does not match the governed proposal");
  }
  if (run.approval_id !== approval.id) {
    throw conflict("The reply draft review does not match the run's recorded approval");
  }
  if (!run.draft_message || run.draft_message.trim() !== originalDraftMessage) {
    throw conflict("The original agent draft does not match the run evidence");
  }

  if (legacyWorkflowsRetired())
    await requireCurrentReply(db, context, review.governedReplyProposalId, review.leadId);
  const finalDraft =
    finalDraftMessage === undefined
      ? normalizeReplyDraft(originalDraftMessage)
      : normalizeReplyDraft(finalDraftMessage);
  if (!finalDraft) {
    throw new AdminError(
      "VALIDATION_FAILED",
      finalDraftMessage === undefined && originalDraftMessage.length > REPLY_DRAFT_MAX_LENGTH
        ? "The original draft is too long to accept unchanged; edit it to a final reply within the limit"
        : finalDraftMessage === undefined
          ? "A final reply draft is required"
          : "The final reply draft is empty or too long",
    );
  }
  // Unchanged text is an acceptance, not an edit; the original is required above.
  const edited = originalDraftMessage !== finalDraft;

  const updated = await db.query<{ id: string }>(
    `
      update agent_runs
      set output_data = coalesce(output_data, '{}'::jsonb) || jsonb_build_object(
        'reply_draft_approval_id', $2::text,
        'final_draft_message', $3::text,
        'final_draft_edited', $4::boolean,
        'finalized_by', $5::text,
        'finalized_at', $6::text
      )
      where id=$1
        and status='completed'
        and workflow_type='draft_reply'
        and subject_type='lead'
        and subject_id=$7
        and attempt_id=$8
        and input_data->>'governed_reply_proposal_id'=$9
        and output_data->>'approval_id'=$2
        and btrim(output_data->>'draft_message')=$10
      returning id
    `,
    [
      approval.agent_run_id,
      approval.id,
      finalDraft,
      edited,
      context.actor.profileId,
      new Date().toISOString(),
      review.leadId,
      review.attemptId,
      review.governedReplyProposalId,
      originalDraftMessage,
    ],
  );
  if (!updated.rows[0]) {
    throw conflict("The reviewed reply draft changed before it could be recorded");
  }

  await createActivityLog(
    {
      actor_type: "user",
      actor_id: context.actor.profileId,
      action: "finalized reply draft",
      object_type: "approval",
      object_id: approval.id,
      diff_data: {
        approval_id: approval.id,
        agent_run_id: approval.agent_run_id,
        governed_reply_proposal_id: review.governedReplyProposalId,
        attempt_id: review.attemptId,
        final_draft_edited: edited,
      },
    },
    db,
  );
}

/** What the approval UI reads for a governed reply draft review. Text is never logged. */
export type ReplyDraftReviewEvidence = ReplyDraftReviewContext & {
  approvalId: string;
  agentRunId: string | null;
  runStatus: string | null;
  finalDraftMessage: string | null;
  finalDraftEdited: boolean | null;
};

/**
 * The evidence a reviewer reads before deciding, and the final draft after they have.
 *
 * The original text comes from the approval payload (readable while the row is open and retained
 * after it closes), while the final text comes from the run's evidence written at decision time.
 */
export async function loadReplyDraftReviewEvidence(
  approval: HumanApproval,
): Promise<ReplyDraftReviewEvidence | null> {
  if (approval.approval_type !== "reply_draft_review") return null;
  const review = parseReplyDraftReviewContext(approval.context_data);

  let runStatus: string | null = null;
  let finalDraftMessage: string | null = null;
  let finalDraftEdited: boolean | null = null;
  if (approval.agent_run_id) {
    const run = await queryOne<{
      status: string;
      final_draft_message: string | null;
      final_draft_edited: string | null;
    }>(
      `
        select status,
               output_data->>'final_draft_message' as final_draft_message,
               output_data->>'final_draft_edited' as final_draft_edited
        from agent_runs
        where id=$1
      `,
      [approval.agent_run_id],
    );
    if (run) {
      runStatus = run.status;
      finalDraftMessage = run.final_draft_message;
      finalDraftEdited = run.final_draft_edited === null ? null : run.final_draft_edited === "true";
    }
  }

  return {
    ...review,
    approvalId: approval.id,
    agentRunId: approval.agent_run_id,
    runStatus,
    finalDraftMessage,
    finalDraftEdited,
  };
}
