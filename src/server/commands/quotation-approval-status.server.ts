import type { QuoteStatus } from "@/lib/types";
import { transaction, type Queryable } from "@/server/db/neon.server";
import { pendingApprovalReviewFields } from "@/server/native-ops/guided-approval-signals.server";
import {
  readGuidedApprovalStatusEvidence,
  type GuidedApprovalReviewView,
  type GuidedApprovalSummary,
} from "./guided-quote-approval.server";
export type QuotationApprovalStatus = {
  read_only: true;
  quote_number: string;
  quotation_status: QuoteStatus | null;
  stage:
    | "draft"
    | "awaiting_browser"
    | "pending_manager"
    | "approved_internally"
    | "changes_requested"
    | "issued"
    | "accepted"
    | "expired"
    | "unavailable";
  as_of: string;
  approval_review_url?: string;
  approval_review_expires_at?: string;
  approval_summary?: GuidedApprovalSummary;
  approval_id?: string;
  approval_request_receipt?: string;
  reviewer_name?: string;
  manager_url?: string;
  decision_receipt?: string;
  reviewer_notes?: string;
  issued_version?: number;
};

type StatusQuote = { status: QuoteStatus; has_review: boolean };
type VerifiedIssue = { current: boolean; version: number };

function mapStatus(
  base: QuotationApprovalStatus,
  quote: StatusQuote,
  review: GuidedApprovalReviewView | null,
  issue: VerifiedIssue | null,
  expired: boolean,
): QuotationApprovalStatus {
  const status = { ...base, quotation_status: quote.status };
  const current = review?.current;
  const confirmed = review?.receipt && {
    approval_id: review.receipt.approvalId,
    approval_request_receipt: review.receipt.receiptId,
    reviewer_name: review.receipt.reviewerName,
    approval_summary: review.summary,
    ...(current?.decisionReceiptId ? { decision_receipt: current.decisionReceiptId } : {}),
  };

  if (quote.status === "accepted" || expired) {
    return {
      ...status,
      ...confirmed,
      stage: quote.status === "accepted" ? "accepted" : "expired",
      ...(issue ? { issued_version: issue.version } : {}),
    };
  }

  switch (quote.status) {
    case "sent":
    case "viewed":
      return issue?.current
        ? { ...status, ...confirmed, stage: "issued", issued_version: issue.version }
        : { ...status, ...confirmed };
    case "draft":
    case "revised": {
      const pending = pendingApprovalReviewFields(review);
      if (pending.approval_review_url) return { ...status, stage: "awaiting_browser", ...pending };
      return quote.has_review ? base : { ...status, stage: "draft" };
    }
    case "pending_approval":
      if (confirmed && current?.approvalStatus === "pending") {
        return current.managerUrl
          ? { ...status, ...confirmed, stage: "pending_manager", manager_url: current.managerUrl }
          : { ...status, ...confirmed };
      }
      break;
    case "approved":
      if (confirmed && current?.approvalStatus === "approved" && current.decisionReceiptId) {
        return { ...status, ...confirmed, stage: "approved_internally" };
      }
      break;
    case "rejected":
      if (confirmed && current?.approvalStatus === "rejected" && current.decisionReceiptId) {
        return {
          ...status,
          ...confirmed,
          stage: "changes_requested",
          ...(current.reviewerNotes !== undefined ? { reviewer_notes: current.reviewerNotes } : {}),
        };
      }
      break;
  }
  return base;
}

/** Keep the exact receipt binding private while sharing the specialist's stage mapping. */
export async function readQuotationApprovalStatus(
  db: Queryable,
  owner: string,
  quoteNumber: string,
  asOf: string,
) {
  const base: QuotationApprovalStatus = {
    read_only: true,
    quote_number: quoteNumber,
    quotation_status: null,
    stage: "unavailable",
    as_of: asOf,
  };
  const evidence = await readGuidedApprovalStatusEvidence(db, owner, quoteNumber);
  return {
    status: evidence
      ? mapStatus(base, evidence.quote, evidence.review, evidence.issue, evidence.expired)
      : base,
    receipt: evidence?.review?.receipt ?? null,
  };
}

export async function getQuotationApprovalStatus(
  owner: string,
  quoteNumber: string,
): Promise<QuotationApprovalStatus> {
  const asOf = new Date().toISOString();
  return transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read, read only");
    return (await readQuotationApprovalStatus(db, owner, quoteNumber, asOf)).status;
  });
}
