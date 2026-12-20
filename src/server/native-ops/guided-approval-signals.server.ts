import { loadProfileAuthorizations } from "@/server/auth/authorization.server";
import { queryOne, type Queryable } from "@/server/db/neon.server";
import {
  GUIDED_APPROVAL_REQUEST_SCOPE,
  guidedApprovalBatch,
  approvalViewAllowed,
  guidedApprovalReceipts,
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

/** Existing readers must keep working before migration 059 is applied. */
export async function guidedApprovalReviewsAvailable(db: Queryable): Promise<boolean> {
  const row = await queryOne<{ present: boolean }>(
    "select to_regclass('public.guided_quote_approval_reviews') is not null as present",
    [],
    db,
  );
  return !!row?.present;
}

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
  tablePresent?: boolean,
): Promise<VerifiedGuidedApprovalEvidence | null> {
  if (tablePresent === false) return null;
  if (tablePresent === undefined && !(await guidedApprovalReviewsAvailable(db))) return null;
  return (await approvalEvidenceById(db, owner, [approvalId])).get(approvalId) ?? null;
}

export async function approvalEvidenceById(
  db: Queryable,
  owner: string,
  approvalIds: readonly string[],
  checked?: ReadonlyMap<string, GuidedApprovalReviewView>,
) {
  const evidence = new Map<string, VerifiedGuidedApprovalEvidence>();
  const missing = new Set(approvalIds);
  for (const review of checked?.values() ?? []) {
    const receipt = review.receipt;
    if (!receipt || receipt.ownerId !== owner || !missing.delete(receipt.approvalId)) continue;
    evidence.set(receipt.approvalId, {
      approval_id: receipt.approvalId,
      approval_request_receipt: receipt.receiptId,
      reviewer_name: receipt.reviewerName,
    });
  }
  for (const receipt of await guidedApprovalReceipts(db, owner, [...missing])) {
    evidence.set(receipt.approvalId, {
      approval_id: receipt.approvalId,
      approval_request_receipt: receipt.receiptId,
      reviewer_name: receipt.reviewerName,
    });
  }
  return evidence;
}

// The commercial and revision sources run serially inside one repeatable-read
// briefing. Remember both matches and misses, only for this request and snapshot.
export function briefingApprovalLoader() {
  let snapshot: Queryable | undefined;
  const checked = new Set<string>();
  const deniedRequests = new Set<string>();
  const deniedApprovals = new Set<string>();
  const reviews = new Map<string, GuidedApprovalReviewView>();
  const ready = new Set<string>();
  return async (db: Queryable, ids: readonly string[], includeReadiness: boolean) => {
    if (snapshot && snapshot !== db) throw new Error("Approval snapshot changed");
    snapshot = db;
    const missing = ids.filter((id) => !checked.has(id));
    if (missing.length) {
      const batch = await guidedApprovalBatch(db, missing, includeReadiness);
      for (const id of missing) checked.add(id);
      for (const [id, review] of batch.reviews) reviews.set(id, review);
      for (const id of batch.ready) ready.add(id);
      for (const id of batch.deniedRequests) deniedRequests.add(id);
      for (const id of batch.deniedApprovals) deniedApprovals.add(id);
    }
    return { reviews, ready, deniedRequests, deniedApprovals };
  };
}

export async function guidedApprovalReviewsForQuotes(
  db: Queryable,
  owner: string,
  quoteIds: readonly string[],
  tablePresent?: boolean,
): Promise<Map<string, GuidedApprovalReviewView>> {
  const reviews = new Map<string, GuidedApprovalReviewView>();
  if (!quoteIds.length || !guidedApprovalEnabledFor(owner)) return reviews;
  if (tablePresent === false) return reviews;
  if (tablePresent === undefined && !(await guidedApprovalReviewsAvailable(db))) return reviews;
  return (await guidedApprovalBatch(db, quoteIds)).reviews;
}

/**
 * Retain verified submission evidence on manager-decision signals in the requested deals view.
 * Legacy decisions without a confirmed 6B review keep no submission evidence.
 */
export async function attachGuidedApprovalDecisionEvidence(
  db: Queryable,
  owner: string,
  rows: Signal[],
  load?: ReturnType<typeof briefingApprovalLoader>,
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
  if (!(await guidedApprovalReviewsAvailable(db))) return rows;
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
  const evidenceByApproval = await approvalEvidenceById(
    db,
    owner,
    [...approvalByDecision.values()],
    (await load?.(db, [], false))?.reviews,
  );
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

/**
 * Merge the exact replacement quote's prepared review or verified decision evidence onto the
 * existing revision signal so the family keeps one signal across revision stages.
 */
export async function attachGuidedRevisionEvidence(
  db: Queryable,
  owner: string,
  rows: Signal[],
  load: ReturnType<typeof briefingApprovalLoader> = briefingApprovalLoader(),
): Promise<Signal[]> {
  const config = leadConfig();
  if (config?.owner !== owner) return rows;
  const revisionRows = rows.filter(
    (row) => row.key.startsWith("quote:") && row.key.endsWith(":revision"),
  );
  if (!revisionRows.length) return rows;
  const briefIds = [
    ...new Set(revisionRows.map((row) => row.key.slice("quote:".length, -":revision".length))),
  ];
  const tablePresent = await guidedApprovalReviewsAvailable(db);
  const latest = await db.query<{
    brief_id: string;
    quote_id: string;
    number: string | null;
    status: string;
    approval_id: string | null;
    assigned_to: string | null;
    decision_id: string | null;
    guided: boolean;
  }>(
    `with latest as (
       select distinct on (sales_brief_id) sales_brief_id brief_id,id quote_id,number,status
       from quotes where created_by=$1 and sales_brief_id=any($2::uuid[])
       order by sales_brief_id,created_at desc,id desc
     )
     select q.*,a.id approval_id,a.assigned_to,d.id decision_id,
       (q.status='rejected' and (
         ${tablePresent ? "exists(select 1 from guided_quote_approval_reviews r where r.quote_id=q.quote_id and r.state='confirmed')" : "false"}
         or exists(select 1 from command_receipts c where c.scope=$4 and c.actor_id=$1
            and c.result->>'quoteId'=q.quote_id::text)
       )) guided
     from latest q
     left join lateral (
       select id,assigned_to,status,requested_by,superseded_by
       from human_approvals where approval_type='quote_send' and context_data->>'quote_id'=q.quote_id::text
       order by created_at desc,id desc limit 1
     ) a on q.status='rejected'
     left join command_receipts d on a.status='rejected' and a.superseded_by is null
       and a.requested_by=$1 and a.assigned_to<>$1 and d.scope=$3 and d.actor_id=a.assigned_to
       and d.idempotency_key=a.id::text and d.result->>'approvalId'=a.id::text
       and d.result->>'quoteId'=q.quote_id::text and d.result->>'decision'='rejected'`,
    [owner, briefIds, GUIDED_DECISION_SCOPE, GUIDED_APPROVAL_REQUEST_SCOPE],
  );
  const quoteByBrief = new Map(latest.rows.map((row) => [row.brief_id, row] as const));
  const legacyAuth = latest.rows.some((q) => q.status === "rejected" && !q.guided && q.decision_id)
    ? (await loadProfileAuthorizations(db, [owner])).get(owner)
    : undefined;
  const approvalEnabled = guidedApprovalEnabledFor(owner);
  const candidates = latest.rows.filter(
    (row) =>
      row.status === "rejected" ||
      (approvalEnabled && (row.status === "draft" || row.status === "revised")),
  );
  const batch = tablePresent
    ? await load(
        db,
        candidates.map((row) => row.quote_id),
        approvalEnabled,
      )
    : null;
  const enriched: Signal[] = [];
  for (const row of rows) {
    if (!row.key.startsWith("quote:") || !row.key.endsWith(":revision")) {
      enriched.push(row);
      continue;
    }
    const family = row.key.slice("quote:".length, -":revision".length),
      quote = quoteByBrief.get(family);
    if (!quote) {
      enriched.push(row);
      continue;
    }
    if (quote.status === "draft" || quote.status === "revised") {
      if (!approvalEnabled || !tablePresent) {
        enriched.push(row);
        continue;
      }
      if (batch?.deniedRequests.has(quote.quote_id)) {
        enriched.push({
          ...row,
          sales_action: row.sales_action && { ...row.sales_action, stage: "blocked_review" },
          next: "Review the saved changes and check your access with an administrator.",
        });
        continue;
      }
      const fields = pendingApprovalReviewFields(batch?.reviews.get(quote.quote_id));
      const prepared = !!fields.approval_review_url;
      if (!prepared && !batch?.ready.has(quote.quote_id)) {
        enriched.push({
          ...row,
          sales_action: row.sales_action && {
            family,
            stage: "blocked_review",
            work: row.sales_action.work,
          },
        });
        continue;
      }
      enriched.push({
        ...row,
        ...fields,
        sales_action:
          prepared &&
          row.replacement_status === "draft" &&
          row.sales_action?.family === family &&
          (row.sales_action.stage === "draft_review" ||
            row.sales_action.stage === "revision_review") &&
          fields.approval_summary?.quoteId === quote.quote_id &&
          fields.approval_summary.quoteNumber === row.replacement_reference
            ? { ...row.sales_action, stage: "submission_review" }
            : row.sales_action,
        next: prepared
          ? "Open the exact approval_review_url as Review and submit for approval after checking the total, validity, reviewer and any pricing exception reason. Only the signed-in salesperson can submit it in their browser."
          : "Ask Sasha to prepare the approval review, then open the exact returned approval_review_url as Review and submit for approval. Only the signed-in salesperson can submit it in their browser.",
      });
      continue;
    }
    if (quote.status === "rejected") {
      // Keep the detailed workspace intact, but do not promote a denied
      // decision or an unverified stale receipt into a revision action.
      if (quote.approval_id && batch?.deniedApprovals.has(quote.approval_id)) {
        enriched.push({ ...row, sales_action: undefined });
        continue;
      }
      const view = batch?.reviews.get(quote.quote_id);
      const verified =
        quote.approval_id &&
        quote.decision_id &&
        quote.number &&
        quote.number === row.replacement_reference &&
        (quote.guided
          ? view?.state === "confirmed" &&
            view.receipt?.quoteId === quote.quote_id &&
            view.receipt.approvalId === quote.approval_id &&
            view.current.approvalStatus === "rejected" &&
            view.current.decisionReceiptId === quote.decision_id
          : legacyAuth &&
            approvalViewAllowed(legacyAuth, {
              id: quote.approval_id,
              assigned_to: quote.assigned_to,
            }));
      const sales_action =
        row.sales_action?.stage === "draft_review" && row.replacement_status === "rejected"
          ? {
              ...row.sales_action,
              stage: verified ? ("revision_review" as const) : ("blocked_review" as const),
            }
          : row.sales_action;
      if (view?.state === "confirmed" && view.receipt) {
        enriched.push({
          ...row,
          sales_action,
          approval_id: view.receipt.approvalId,
          approval_request_receipt: view.receipt.receiptId,
          reviewer_name: view.receipt.reviewerName,
          ...(view.current.decisionReceiptId
            ? { decision_receipt: view.current.decisionReceiptId }
            : {}),
          ...(view.current.reviewerNotes !== undefined
            ? { reviewer_notes: view.current.reviewerNotes }
            : {}),
        });
        continue;
      }
      enriched.push({ ...row, sales_action });
      continue;
    }
    enriched.push(row);
  }
  return enriched;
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
    const quote = current.quoteStatus.toLowerCase(),
      issued = current.issued === true || quote === "sent" || quote === "viewed";
    const status =
      quote === "expired"
        ? "expired"
        : quote === "accepted"
          ? "accepted"
          : issued
            ? "issued"
            : current.approvalStatus === "approved" || current.approvalStatus === "rejected"
              ? current.approvalStatus
              : current.approvalStatus === "pending"
                ? "pending_approval"
                : "confirmed";
    return {
      status,
      saved: false,
      review_state: "confirmed" as const,
      approval_status: current.approvalStatus,
      quote_status: current.quoteStatus,
      approval_id: receipt.approvalId,
      approval_request_receipt: receipt.receiptId,
      reviewer_name: receipt.reviewerName,
      ...(current.issued
        ? {
            issued: true,
            current_issued: current.currentIssued ?? false,
            send_recorded: !!current.sendRecorded,
          }
        : {}),
      ...(current.approvalStatus === "pending" && current.managerUrl
        ? { manager_url: current.managerUrl }
        : {}),
      ...(current.decisionReceiptId ? { decision_receipt: current.decisionReceiptId } : {}),
      ...(current.reviewerNotes !== undefined ? { reviewer_notes: current.reviewerNotes } : {}),
      approval_summary: view.summary,
      message:
        status === "expired"
          ? "This quotation has expired. The immutable submission receipt is preserved, but the quotation is no longer current."
          : status === "accepted"
            ? "The quotation was accepted. The immutable submission receipt is preserved; check the briefing for the current fulfillment status."
            : status === "issued"
              ? current.currentIssued === false
                ? "This submission was issued as an earlier version. The immutable receipt is unchanged; check the current quotation."
                : current.sendRecorded
                  ? "Issued · Send recorded by Sales. ClientOps has not verified delivery."
                  : "Issued · Sending unconfirmed. Issuance does not record a manual send or verified client delivery."
              : status === "approved"
                ? "This guided approval review was already confirmed and the assigned manager approved the quotation internally. Check the briefing for the decision receipt and PDF next step. Issuance and sending remain separate."
                : status === "rejected"
                  ? "This guided approval review was already confirmed and the assigned manager requested changes. Check the briefing for the shared reviewer notes and revision action."
                  : status === "pending_approval"
                    ? "This guided approval review was already confirmed. The approval request is pending with the assigned manager; check the briefing for approval_request_receipt and the Manager review link."
                    : "The submission receipt is preserved, but the approval request is not current. Check the briefing for the quotation's current status.",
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
