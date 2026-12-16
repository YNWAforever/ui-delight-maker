import { escape as esc, reviewPage } from "./browser-review-html.server";
import { receiptRedirect } from "./sales-review-request.server";
import { guidedDecisionRequest } from "./guided-quote-request.server";
import {
  decideGuidedQuote,
  getGuidedQuoteReview,
  type GuidedQuoteReview,
} from "@/server/commands/guided-quote-decision.server";

const page = (code: number, title: string, body: string) =>
  reviewPage(code, title, body, "Guided quotation manager");
const denied = () =>
  page(
    403,
    "Review unavailable",
    "<p>Open this review as the assigned UAT manager. Sales cannot decide this quotation. Check the reviewer assignment and sign in separately.</p><p><a href='/login' target='_blank' rel='noreferrer'>Sign in to UAT</a></p>",
  );
const money = (value: number) =>
  value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const details = (rows: string[][]) =>
  "<dl>" +
  rows.map(([key, value]) => "<dt>" + esc(key) + "</dt><dd>" + esc(value) + "</dd>").join("") +
  "</dl>";
function show(view: GuidedQuoteReview) {
  const scope = view.scope;
  return `<h2>${esc(view.company)}</h2>
 <p>${esc(view.number)} · ${esc(scope.title)} · scope v${view.briefVersion} · ${esc(view.businessUnit)}</p>
 <p><strong>Internal UAT decision.</strong> Approval records internal approval. It does not issue or send a quotation.</p>
 ${details([
   ["Objective", scope.objective],
   ["Audience", scope.audience],
   ["Timeline", scope.timeline],
   ["KPI", scope.kpi],
   ["Budget", scope.budget === null ? "Not confirmed" : view.currency + " " + money(scope.budget)],
   ["Dependencies", scope.dependencies || "None specified"],
   ["Exclusions", scope.exclusions || "None specified"],
 ])}
 <h2>Proposed fees · ${esc(view.currency)}</h2>
 ${view.pricing
   .map(
     (
       line,
     ) => `<section class="message"><strong>${esc(line.service)}</strong><p>${esc(line.description)}</p>
 <div>${line.quantity} × ${money(line.gross)} · ${line.discount > 0 ? `${line.discount}% discount` : line.exception ? "proposed fixed unit price" : "standard price"}</div>
 <div>Net unit ${money(line.net)} · Line total <strong>${money(line.total)}</strong></div>
 <p>${line.standard === null ? "Unlisted price" : "Standard rate " + money(line.standard)}${line.exception ? " · Manager review required" : ""}</p>
 ${line.reason ? "<p>Shared pricing reason: " + esc(line.reason) + "</p>" : ""}</section>`,
   )
   .join("")}
 <h2>Total · ${esc(view.currency)} ${money(view.total)}</h2>
 ${details([
   ["Payment", view.paymentTerms],
   ["Valid until", view.validUntil ?? "See quotation"],
   ["Reviewer", view.reviewer.name],
 ])}`;
}
const state = (status: string) =>
  status === "approved"
    ? "Quotation approved internally"
    : status === "rejected"
      ? "Quotation rejected"
      : "Manager review";

export async function guidedQuotePage(request: Request) {
  try {
    const { c, id, actor, form, proof, verify } = await guidedDecisionRequest(request);
    const view = await getGuidedQuoteReview(id);
    if (!view || view.reviewer.id !== actor || view.requestedBy !== c.owner) return denied();
    const terminal = view.approvalStatus === "approved" || view.approvalStatus === "rejected";
    if (terminal) {
      if (!view.reviewer.activeManager || view.reviewer.blocked || !view.decisionReceiptId)
        return denied();
      if (form) return receiptRedirect(request);
      return page(
        200,
        state(view.approvalStatus),
        `<p><strong>${esc(state(view.approvalStatus))}</strong></p>
 ${details([
   ["Decision receipt", view.decisionReceiptId!],
   ["Reviewer", view.reviewer.name],
   ["Shared manager feedback", view.notes || "None"],
   ["Decided", view.decidedAt ?? ""],
 ])}
 ${show(view)}
 <p>${view.issuedVersionId ? "A version was issued after this decision. Sending is tracked separately." : "No client quotation was issued or sent."} This page preserves the original recorded decision and receipt.</p>`,
      );
    }
    if (view.approvalStatus !== "pending" || !view.pendingReady) return denied();
    const csrf = proof(view.digest, view.rowVersion);
    if (form) {
      verify(csrf);
      const action = form.get("action"),
        notes = (form.get("notes") ?? "").trim();
      if (action !== "approve" && action !== "reject") return denied();
      if (action === "reject" && !notes)
        return page(
          400,
          "Reason required",
          "<p>Give the salesperson a reason for rejection. Reopen the review to submit a decision.</p>",
        );
      await decideGuidedQuote({
        approvalId: id,
        actor,
        decision: action,
        notes,
        expectedVersion: view.rowVersion,
        expectedDigest: view.digest,
      });
      return receiptRedirect(request);
    }
    return page(
      200,
      "Manager review",
      `${show(view)}
 <p>Check the scope, prices, discounts and shared pricing reasons. Your decision applies only to this submitted version.</p>
 <form method="post"><label>Manager notes (shared with the salesperson)<textarea name="notes" maxlength="800" rows="4"></textarea></label>
 <button name="action" value="approve">Approve quotation</button><button name="action" value="reject">Reject with reason</button><input type="hidden" name="csrf" value="${csrf}"></form>`,
    );
  } catch {
    return denied();
  }
}
