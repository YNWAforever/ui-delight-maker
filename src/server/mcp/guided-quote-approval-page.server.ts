import { escape as esc, reviewPage } from "./browser-review-html.server";
import { receiptRedirect } from "./sales-review-request.server";
import {
  GuidedApprovalRequestRefusal,
  guidedQuoteApprovalRequest,
} from "./guided-quote-approval-request.server";
import {
  confirmGuidedApprovalReview,
  readGuidedApprovalReviewBinding,
  readGuidedApprovalReview,
  type GuidedApprovalReviewResult,
  type GuidedApprovalReviewView,
  type GuidedApprovalSummary,
} from "@/server/commands/guided-quote-approval.server";

const page = (status: number, title: string, body: string) =>
  reviewPage(status, title, body, "Guided approval request");

const denied = () =>
  page(
    403,
    "Guided approval request unavailable",
    "<p>Use the signed-in UAT Sales browser that owns this approval request. Ask Sasha to prepare a fresh review if this link no longer works.</p>",
  );

const money = (value: number) =>
  value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const amountText = (currency: string, value: number) => `${currency} ${money(value)}`;
const amount = (currency: string, value: number) => esc(amountText(currency, value));

const dateTime = (value: string) => {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Singapore",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(parsed);
};

const details = (rows: Array<[string, string]>) =>
  "<dl>" +
  rows.map(([key, value]) => "<dt>" + esc(key) + "</dt><dd>" + esc(value) + "</dd>").join("") +
  "</dl>";

function pricingLine(line: GuidedApprovalSummary["pricing"][number], currency: string) {
  const priceKind =
    line.discount > 0
      ? `${line.discount}% discount`
      : line.exception
        ? "proposed fixed unit price"
        : "standard price";
  const standard =
    line.standard === null
      ? "Unlisted price"
      : `Standard rate ${amountText(currency, line.standard)}`;
  return `<section class="message"><strong>${esc(line.service)}</strong>
<p>${esc(line.description)}</p>
<div>${line.quantity} × ${amount(currency, line.gross)} · ${esc(priceKind)}</div>
<div>Net unit ${amount(currency, line.net)} · Line total <strong>${amount(currency, line.total)}</strong></div>
<p>${esc(standard)}${line.exception ? " · Manager approval required" : ""}</p>
${line.reason ? `<p>Internal pricing reason: ${esc(line.reason)}</p>` : ""}</section>`;
}

function summaryHtml(view: GuidedApprovalReviewView) {
  const s = view.summary;
  const budget = s.budget === null ? "Not specified" : amountText(s.currency, s.budget);
  const variance =
    s.budgetVariance === null
      ? "Not specified"
      : s.budgetVariance < 0
        ? `Over by ${amountText(s.currency, Math.abs(s.budgetVariance))}`
        : `Remaining ${amountText(s.currency, s.budgetVariance)}`;
  return `<h2>${esc(s.company)}</h2>
<p><strong>${esc(s.quoteNumber)}</strong> · brief v${s.briefVersion} · ${esc(s.businessUnit)}</p>
<p>${esc(s.briefTitle)}</p>
<p><strong>Internal UAT approval request.</strong> Submitting sends this exact quotation to the assigned manager for approval. Submission does not issue or send the quotation.</p>
${details([
  ["Review link ID", view.reviewId],
  ["Reviewer", s.reviewer.name],
  ["Quotation valid until", s.validUntil ?? "See quotation"],
  ["Review expires", `${dateTime(view.expiresAt)} Singapore time`],
])}
<h2>Scope</h2>
${details([
  ["Objective", s.scope.objective],
  ["Audience", s.scope.audience],
  ["Timeline", s.scope.timeline],
  ["KPI", s.scope.kpi],
  ["Dependencies", s.scope.dependencies || "None specified"],
  ["Exclusions", s.scope.exclusions || "None specified"],
])}
<h2>Proposed fees · ${esc(s.currency)}</h2>
${s.pricing.map((line) => pricingLine(line, s.currency)).join("")}
<h2>Total · ${amount(s.currency, s.total)}</h2>
${details([
  ["Planning budget", budget],
  ["Budget variance", variance],
])}`;
}

function currentStatus(current: GuidedApprovalReviewView["current"]) {
  const quote = current.quoteStatus.toLowerCase();
  if (quote === "expired") return "Quotation expired";
  if (quote === "rejected" || current.approvalStatus === "rejected") return "Changes requested";
  if (quote === "accepted") return "Accepted";
  if (current.issued) {
    if (current.currentIssued === false)
      return "Earlier issued version · Current quotation needs review";
    if (current.sendRecorded) return "Issued · Send recorded by Sales";
    return "Issued · Sending unconfirmed";
  }
  if (quote === "sent" || quote === "viewed") return "Issued · Sending unconfirmed";
  if (quote === "pending_approval") {
    if (current.approvalStatus === "pending") return "Pending manager approval";
    return current.approvalStatus === "approved"
      ? "Manager approved · Quotation status pending"
      : "Approval not current";
  }
  if (current.approvalStatus === "pending") return "Pending manager approval";
  if (current.approvalStatus === "approved") {
    return quote === "approved"
      ? "Approved internally"
      : "Approval recorded · Current quotation changed";
  }
  if (quote === "approved") return "Approval not current · Quotation approved";
  const label = current.quoteStatus.replaceAll("_", " ").replaceAll("-", " ").trim();
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : "Status unavailable";
}

function receiptHtml(view: GuidedApprovalReviewView) {
  const r = view.receipt!;
  return `<h2>${esc(view.summary.company)}</h2>
<p><strong>This immutable receipt records the exact quotation submitted for manager approval.</strong> Later decisions or quotation changes do not alter it. Submission does not issue or send the quotation.</p>
${details([
  ["Review link ID", r.reviewId],
  ["Approval request ID", r.approvalId],
  ["Submission receipt ID", r.receiptId],
  ["Quote number", r.quoteNumber],
  ["Reviewer", r.reviewerName],
  ["Submitted", `${dateTime(r.confirmedAt)} Singapore time`],
  ["Submitted total", amountText(r.currency, r.total)],
  ["Status", currentStatus(view.current)],
])}`;
}

type ReviewState = GuidedApprovalReviewView["state"];
type TerminalState = Extract<ReviewState, "expired" | "cancelled" | "superseded">;

const terminalState = (state: ReviewState): state is TerminalState =>
  state === "expired" || state === "cancelled" || state === "superseded";

function historyPage(state: GuidedApprovalReviewView["state"]) {
  if (state === "expired")
    return page(
      410,
      "Approval request expired",
      "<p>This approval request expired before submission. Nothing was submitted, and no approval was created. Ask Sasha to prepare a fresh review.</p>",
    );
  if (state === "cancelled")
    return page(
      410,
      "Approval request cancelled",
      "<p>This approval request was cancelled. Nothing was submitted, and no approval was created. Ask Sasha to prepare a fresh review.</p>",
    );
  return page(
    410,
    "Approval request superseded",
    "<p>This approval request was superseded by a newer review. Nothing was submitted, and no approval was created. Use the newer review if it is still valid.</p>",
  );
}

function blockedPage(result: Extract<GuidedApprovalReviewResult, { state: "blocked" }>) {
  if (result.reason === "flag_disabled") return denied();
  if (result.reason === "review_expired" || result.reason === "review_unavailable")
    return page(
      410,
      "Approval request no longer available",
      "<p>This approval request expired, was cancelled, or was superseded. Nothing was submitted. Ask Sasha to prepare a fresh review if needed.</p>",
    );
  const message =
    result.reason === "quote_changed"
      ? "The quotation, pricing, brief or ownership changed after this review was prepared. Nothing was submitted. Ask Sasha to prepare a fresh review."
      : result.reason === "reviewer_unavailable"
        ? "The assigned reviewer is no longer available. Nothing was submitted. Ask Sasha to prepare a fresh review."
        : result.reason === "existing_approval"
          ? "An approval request already exists for this quotation. Nothing was submitted by this review. Check the existing approval or ask Sasha for guidance."
          : "This approval request conflicts with the current quotation or approval state. Nothing was submitted. Ask Sasha to prepare a fresh review.";
  return page(409, "Approval request out of date", `<p>${esc(message)}</p>`);
}

type BrowserOutcome = ReviewState | "blocked" | "denied" | "internal_error";
type ReviewEvidence = Pick<GuidedApprovalReviewView, "reviewId"> &
  Partial<Pick<GuidedApprovalReviewView, "state" | "summary" | "receipt">>;

function browserOutcomeLogger(method: string) {
  return (response: Response, outcome: BrowserOutcome, evidence?: ReviewEvidence) => {
    const receipt = outcome === "confirmed" ? evidence?.receipt : undefined;
    const quoteNumber =
      outcome === "pending" ? evidence?.summary?.quoteNumber : receipt?.quoteNumber;

    console.info("[guided-approval]", {
      method: method === "GET" || method === "POST" ? method : "OTHER",
      httpStatus: response.status,
      outcome,
      state: evidence?.state ?? null,
      ...(evidence && { reviewId: evidence.reviewId }),
      ...(quoteNumber && { quoteNumber }),
      ...(receipt && { approvalId: receipt.approvalId, receiptId: receipt.receiptId }),
    });
    return response;
  };
}

export async function guidedQuoteApprovalPage(request: Request) {
  const finish = browserOutcomeLogger(request.method);
  const refuse = () => finish(denied(), "denied");
  let verifiedPostReviewId: string | undefined;

  try {
    const { id, actor, enabled, form, proof, verify } = await guidedQuoteApprovalRequest(request);
    const view = await readGuidedApprovalReview(actor, id);
    if (view && (view.reviewId !== id || (view.state === "confirmed" && !view.receipt)))
      return refuse();

    if (request.method === "POST") {
      if (!enabled || !form) return refuse();
      const binding = view ?? (await readGuidedApprovalReviewBinding(actor, id));
      if (!binding || binding.reviewId !== id) return refuse();
      const csrf = proof(binding.digest, binding.reviewerId);
      verify(csrf);
      verifiedPostReviewId = binding.reviewId;
      const result = await confirmGuidedApprovalReview(actor, id);
      if (result.state === "blocked") {
        if (result.reason === "review_unavailable") {
          const current = terminalState(binding.state)
            ? binding
            : await readGuidedApprovalReviewBinding(actor, id);
          if (current?.reviewId === id && terminalState(current.state))
            return finish(historyPage(current.state), current.state, current);
          return refuse();
        }
        if (result.reason === "flag_disabled") return refuse();
        const outcome = result.reason === "review_expired" ? "expired" : "blocked";
        return finish(blockedPage(result), outcome, { reviewId: binding.reviewId });
      }
      const saved = result.review;
      if (saved.reviewId !== id) return refuse();
      if (saved.state === "confirmed" && saved.receipt)
        return finish(receiptRedirect(request), "confirmed", saved);
      if (terminalState(saved.state)) return finish(historyPage(saved.state), saved.state, saved);
      return finish(blockedPage({ state: "blocked", reason: "conflict", message: "" }), "blocked", {
        reviewId: saved.reviewId,
      });
    }

    if (!view) return refuse();
    if (view.state === "confirmed")
      return finish(
        page(200, "Sent for the assigned manager's approval", receiptHtml(view)),
        "confirmed",
        view,
      );
    if (terminalState(view.state)) return finish(historyPage(view.state), view.state, view);
    if (!enabled || view.state !== "pending") return refuse();
    const csrf = proof(view.digest, view.reviewerId);
    return finish(
      page(
        200,
        "Review and submit for approval",
        `${summaryHtml(view)}
<form method="post"><button type="submit" name="action" value="submit">Submit for approval</button><input type="hidden" name="csrf" value="${csrf}"></form>`,
      ),
      "pending",
      view,
    );
  } catch (error) {
    if (error instanceof GuidedApprovalRequestRefusal) return refuse();
    return finish(
      denied(),
      "internal_error",
      verifiedPostReviewId ? { reviewId: verifiedPostReviewId } : undefined,
    );
  }
}
