import { escape as esc, reviewPage } from "./browser-review-html.server";
import { receiptRedirect } from "./sales-review-request.server";
import { guidedQuotationPdfRequest } from "./guided-quotation-pdf-request.server";
import { guidedQuotationPdf } from "@/server/commands/guided-quotation-pdf.server";
import type { OfficialDocument } from "@/server/commands/quotation-pdf.server";
const page = (status: number, title: string, body: string) =>
  reviewPage(status, title, body, "Guided · Unissued");
const denied = () =>
  page(
    403,
    "Quotation unavailable",
    "<p>Check the signed-in Sales account, the independent manager decision and the approved terms. Ask Sasha for the current quotation status before retrying.</p>",
  );
const money = (value: number) =>
  value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function commercialReview(d: OfficialDocument, decision: string) {
  const terms = [
    ...(d.included ? [["Included services", d.included]] : []),
    ...(d.terms ? [["Terms and conditions", d.terms]] : []),
    ["Usage rights", d.rights],
    ["Exclusions", d.exclusions],
    ["Payment", d.payment],
    ["Validity", d.validity ?? d.validDays + " days from authorized issue"],
    ["Approval receipt", decision],
  ];
  return `<h2>${esc(d.company)}</h2><p>${esc(d.title)} · ${esc(d.unit)} · ${esc(d.number)}</p>
 ${d.lines.map((line) => `<div class="message"><strong>${esc(line.service)}</strong><p>${esc(line.description)}</p>${line.qty} × ${money(line.rate)} = ${money(line.total)}</div>`).join("")}
 <h2>Total · ${esc(d.currency)} ${money(d.total)}</h2>
 <dl>${terms.map(([key, value]) => "<dt>" + esc(key) + "</dt><dd>" + esc(value) + "</dd>").join("")}</dl>`;
}

export async function guidedConversionPage(request: Request) {
  try {
    const { id, owner, form, proof, verify } = await guidedQuotationPdfRequest(
      request,
      "conversion",
    );
    const data = await guidedQuotationPdf(owner, id);
    if (data.status === "converted" && data.receipt) {
      if (form) return receiptRedirect(request);
      return page(
        200,
        data.issued ? "Original internal PDF" : "Official quotation PDF ready",
        `<p><strong>${esc(data.number)}</strong> · ${esc(data.document.company)}</p>
 <p>${data.issued ? "This file is the internal copy made before issuance. Ask Sasha for the issued version." : "<strong>UAT · Unissued.</strong> This PDF records the approved guided quotation. It has not been issued or sent."}</p>
 <dl><dt>Approval receipt</dt><dd>${esc(data.decision)}</dd><dt>PDF receipt</dt><dd>${esc(data.receipt)}</dd></dl>
 <a href="${esc(data.url)}">Download quotation PDF</a>`,
      );
    }
    if (data.status !== "ready") return denied();
    if (form) {
      if (form.get("action") !== "convert" || !/^\d{13}$/.test(form.get("expires") ?? ""))
        return denied();
      const expires = Number(form.get("expires"));
      verify(proof(data.digest + "." + expires));
      const saved = await guidedQuotationPdf(owner, id, { digest: data.digest, expires });
      if (saved.status !== "converted" || !saved.receipt) return denied();
      return receiptRedirect(request);
    }
    const d = data.document,
      expires = Date.now() + 3600000,
      deadline = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Singapore",
        dateStyle: "medium",
        timeStyle: "medium",
      }).format(expires);
    return page(
      200,
      "Review official quotation PDF",
      `<p><strong>UAT · Internal review.</strong> Confirming creates one stored official PDF for this existing approved quotation. It does not create another lead or quotation, issue or send anything.</p>
 ${commercialReview(d, data.decision)}
 <p>Confirm by ${esc(deadline)} Singapore time. Reviewer notes, pricing reasons and internal comments are omitted.</p>
 <form method="post"><button name="action" value="convert">Create official quotation PDF</button>
 <input type="hidden" name="csrf" value="${proof(data.digest + "." + expires)}"><input type="hidden" name="expires" value="${expires}"></form>`,
    );
  } catch {
    return denied();
  }
}

export async function guidedQuotationDownload(request: Request) {
  try {
    if (request.method !== "GET") return denied();
    const { id, owner } = await guidedQuotationPdfRequest(request, "pdf");
    const data = await guidedQuotationPdf(owner, id, undefined, true);
    if (!data.pdf || !/^Q[0-9]{9}$/.test(data.number)) return denied();
    return quotationDownload(data.pdf, data.number + "-UAT-unissued.pdf");
  } catch {
    return denied();
  }
}

export function quotationDownload(bytes: Buffer, filename: string) {
  return new Response(new Uint8Array(bytes), {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": 'attachment; filename="' + filename + '"',
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}
