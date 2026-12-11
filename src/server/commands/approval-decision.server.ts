import type { HumanApproval } from "@/lib/types";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { transaction, type Queryable } from "@/server/db/neon.server";
import {
  decideApprovalInTransaction,
  type ApprovalDecisionWrite,
} from "@/server/repositories/approvals";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import {
  applyRiskReviewDecisionInTransaction,
  validateRiskReviewTargetInTransaction,
} from "@/server/workflows/decide-risk-review.server";
import { syncQuoteApprovalDecisionInTransaction } from "./quote-lifecycle.server";
import { createMessageHandoffInTransaction } from "./message-handoff.server";
import { applyAgentActionDecisionInTransaction } from "./agent-action-execution.server";
import { finalizeReplyDraftReviewInTransaction } from "./reply-draft-review.server";
import { parseAgentActionProposalPayload } from "@/server/repositories/agent-action-proposals";
import { deliverGovernedReply } from "@/server/workflows/governed-reply-dispatch.server";

export type ApprovalDecisionCommandInput = ApprovalDecisionWrite & {
  idempotencyKey: string;
};

/** Receipt, locked approval, agent-run release and audit share one transaction. */
export async function decideApprovalCommand(
  context: RequestAuthorization,
  input: ApprovalDecisionCommandInput,
  existingDb?: Queryable,
): Promise<HumanApproval> {
  const run = async (db: Queryable) => {
    const claim = await claimCommandReceipt<HumanApproval>(db, {
      scope: "approval.decision",
      actorId: context.actor.profileId,
      idempotencyKey: input.idempotencyKey,
      payload: {
        id: input.id,
        decision: input.decision,
        notes: input.notes ?? null,
        expectedVersion: input.expectedVersion ?? null,
        ...(input.finalDraftMessage !== undefined
          ? { finalDraftMessage: input.finalDraftMessage }
          : {}),
      },
    });
    if (claim.kind === "replay") return claim.result;
    const approval = await decideApprovalInTransaction(db, context, input, async (current) => {
      if (input.decision !== "escalated") {
        await validateRiskReviewTargetInTransaction(current, context, db);
      }
    });
    await finalizeReplyDraftReviewInTransaction(db, approval, context, input.finalDraftMessage);
    await syncQuoteApprovalDecisionInTransaction(db, context, approval);
    await applyRiskReviewDecisionInTransaction(approval, context, db);
    await createMessageHandoffInTransaction(db, approval);
    // Rejected and escalated proposals never execute: this is gated on the decision, not just
    // on the resulting approval status, so escalation can never be treated as approval.
    if (input.decision === "approved") {
      await applyAgentActionDecisionInTransaction(approval, context, db);
    }
    await completeCommandReceipt(db, claim.id, approval);
    return approval;
  };
  if (existingDb) return run(existingDb);
  const approval = await transaction(run);
  if (
    input.decision === "approved" &&
    approval.approval_type === "agent_action" &&
    parseAgentActionProposalPayload(approval.context_data)?.action === "propose_agent_dispatch"
  ) {
    try {
      await deliverGovernedReply(context, approval.id);
    } catch {
      // The decision already committed. Its durable delivery state drives individual recovery.
      console.warn("[sandbox-reply] Check delivery state for approved proposal", {
        proposalId: approval.id,
      });
    }
  }
  return approval;
}
