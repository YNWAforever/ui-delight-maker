import { guidedQuotationIssue } from "@/server/commands/guided-quotation-issue.server";
import { escape as esc, reviewPage } from "./browser-review-html.server";
import { commercialReview, quotationDownload } from "./guided-quotation-pdf-page.server";
import { guidedQuotationPdfRequest } from "./guided-quotation-pdf-request.server";
import { receiptRedirect } from "./sales-review-request.server";

const unavailable = () =>
  reviewPage(
    403,
    "Issuance unavailable",
    "<p>Sign in as the quotation owner and ask Sasha to recheck the current review, access and validity.</p>",
    "Quotation",
  );
const localTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Singapore",
  dateStyle: "medium",
  timeStyle: "medium",
});

export async function guidedIssuePage(request: Request) {
  try {
    const { id, owner, form, proof, verify } = await guidedQuotationPdfRequest(request, "issue");
    const data = await guidedQuotationIssue(owner, id);
    if (data.status === "reconcile") {
      return reviewPage(
        200,
        "Issued version needs review",
        `<p>${esc(data.number)} · Version ${data.version}</p><p>An issued version already exists. Ask the authorized issuer to reconcile its receipt and file. Sending is unconfirmed.</p>`,
        "Quotation",
      );
    }
    const approval = data.seeded ? "Seeded test approval" : "Manager approval";
    if (data.status === "issued") {
      if (form) return receiptRedirect(request);
      return reviewPage(
        200,
        "Quotation issued",
        `<p><strong>${esc(data.number)} · Version ${data.version}</strong> · ${esc(data.document.company)}</p>
        <p>${data.current ? "Issued · Sending unconfirmed" : "Historical version · Check the current status with Sasha"}</p>
        <dl><dt>Issued</dt><dd>${esc(localTime.format(new Date(data.at)))} Singapore time</dd>
        <dt>${approval}</dt><dd>${esc(data.decision)}</dd>
        <dt>Internal PDF receipt</dt><dd>${esc(data.internal)}</dd>
        <dt>Issuance receipt</dt><dd>${esc(data.receipt)}</dd></dl>
        <a href="${esc(data.url)}">Download ${data.current ? "issued" : "historical"} PDF</a>`,
        "Issued · Test only",
      );
    }
    if (form) {
      if (form.get("action") !== "issue" || !/^\d{13}$/.test(form.get("expires") ?? ""))
        return unavailable();
      const expires = Number(form.get("expires"));
      verify(proof(data.digest + "." + expires));
      if (expires <= Date.now()) return unavailable();
      const result = await guidedQuotationIssue(owner, id, { digest: data.digest, expires });
      if (result.status === "ready") return unavailable();
      return receiptRedirect(request);
    }
    const expires = Date.now() + 3600000;
    return reviewPage(
      200,
      "Review and issue quotation",
      `<p><strong>${approval}.</strong> Confirming creates one issued test PDF. Sending is a separate manual step.</p>
      ${commercialReview(data.document, data.decision)}
      <dl><dt>Internal PDF receipt</dt><dd>${esc(data.internal)}</dd></dl>
      <a href="/api/guided-quotation-pdf?id=${esc(id)}">Download internal PDF</a>
      ${data.predecessor ? `<p>This version replaces ${esc(data.predecessor)} when issued.</p>` : ""}
      <p>Confirm by ${esc(localTime.format(expires))} Singapore time.</p>
      <form method="post">
        <button name="action" value="issue">Issue this UAT quotation</button>
        <input type="hidden" name="csrf" value="${proof(data.digest + "." + expires)}">
        <input type="hidden" name="expires" value="${expires}">
      </form>`,
      "Sales · Test only",
    );
  } catch {
    return unavailable();
  }
}

export async function guidedIssuedDownload(request: Request) {
  try {
    const { id, owner } = await guidedQuotationPdfRequest(request, "issued-pdf");
    const issued = await guidedQuotationIssue(owner, id, undefined, true);
    if (issued.status !== "issued" || !issued.pdf || !/^Q[0-9]{9}$/.test(issued.number))
      return unavailable();
    return quotationDownload(issued.pdf, `${issued.number}-UAT-issued-v${issued.version}.pdf`);
  } catch {
    return unavailable();
  }
}
