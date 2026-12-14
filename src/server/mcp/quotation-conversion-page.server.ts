import { escape as esc, reviewPage } from "./browser-review-html.server";
import { quotationRequest } from "./quotation-request.server";
import { conversion } from "@/server/commands/official-quotation.server";
import { officialEnabled } from "@/server/commands/quotation-draft.server";
import { receiptRedirect } from "./sales-review-request.server";
const page = (status: number, title: string, body: string) =>
  reviewPage(status, title, body, "UAT · Unissued");
const denied = () =>
  page(
    403,
    "Quotation unavailable",
    "<p>Check the signed-in Sales account, manager decision, terms and possible matching customers. Ask Sasha for the current quotation status before retrying.</p>",
  );
const money = (n: number) =>
  n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export async function conversionPage(request: Request) {
  try {
    if (!officialEnabled()) return denied();
    const { actor, id, form, proof, verify } = await quotationRequest(request, "conversion");
    const data = await conversion(actor, id);
    if (data.status === "converted" && data.receipt && data.number) {
      if (form) return receiptRedirect(request);
      return page(
        200,
        "Official quotation created",
        `<p><strong>${esc(data.number)}</strong> · ${esc(data.document.company)}</p>
    <p>This PDF records the approved quotation at conversion. Check the current quote before any separate issuance.</p>
    <dl><dt>Approval receipt</dt><dd>${esc(data.decision)}</dd><dt>Conversion receipt</dt><dd>${esc(data.receipt)}</dd></dl>
    <a href="${esc(data.url)}">Download quotation PDF</a>`,
      );
    }
    if (data.status !== "ready") return denied();
    if (form) {
      if (form.get("action") !== "convert" || !/^\d{13}$/.test(form.get("expires") ?? ""))
        return denied();
      const expires = Number(form.get("expires"));
      verify(proof(data.digest + "." + expires));
      const saved = await conversion(actor, id, { digest: data.digest, expires });
      if (!saved.receipt || saved.status !== "converted") return denied();
      return receiptRedirect(request);
    }
    const d = data.document,
      expires = Date.now() + 3600000;
    const deadline = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Singapore",
      dateStyle: "medium",
      timeStyle: "medium",
    }).format(expires);
    const terms = [
      ["Usage rights", d.rights],
      ["Exclusions", d.exclusions],
      ["Payment", d.payment],
      ["Validity", d.validity ?? d.validDays + " days from authorized issue"],
      ["Approval receipt", data.decision],
    ];
    return page(
      200,
      "Convert approved quotation",
      `<h2>${esc(d.company)}</h2><p>${esc(d.title)} · ${esc(d.unit)}</p>
  <p>This creates one UAT lead using the company name only and one numbered, unissued quotation. The original private records stay intact.</p>
  ${d.lines.map((l) => `<div class="message"><strong>${esc(l.service)}</strong><p>${esc(l.description)}</p>${l.qty} × ${money(l.rate)} = ${money(l.total)}</div>`).join("")}
  <h2>Total · ${esc(d.currency)} ${money(d.total)}</h2>
  <dl>${terms.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd>").join("")}</dl>
  <p>Confirm by ${esc(deadline)} Singapore time. No message, issuance, acceptance or job sheet will be created.</p>
  <form method="post"><button name="action" value="convert">Create official quotation and PDF</button>
  <input type="hidden" name="csrf" value="${proof(data.digest + "." + expires)}"><input type="hidden" name="expires" value="${expires}"></form>`,
    );
  } catch {
    return denied();
  }
}
export async function quotationDownload(request: Request) {
  try {
    if (!officialEnabled() || request.method !== "GET") return denied();
    const { actor, id } = await quotationRequest(request, "pdf");
    const r = await conversion(actor, id, undefined, true);
    if (!r.pdf || !r.number || !/^Q[0-9]{9}$/.test(r.number)) return denied();
    return new Response(new Uint8Array(r.pdf), {
      headers: {
        "content-type": "application/pdf",
        "content-disposition": 'attachment; filename="' + r.number + '-UAT-unissued.pdf"',
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
        "x-robots-tag": "noindex, nofollow",
      },
    });
  } catch {
    return denied();
  }
}
