import type { Queryable } from "@/server/db/neon.server";
import {
  getGuidedApprovalReceiptForApproval,
  getGuidedApprovalReviewForQuote,
  guidedApprovalSubmissionEnabled,
  type GuidedApprovalReviewResult,
  type GuidedApprovalReviewView,
  type GuidedApprovalSummary,
} from "@/server/commands/guided-quote-approval.server";
import { leadConfig } from "@/server/mcp/lead-draft-access.server";
import type { Signal } from "@/lib/sales-briefing";
import { GUIDED_DECISION_SCOPE } from "@/server/commands/guided-quote-decision.server";

const readersOrigin = "https://clientops-uat-20260930.vercel.app";

export type GuidedApprovalSignalFields = {
  approval_review_url?: string;
  approval_review_expires_at?: string;
  approval_summary?: GuidedApprovalSummary;
  approval_id?: string;
  approval_request_receipt?: string;
  reviewer_name?: string;
};

export type VerifiedGuidedApprovalEvidence = {
  approval_id: string;
  approval_request_receipt: string;
  reviewer_name: string;
};

export function guidedApprovalSubmissionUrl(reviewId: string): string {
  return (leadConfig()?.origin ?? readersOrigin) + "/api/guided-quote-submission?id=" + reviewId;
}

/** Only the pinned leadReader owner may follow guided approval submission when the UAT flag is on. */
export function guidedApprovalEnabledFor(owner: string): boolean {
  const config = leadConfig();
  return !!config && config.owner === owner && guidedApprovalSubmissionEnabled();
}

/** Additive fields for one prepared, unconfirmed review. Never carries digest or binding data. */
export function pendingApprovalReviewFields(
  view: GuidedApprovalReviewView | null | undefined,
): GuidedApprovalSignalFields {
  if (!view || view.state !== "pending" || view.current.approvalStatus !== "none") return {};
  return {
    approval_review_url: guidedApprovalSubmissionUrl(view.reviewId),
    approval_review_expires_at: view.expiresAt,
    approval_summary: view.summary,
  };
}

/** Verified confirmed receipt only; pre-6B approvals without a stored review keep no receipt. */
export async function verifiedGuidedApprovalEvidence(
  db: Queryable,
  owner: string,
  approvalId: string,
): Promise<VerifiedGuidedApprovalEvidence | null> {
  const receipt = await getGuidedApprovalReceiptForApproval(db, approvalId);
  if (!receipt || receipt.ownerId !== owner || receipt.approvalId !== approvalId) return null;
  return {
    approval_id: receipt.approvalId,
    approval_request_receipt: receipt.receiptId,
    reviewer_name: receipt.reviewerName,
  };
}

/**
 * Callers pass only the bounded quote ids they intend to display (ready drafts, listed renewal
 * drafts). Prefilter to quotes that already hold a review, then validate each through the
 * read-only command helper before using its fields.
 */
export async function guidedApprovalReviewsForQuotes(
  db: Queryable,
  owner: string,
  quoteIds: readonly string[],
): Promise<Map<string, GuidedApprovalReviewView>> {
  const reviews = new Map<string, GuidedApprovalReviewView>();
  if (!quoteIds.length || !guidedApprovalEnabledFor(owner)) return reviews;
  const rows = await db.query<{ quote_id: string }>(
    `select distinct quote_id from guided_quote_approval_reviews
      where owner_id=$1 and quote_id=any($2::uuid[])
        and (state='confirmed' or (state='pending' and expires_at>clock_timestamp()))`,
    [owner, quoteIds],
  );
  for (const row of rows.rows) {
    const view = await getGuidedApprovalReviewForQuote(db, owner, row.quote_id);
    if (view) reviews.set(row.quote_id, view);
  }
  return reviews;
}

/**
 * Retain verified submission evidence on manager-decision signals in the requested deals view.
 * Legacy decisions without a confirmed 6B review keep no submission evidence.
 */
export async function attachGuidedApprovalDecisionEvidence(
  db: Queryable,
  owner: string,
  rows: Signal[],
): Promise<Signal[]> {
  const config = leadConfig();
  if (config?.owner !== owner) return rows;
  const families = new Set<string>(),
    decisionReceipts = new Set<string>();
  for (const row of rows) {
    if (!row.decision || !row.key.startsWith("quote:") || !row.key.endsWith(":decision")) continue;
    families.add(row.key.slice("quote:".length, -":decision".length));
    if (row.decision_receipt) decisionReceipts.add(row.decision_receipt);
  }
  if (!families.size || !decisionReceipts.size) return rows;
  const confirmed = await db.query<{ decision_receipt: string; approval_id: string }>(
    `select d.id decision_receipt,r.approval_id
       from guided_quote_approval_reviews r
       join quotes q on q.id=r.quote_id
       join human_approvals a on a.id=r.approval_id
       join command_receipts d on d.scope=$3 and d.actor_id=a.assigned_to
         and d.idempotency_key=a.id::text and d.result is not null and d.id=any($4::uuid[])
      where r.owner_id=$1 and r.state='confirmed' and r.approval_id is not null
        and q.sales_brief_id=any($2::uuid[])`,
    [owner, [...families], GUIDED_DECISION_SCOPE, [...decisionReceipts]],
  );
  const approvalByDecision = new Map(
    confirmed.rows.map((row) => [row.decision_receipt, row.approval_id] as const),
  );
  const evidenceByApproval = new Map<string, VerifiedGuidedApprovalEvidence>();
  for (const approvalId of new Set(approvalByDecision.values())) {
    const evidence = await verifiedGuidedApprovalEvidence(db, owner, approvalId);
    if (evidence) evidenceByApproval.set(approvalId, evidence);
  }
  return rows.map((row) => {
    if (!row.decision || !row.key.startsWith("quote:") || !row.key.endsWith(":decision"))
      return row;
    const approvalId = row.decision_receipt
        ? approvalByDecision.get(row.decision_receipt)
        : undefined,
      evidence = approvalId ? evidenceByApproval.get(approvalId) : undefined;
    return evidence ? { ...row, ...evidence } : row;
  });
}

export function preparedGuidedApprovalResult(result: GuidedApprovalReviewResult) {
  if (result.state === "blocked") {
    return {
      status: "blocked" as const,
      saved: false,
      reason: result.reason,
      message: result.message,
    };
  }
  const view = result.review;
  if (view.state === "confirmed" && view.receipt) {
    const current = view.current,
      { receipt } = view;
    const status =
      current.approvalStatus === "approved" || current.approvalStatus === "rejected"
        ? current.approvalStatus
        : current.approvalStatus === "pending"
          ? "pending_approval"
          : "confirmed";
    return {
      status,
      saved: false,
      review_state: "confirmed" as const,
      approval_status: current.approvalStatus,
      approval_id: receipt.approvalId,
      approval_request_receipt: receipt.receiptId,
      reviewer_name: receipt.reviewerName,
      ...(current.approvalStatus === "pending" && current.managerUrl
        ? { manager_url: current.managerUrl }
        : {}),
      ...(current.decisionReceiptId ? { decision_receipt: current.decisionReceiptId } : {}),
      ...(current.reviewerNotes !== undefined ? { reviewer_notes: current.reviewerNotes } : {}),
      approval_summary: view.summary,
      message:
        status === "approved"
          ? "This guided approval review was already confirmed and the assigned manager approved the quotation internally. Check the briefing for the decision receipt and PDF next step. Issuance and sending remain separate."
          : status === "rejected"
            ? "This guided approval review was already confirmed and the assigned manager requested changes. Check the briefing for the shared reviewer notes and revision action."
            : status === "pending_approval"
              ? "This guided approval review was already confirmed. The approval request is pending with the assigned manager; check the briefing for approval_request_receipt and the Manager review link."
              : "This guided approval review was already confirmed. Check the briefing for its current status.",
    };
  }
  if (view.state !== "pending") {
    return {
      status: "blocked" as const,
      saved: false,
      reason: "review_unavailable" as const,
      message: "This approval review is unavailable. Check the quotation and your current access.",
    };
  }
  return {
    status: "awaiting_browser" as const,
    saved: false,
    review_state: "pending" as const,
    reviewer_name: view.summary.reviewer.name,
    approval_review_url: guidedApprovalSubmissionUrl(view.reviewId),
    approval_review_expires_at: view.expiresAt,
    approval_summary: view.summary,
    message:
      "Show the exact approval_review_url as Review and submit for approval. Repeat the exact quotation total, validity, reviewer and any pricing exception reason. Only the signed-in salesperson can submit it in their browser. No approval exists until then.",
  };
}
