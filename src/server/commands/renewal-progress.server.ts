import {
  GUIDED_DECISION_SCOPE,
  guidedManagerReviewUrl,
  guidedManagerLinkReady,
} from "./guided-quote-decision.server";
import {
  approvalViewAllowed,
  quoteRequestAllowed,
  getGuidedApprovalReviewForQuote,
  type GuidedApprovalReviewView,
  type GuidedApprovalSummary,
  type RenewalApproval,
} from "./guided-quote-approval.server";
import { guidedQuoteSubjects, renewalFollowthroughEnabled } from "./guided-quote-subject.server";
import { optionalRevisionState, revisionEnabled } from "./guided-quotation-revision.server";
import { visibleGuidedIssue } from "./guided-quotation-issue.server";
import { followthroughStatus } from "./guided-quotation-followthrough.server";
import { guidedQuotationPdfEnabled } from "./guided-quotation-pdf.server";
import {
  guidedApprovalEnabledFor,
  guidedApprovalReviewsAvailable,
  pendingApprovalReviewFields,
  verifiedGuidedApprovalEvidence,
  type VerifiedGuidedApprovalEvidence,
} from "@/server/native-ops/guided-approval-signals.server";
import { queryOne, type Queryable } from "@/server/db/neon.server";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { denied } from "./sales-brief.server";

const origin = "https://clientops-uat-20260930.vercel.app";

export type RenewalProgressStage =
  | "draft"
  | "awaiting_manager"
  | "changes_requested"
  | "approved_pdf_needed"
  | "unissued_pdf_ready"
  | "issuance_authorization_needed"
  | "ready_to_issue"
  | "issued"
  | "awaiting_client_response"
  | "follow_up_due"
  | "acceptance_pending"
  | "acceptance_verified"
  | "accounting_accepted"
  | "declined"
  | "wrong_contact"
  | "expired"
  | "reconcile";

export type RenewalProgress = {
  stage: RenewalProgressStage;
  label: string;
  next_owner: "Sales" | "Assigned manager" | "Operations" | "Accounting";
  next_action: string;
  quote_url: string;
  manager_url?: string;
  pdf_url?: string;
  conversion_url?: string;
  issue_url?: string;
  issued_pdf_url?: string;
  decision_receipt?: string;
  official_pdf_receipt?: string;
  issuance_receipt?: string;
  issued_version?: number;
  send_url?: string;
  outcome_url?: string;
  accounting_url?: string;
  send_receipt?: string;
  follow_up_task_id?: string;
  follow_up_due?: string;
  client_outcome_receipt?: string;
  acceptance_receipt?: string;
  job_sheet?: { id: string; number: string; status: string };
  opportunity_status?: "open" | "won";
  approval_review_url?: string;
  approval_review_expires_at?: string;
  approval_summary?: GuidedApprovalSummary;
  approval_id?: string;
  approval_request_receipt?: string;
  reviewer_name?: string;
  reviewer_notes?: string;
  revision_url?: string;
};

type ProgressRow = {
  id: string;
  created_by: string;
  lead_id: string | null;
  client_id: string | null;
  number: string | null;
  status: string;
  acceptance: {
    receipt_id: string;
    status: string;
    job_id: string;
    job_number: string;
    deal_status: string;
  } | null;
  conversion_receipt: string | null;
};

export async function renewalProgressRows(
  db: Queryable,
  auth: RequestAuthorization,
  ids: readonly string[],
) {
  const visible = new Map<string, ProgressRow>();
  if (!ids.length) return visible;
  const pdf = guidedQuotationPdfEnabled();
  const { rows } = await db.query<ProgressRow>(
    `select q.id,q.created_by,q.lead_id,q.client_id,q.number,q.status,
       ${pdf ? "p.conversion_receipt" : "null::uuid conversion_receipt"},
       to_jsonb(accepted) acceptance
     from quotes q
     ${pdf ? "left join guided_quotation_pdfs p on p.quote_id=q.id" : ""}
     left join lateral (
       select a.receipt_id,j.status,j.id job_id,coalesce(j.job_number,j.number) job_number,deal.status deal_status
       from guided_quotation_acceptances a join job_sheets j on j.id=a.job_sheet_id
       join sales_renewal_drafts d on d.id=a.renewal_draft_id
       join deals deal on deal.id=d.deal_id
       where a.quote_id=q.id and a.sales_owner_id=$2
     ) accepted on true
     where q.id=any($1::uuid[]) and q.created_by=$2`,
    [ids, auth.actor.profileId],
  );
  const subjects = await guidedQuoteSubjects(db, auth, rows);
  for (const row of rows) if (subjects.has(row.id)) visible.set(row.id, row);
  return visible;
}

/** Read-only projection of the existing approval, PDF and issuance evidence. */
export async function renewalProgress(
  db: Queryable,
  auth: RequestAuthorization,
  quoteId: string,
  prefetchedReview?: GuidedApprovalReviewView | null,
  approvalTable?: boolean,
  prefetchedApproval?: VerifiedGuidedApprovalEvidence | null,
  listed?: {
    quote: ProgressRow;
    approval: RenewalApproval["approval"];
    canRequest: boolean;
    managerReady: boolean;
  },
): Promise<RenewalProgress> {
  if (!renewalFollowthroughEnabled()) return denied();
  const owner = auth.actor.profileId;
  const quote = listed
    ? listed.quote
    : (await renewalProgressRows(db, auth, [quoteId])).get(quoteId);
  if (!quote || quote.id !== quoteId || quote.created_by !== owner) return denied();
  const base = { quote_url: origin + "/quotes/" + quote.id };
  const accepted = quote.acceptance;
  if (accepted) {
    const accountingAccepted = accepted.status === "accepted";
    return {
      ...base,
      stage: accountingAccepted ? "accounting_accepted" : "acceptance_verified",
      label: accountingAccepted
        ? "Accounting accepted"
        : "Acceptance verified · " + accepted.job_number + " created",
      next_owner: "Accounting",
      next_action: accountingAccepted
        ? "Accounting completed sign-off. Changes go through Accounting."
        : "Accounting reviews the new job sheet, billing and sign-off separately.",
      acceptance_receipt: accepted.receipt_id,
      job_sheet: { id: accepted.job_id, number: accepted.job_number, status: accepted.status },
      opportunity_status: accepted.deal_status === "won" ? "won" : "open",
    };
  }
  const approvalTableAvailable = approvalTable ?? (await guidedApprovalReviewsAvailable(db));
  if (quote.status === "draft" || quote.status === "revised") {
    const approvalEnabled = guidedApprovalEnabledFor(owner);
    const canRequest = listed?.canRequest ?? quoteRequestAllowed(auth, owner, quote);
    const approvalReady = approvalEnabled && approvalTableAvailable && canRequest;
    const review =
      approvalReady && prefetchedReview === undefined
        ? await getGuidedApprovalReviewForQuote(db, owner, quote.id)
        : prefetchedReview;
    const fields = approvalReady ? pendingApprovalReviewFields(review) : {};
    const prepared = !!fields.approval_review_url;
    return {
      ...base,
      stage: "draft",
      label: "Draft saved",
      next_owner: "Sales",
      next_action: !canRequest
        ? "Review the saved quotation and check your access with an administrator."
        : approvalReady
          ? prepared
            ? "Open the exact approval_review_url as Review and submit for approval after checking the total, validity, reviewer and any pricing exception reason. Only the signed-in salesperson can submit it in their browser."
            : "Ask Sasha to prepare the approval review, then open the exact returned approval_review_url as Review and submit for approval. Only the signed-in salesperson can submit it in their browser."
          : "Review the saved renewal quotation and request approval in your signed-in Sales browser.",
      ...fields,
    };
  }
  const approval = listed
    ? listed.approval
    : await queryOne<{
        id: string;
        status: string;
        assigned_to: string | null;
        reviewer_notes: string | null;
      }>(
        `select id,status,assigned_to,reviewer_notes from human_approvals where approval_type='quote_send'
       and context_data->>'quote_id'=$1 order by created_at desc,id desc limit 1`,
        [quote.id],
        db,
      );
  const approvalVisible = !!approval && approvalViewAllowed(auth, approval);
  const decision =
    approvalVisible && approval?.assigned_to
      ? listed
        ? listed.approval?.decision_id
          ? { id: listed.approval.decision_id }
          : null
        : await queryOne<{ id: string }>(
            `select id from command_receipts where scope=$1
             and actor_id=$2 and idempotency_key=$3 and result is not null
             and result->>'approvalId'=$3 and result->>'quoteId'=$4 and result->>'decision'=$5
           order by created_at desc,id desc limit 1`,
            [GUIDED_DECISION_SCOPE, approval.assigned_to, approval.id, quote.id, approval.status],
            db,
          )
      : null;
  const approvalEvidence =
    approvalVisible && approvalTableAvailable && approval
      ? prefetchedApproval === undefined
        ? await verifiedGuidedApprovalEvidence(db, owner, approval.id, true)
        : prefetchedApproval?.approval_id === approval.id
          ? prefetchedApproval
          : null
      : null;
  if (quote.status === "pending_approval") {
    const ready =
      approvalVisible &&
      approval?.status === "pending" &&
      (listed
        ? listed.managerReady
        : (await guidedManagerLinkReady(db, owner, quote.id, approval.id)).ready);
    return {
      ...base,
      stage: approvalVisible && approval?.status !== "pending" ? "reconcile" : "awaiting_manager",
      label:
        approvalVisible && approval?.status !== "pending"
          ? "Approval needs reconciliation"
          : "Awaiting assigned manager",
      next_owner: ready ? "Assigned manager" : "Sales",
      next_action: ready
        ? "The assigned manager must sign in separately and review the quotation."
        : "Check the approval status and reviewer assignment with an administrator.",
      ...(ready && approval ? { manager_url: guidedManagerReviewUrl(approval.id) } : {}),
      ...(approvalEvidence ?? {}),
    };
  }
  if (quote.status === "rejected") {
    const revision = revisionEnabled() ? await optionalRevisionState(db, owner, quote.id) : null;
    const revisionUrl =
      revision?.status === "rejected" && revision.revisionUrl
        ? revision.revisionUrl
        : quote.lead_id
          ? origin + "/leads/" + quote.lead_id + "?tab=quotes"
          : quote.client_id
            ? origin + "/clients/" + quote.client_id + "?tab=quotes"
            : undefined;
    return {
      ...base,
      stage: "changes_requested",
      label: "Changes requested",
      next_owner: "Sales",
      next_action:
        "Review the manager’s feedback and revise the renewal quotation in your signed-in Sales browser.",
      ...(decision ? { decision_receipt: decision.id } : {}),
      ...(approvalEvidence ?? {}),
      ...(approvalVisible && approval?.reviewer_notes
        ? { reviewer_notes: approval.reviewer_notes }
        : {}),
      ...(revisionUrl ? { revision_url: revisionUrl } : {}),
    };
  }
  const pdf = quote.conversion_receipt ? { conversion_receipt: quote.conversion_receipt } : null;
  if (quote.status === "approved" && !pdf)
    return {
      ...base,
      stage: "approved_pdf_needed",
      label: "Approved internally · PDF needed",
      next_owner: "Sales",
      next_action:
        "Review the official renewal quotation and confirm PDF creation in your signed-in Sales browser.",
      ...(approvalVisible
        ? { conversion_url: origin + "/api/guided-quotation-conversion?id=" + quote.id }
        : {}),
      ...(approvalVisible && decision ? { decision_receipt: decision.id } : {}),
      ...(approvalEvidence ?? {}),
    };
  if (quote.status === "approved" && pdf) {
    const issue = await visibleGuidedIssue(db, owner, quote.id);
    if (issue?.status === "ready")
      return {
        ...base,
        stage: "ready_to_issue",
        label: "Ready for issuance",
        next_owner: "Sales",
        next_action: "Review and issue the approved renewal in your signed-in Sales browser.",
        pdf_url: origin + "/api/guided-quotation-pdf?id=" + quote.id,
        official_pdf_receipt: pdf.conversion_receipt,
        ...(approvalVisible
          ? { issue_url: issue.reviewUrl, decision_receipt: issue.decision }
          : {}),
        ...(approvalEvidence ?? {}),
      };
    return {
      ...base,
      stage: "issuance_authorization_needed",
      label: "Unissued official PDF ready · Issuance authorization needed",
      next_owner: "Operations",
      next_action:
        "Review the unissued PDF. Issuance needs an active UAT operator grant for this quotation.",
      pdf_url: origin + "/api/guided-quotation-pdf?id=" + quote.id,
      official_pdf_receipt: pdf.conversion_receipt,
      ...(approvalEvidence ?? {}),
    };
  }
  const issue = await visibleGuidedIssue(db, owner, quote.id);
  if (issue?.status === "issued") {
    if (!issue.current)
      return {
        ...base,
        stage: issue.number === quote.number ? "expired" : "reconcile",
        label: "Issued version needs review",
        next_owner: "Sales",
        next_action: "Check the current issued version and validity with Sasha.",
        issued_pdf_url: issue.url,
      };
    const followed = await followthroughStatus(db, owner, quote.id);
    const issued = {
      ...base,
      label: "Issued · Sending unconfirmed",
      next_owner: "Sales" as const,
      next_action:
        "Download the issued renewal PDF. Record the manual send separately after the team sends it.",
      pdf_url: origin + "/api/guided-quotation-pdf?id=" + quote.id,
      issued_pdf_url: issue.url,
      ...(approvalVisible ? { issue_url: issue.reviewUrl, decision_receipt: issue.decision } : {}),
      official_pdf_receipt: issue.internal,
      issuance_receipt: issue.receipt,
      issued_version: issue.version,
      send_url: followed?.sendUrl,
      send_receipt: followed?.send?.receipt_id,
      follow_up_task_id: followed?.followup?.task_id,
      follow_up_due: followed?.followup?.due_date,
      client_outcome_receipt: followed?.latest?.receipt_id,
      opportunity_status: "open" as const,
    };
    if (!followed || followed.stage === "send_required")
      return { ...issued, stage: "issued" as const };
    if (followed.stage === "awaiting_response")
      return {
        ...issued,
        stage: "awaiting_client_response" as const,
        label: "Sent recorded by Sales · awaiting client response",
        next_action: "Follow up on " + (followed.followup?.due_date ?? "the agreed date") + ".",
      };
    if (followed.stage === "follow_up_due")
      return {
        ...issued,
        stage: "follow_up_due" as const,
        label: "Quotation follow-up due",
        outcome_url: followed.outcomeUrl,
        next_action: "Record the client outcome in your signed-in Sales browser.",
      };
    if (followed.stage === "changes_requested")
      return {
        ...issued,
        stage: "changes_requested" as const,
        label: "Client requested changes",
        next_action: "Review the client note and prepare a replacement through guided revisions.",
      };
    if (followed.stage === "acceptance_pending")
      return {
        ...issued,
        stage: "acceptance_pending" as const,
        label: "Client indicated acceptance · Accounting verification required",
        next_owner: "Accounting" as const,
        next_action:
          "Share the returned Accounting review link. A separate authorized Accounting user must verify the original evidence.",
        accounting_url: followed.accountingUrl,
        outcome_url: followed.outcomeUrl,
      };
    if (followed.stage === "declined")
      return {
        ...issued,
        stage: "declined" as const,
        label: "Client declined",
        next_action: "No further follow-up is suggested for this issued version.",
      };
    if (followed.stage === "wrong_contact")
      return {
        ...issued,
        stage: "wrong_contact" as const,
        label: "Contact needs review",
        outcome_url: followed.outcomeUrl,
        next_action: "Check the recipient and evidence before restarting follow-up.",
      };
    return {
      ...issued,
      stage: "reconcile" as const,
      label: "Renewal follow-up needs reconciliation",
      next_action: "Check the recorded send, task and receipt with the renewal owner.",
    };
  }
  return {
    ...base,
    stage: quote.status === "expired" ? "expired" : "reconcile",
    label: "Renewal needs reconciliation",
    next_owner: "Sales",
    next_action: "Ask Sasha to recheck the current renewal evidence before proceeding.",
  };
}
