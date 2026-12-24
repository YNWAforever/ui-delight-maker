import { officialEnabled, privateSubmissionWindow } from "@/server/commands/quotation-draft.server";
import { confirmBy, escape as esc, reviewPage, signIn } from "./browser-review-html.server";
import { closedReviewPage } from "./closed-review-page.server";
import { receiptRedirect } from "./sales-review-request.server";
import { managerQuotation, reviewQuotation } from "@/server/commands/quotation-draft.server";
import { quotationRequest } from "./quotation-request.server";
type Offer = Awaited<ReturnType<typeof managerQuotation>>["offer"];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const page = (code: number, title: string, body: string) =>
  reviewPage(code, title, body, "Internal quotation");
const denied = (manager = false) =>
  page(
    403,
    "Quotation unavailable",
    manager
      ? "<p>Sign in separately as the assigned UAT manager, then reopen this review. Sales cannot approve this quotation.</p>" +
          signIn
      : "<p>Use your signed-in UAT Sales browser. Check saved quotations with Sasha before asking for a fresh review.</p>" +
          signIn,
  );
const money = (n: number) =>
  n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const details = (rows: string[][]) =>
  "<dl>" +
  rows.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd>").join("") +
  "</dl>";
function show(o: Offer) {
  const currency = esc(o.currency);
  return `<h2>${esc(o.company)}</h2><p>${esc(o.title)} · ${esc(o.business_unit)}</p>
 <p><strong>Internal UAT draft.</strong> Approval does not issue or send a quotation.</p>
 ${details([
   ["Scope", o.deliverables],
   ["Timeline", o.timeline],
   ["Budget", o.budget],
   ["To confirm", o.open_questions ?? "To confirm"],
 ])}
 <h2>Proposed fees · ${currency}</h2>
 ${o.lines
   .map(
     (l) => `<section class="message"><strong>${esc(l.service)}</strong><p>${esc(l.description)}</p>
 <div>${l.quantity} × ${money(l.gross)} · ${l.discount}% discount</div>
 <div>Net unit ${money(l.net)} · Line total <strong>${money(l.total)}</strong></div>
 <p>${l.standard === null ? "Unlisted price" : "Standard rate " + money(l.standard)}${l.exception ? " · Manager review required" : ""}</p>
 ${l.reason ? "<p>Internal reason — " + esc(l.reason) + "</p>" : ""}</section>`,
   )
   .join("")}
 <h2>Total · ${currency} ${money(o.total)}</h2>
 ${details([
   ["Usage", o.rights],
   ["Exclusions", o.exclusions],
   ["Payment", o.payment_terms],
   ["Validity", o.valid_days + " days from issue"],
   ["Reviewer", o.reviewer ?? "Unassigned"],
 ])}`;
}
const state = (s: string) =>
  ({
    draft: "Draft only",
    pending_manager: "Awaiting manager approval",
    approved: "Approved internally",
    rejected: "Rejected",
  })[s] ?? "Unconfirmed";
function projectRedirect(
  request: Request,
  origin: string,
  briefId: string | undefined,
  receipt: string | null | undefined,
) {
  if (!briefId || !uuid.test(briefId)) return receiptRedirect(request);
  const location = new URL("/sales-projects/" + briefId, origin);
  if (receipt && uuid.test(receipt)) location.searchParams.set("receipt", receipt);
  return receiptRedirect(request, location.href);
}
export async function quotationPage(request: Request) {
  let viewer: { owner: string; id: string } | undefined;
  try {
    const { actor, id, form, verify, proof, c } = await quotationRequest(request, false);
    viewer = { owner: actor, id };
    const csrf = proof("sales");
    const assignedProof = (digest: string, reviewerId: string, expires: number) =>
      proof(JSON.stringify(["private-quotation-submission", digest, reviewerId, expires]));
    let action: "save" | "submit" | "cancel" | undefined;
    if (form) {
      const choice = form.get("action");
      if (choice === "submit-assigned") {
        const expires = Number(form.get("expires"));
        if (!Number.isSafeInteger(expires) || expires <= 0) return denied();
        const { assignedSubmission } = await reviewQuotation(actor, id);
        if (!assignedSubmission) return denied();
        verify(assignedProof(assignedSubmission.digest, assignedSubmission.reviewerId, expires));
        const saved = await reviewQuotation(actor, id, "submit-assigned", {
          ...assignedSubmission,
          expires,
        });
        return saved.submissionReceipt
          ? projectRedirect(request, c.origin, saved.briefId, saved.submissionReceipt)
          : denied();
      }
      if (form.has("expires")) return denied();
      if (choice !== "save" && choice !== "submit" && choice !== "cancel") return denied();
      verify(csrf);
      action = choice;
    }
    const r = await reviewQuotation(actor, id, action);
    if (r.cancelled) return page(200, "Review cancelled", "<p>No quotation draft was saved.</p>");
    if (!r.offer || !r.status) return denied();
    const f = `<input type="hidden" name="csrf" value="${csrf}">`;
    if (r.receipt && r.quotationId) {
      if (form)
        return projectRedirect(request, c.origin, r.briefId, r.submissionReceipt ?? r.receipt);
      const link = c.origin + "/api/quotation-approval?id=" + r.quotationId;
      const pending = r.status === "pending_manager";
      const assigned = r.status === "draft" ? r.assignedSubmission : undefined;
      const projectLink = r.briefId
        ? `<p><a href="${esc("/sales-projects/" + r.briefId)}">Back to sales project</a></p>`
        : "";
      if (assigned) {
        const expires = Date.now() + privateSubmissionWindow;
        const token = assignedProof(assigned.digest, assigned.reviewerId, expires);
        return page(
          200,
          "Review and submit for approval",
          `${show(r.offer)}
    ${details([["Draft receipt", r.receipt]])}
    ${confirmBy(expires, "The assigned manager reviews this saved version separately.")}
    <form method="post"><button name="action" value="submit-assigned">Submit for approval</button>
    <input type="hidden" name="expires" value="${expires}"><input type="hidden" name="csrf" value="${token}"></form>
    ${projectLink}`,
        );
      }
      const requestAgain =
        r.status === "draft" && r.offer.reviewer && r.expires && r.expires > Date.now();
      return page(
        200,
        pending && r.submissionReceipt
          ? "Sent for the assigned manager’s approval"
          : "Quotation draft saved",
        `<p><strong>${state(r.status)}</strong></p>
    ${details([["Draft receipt", r.receipt], ...(r.submissionReceipt ? [["Submission receipt", r.submissionReceipt]] : []), ...(r.decisionReceipt ? [["Decision receipt", r.decisionReceipt]] : []), ...(r.notes ? [["Manager notes", r.notes]] : [])])}
    ${pending ? `<p>Share this link with the assigned manager for a separate sign-in. No message has been sent.</p><a href="${esc(link)}">Manager review</a>` : ""}
    ${r.status === "approved" && officialEnabled() ? `<p><a href="${esc(c.origin + "/api/quotation-conversion?id=" + r.quotationId)}">Review official quotation and PDF</a></p>` : ""}
    ${projectLink}
    ${show(r.offer)}
    ${requestAgain ? `<form method="post"><button name="action" value="submit">Request manager approval</button>${f}</form>` : ""}`,
      );
    }
    if (form || !r.expires) return denied();
    return page(
      200,
      "Review quotation draft",
      `${show(r.offer)}
    ${confirmBy(r.expires, "The campaign and lead stay private. No client contact or job creation.")}
    <form method="post">${r.offer.reviewer ? '<button name="action" value="submit">Save and request approval</button>' : ""}
    <button name="action" value="save">Save draft only</button><button name="action" value="cancel">Cancel</button>${f}</form>`,
    );
  } catch {
    return closedReviewPage(viewer, "campaign_brief", denied(), "Internal quotation");
  }
}
export async function managerPage(request: Request) {
  try {
    const { id, actor, form, proof, verify, pilot } = await quotationRequest(request, true);
    const view = await managerQuotation(actor, id, undefined, pilot);
    const csrf = proof(view.digest);
    if (form) {
      verify(csrf);
      const action = form.get("action");
      if (action !== "approve" && action !== "reject") return denied(true);
      const notes = (form.get("notes") ?? "").trim();
      if (action === "reject" && !notes)
        return page(
          400,
          "Reason required",
          "<p>Return to the quotation and give the salesperson a reason for rejection.</p>",
        );
      const done = await managerQuotation(actor, id, { action, digest: view.digest, notes }, pilot);
      if (!done.decisionReceipt) return denied(true);
      const location = new URL("/quotation-reviews", new URL(request.url).origin);
      location.searchParams.set("receipt", done.decisionReceipt);
      return receiptRedirect(request, location.href);
    }
    if (view.decisionReceipt)
      return page(
        200,
        state(view.status ?? ""),
        details([
          ["Decision receipt", view.decisionReceipt],
          ["Notes", view.notes || "None"],
        ]) +
          '<p>No client quotation was issued or sent.</p><p><a href="/quotation-reviews">Assigned quotation reviews</a></p>',
      );
    if (view.status !== "pending_manager") return denied(true);
    return page(
      200,
      "Manager review",
      `${show(view.offer)}
   <p>Check the custom prices, discounts and scope. This decision applies only to this internal version.</p>
   <form method="post"><label>Manager notes (required for rejection)<textarea name="notes" maxlength="800" rows="3"></textarea></label>
   <button name="action" value="approve">Approve draft</button><button name="action" value="reject">Reject draft</button><input type="hidden" name="csrf" value="${csrf}"></form>`,
    );
  } catch {
    return denied(true);
  }
}
