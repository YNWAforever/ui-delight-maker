import { AdminError } from "@/lib/admin/errors";
import type { Quote, QuoteStatus } from "@/lib/types";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { query, transaction } from "@/server/db/neon.server";
import { leadConsent } from "@/server/mcp/lead-draft-access.server";
import { pendingApprovalReviewFields } from "@/server/native-ops/guided-approval-signals.server";
import {
  getGuidedApprovalReviewForQuote,
  type GuidedApprovalReviewView,
  type GuidedApprovalSummary,
} from "./guided-quote-approval.server";
import { guidedQuoteSubject } from "./guided-quote-subject.server";
import { visibleGuidedIssue } from "./guided-quotation-issue.server";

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

type StatusQuote = Pick<
  Quote,
  "id" | "created_by" | "lead_id" | "client_id" | "status" | "issued_version_id"
> & { sales_brief_id: string | null; has_review: boolean };

function mapStatus(
  base: QuotationApprovalStatus,
  quote: StatusQuote,
  review: GuidedApprovalReviewView | null,
  issuedVersion: number | undefined,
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

  if (quote.status === "expired" || quote.status === "accepted") {
    return {
      ...status,
      ...confirmed,
      stage: quote.status,
      ...(issuedVersion !== undefined ? { issued_version: issuedVersion } : {}),
    };
  }
  if (issuedVersion !== undefined) {
    return { ...status, ...confirmed, stage: "issued", issued_version: issuedVersion };
  }

  switch (quote.status) {
    case "draft":
    case "revised": {
      const pending = pendingApprovalReviewFields(review);
      if (pending.approval_review_url) return { ...status, stage: "awaiting_browser", ...pending };
      return quote.has_review ? base : { ...status, stage: "draft" };
    }
    case "pending_approval":
      if (confirmed && current?.approvalStatus === "pending" && current.managerUrl) {
        return {
          ...status,
          ...confirmed,
          stage: "pending_manager",
          manager_url: current.managerUrl,
        };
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
  auth: RequestAuthorization,
  quoteNumber: string,
): Promise<QuotationApprovalStatus> {
  const base: QuotationApprovalStatus = {
    read_only: true,
    quote_number: quoteNumber,
    quotation_status: null,
    stage: "unavailable",
    as_of: new Date().toISOString(),
  };
  const owner = auth.actor.profileId;
  try {
    return await transaction(async (db) => {
      await db.query("set transaction isolation level repeatable read, read only");
      const matches = await query<StatusQuote>(
        `select q.id,q.created_by,q.lead_id,q.client_id,q.sales_brief_id,q.status,q.issued_version_id,
           exists(select 1 from guided_quote_approval_reviews r
             where r.owner_id=$1 and r.quote_id=q.id) has_review
           from quotes q where q.created_by=$1 and q.number=$2 limit 2`,
        [owner, quoteNumber],
        db,
      );
      if (matches.length !== 1) return base;
      const [quote] = matches;
      requireResolvedCapability(auth, "quotes.view", {
        resourceType: "quote",
        resourceId: quote.id,
        ownerProfileId: owner,
      });
      if (quote.sales_brief_id) {
        requireResolvedCapability(auth, "quotes.view", {
          resourceType: "sales_brief",
          resourceId: quote.sales_brief_id,
          ownerProfileId: owner,
        });
      }
      if ((quote.lead_id || quote.client_id) && !(await guidedQuoteSubject(db, auth, quote))) {
        return base;
      }
      await leadConsent(owner, db, false);

      // The same verified view backs the browser and Sasha's readers. Use its
      // transaction-aware lookup so lifecycle and review evidence agree.
      const review = quote.has_review
        ? await getGuidedApprovalReviewForQuote(db, owner, quote.id)
        : null;
      const issue =
        quote.issued_version_id && ["sent", "viewed", "accepted", "expired"].includes(quote.status)
          ? await visibleGuidedIssue(db, owner, quote.id)
          : null;
      return mapStatus(base, quote, review, issue?.status === "issued" ? issue.version : undefined);
    });
  } catch (error) {
    if (error instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(error.code)) {
      return base;
    }
    throw error;
  }
}
