import type { Quote, QuoteStatus } from "@/lib/types";
import { query, transaction } from "@/server/db/neon.server";
import { pendingApprovalReviewFields } from "@/server/native-ops/guided-approval-signals.server";
import {
  readGuidedApprovalStatusEvidence,
  type GuidedApprovalReviewView,
  type GuidedApprovalSummary,
} from "./guided-quote-approval.server";
import { guidedManagerLinkReady } from "./guided-quote-decision.server";
import { visibleGuidedIssue, type GuidedIssue } from "./guided-quotation-issue.server";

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

type StatusQuote = Pick<Quote, "id" | "status" | "issued_version_id"> & { has_review: boolean };
type VerifiedIssue = Extract<GuidedIssue, { status: "issued" }>;

function mapStatus(
  base: QuotationApprovalStatus,
  quote: StatusQuote,
  review: GuidedApprovalReviewView | null,
  issue: VerifiedIssue | null,
  expired: boolean,
  managerReady: boolean,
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
        return managerReady && current.managerUrl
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

export async function getQuotationApprovalStatus(
  owner: string,
  quoteNumber: string,
): Promise<QuotationApprovalStatus> {
  const base: QuotationApprovalStatus = {
    read_only: true,
    quote_number: quoteNumber,
    quotation_status: null,
    stage: "unavailable",
    as_of: new Date().toISOString(),
  };
  return transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read, read only");
    const matches = await query<StatusQuote>(
      `select q.id,q.status,q.issued_version_id,
         exists(select 1 from guided_quote_approval_reviews r
           where r.owner_id=$1 and r.quote_id=q.id) has_review
         from quotes q where q.created_by=$1 and q.number=$2 limit 2`,
      [owner, quoteNumber],
      db,
    );
    if (matches.length !== 1) return base;
    const [quote] = matches;
    const evidence = await readGuidedApprovalStatusEvidence(db, owner, quote.id);
    if (!evidence) return base;

    const { review, expired } = evidence;
    const managerReady =
      !expired &&
      quote.status === "pending_approval" &&
      review?.receipt &&
      review.receipt.digest === evidence.currentDigest &&
      review.current.managerUrl
        ? (await guidedManagerLinkReady(db, owner, quote.id, review.receipt.approvalId)).ready
        : false;
    const issue =
      quote.issued_version_id && ["sent", "viewed", "accepted", "expired"].includes(quote.status)
        ? await visibleGuidedIssue(db, owner, quote.id)
        : null;
    return mapStatus(
      base,
      quote,
      review,
      issue?.status === "issued" ? issue : null,
      expired,
      managerReady,
    );
  });
}
