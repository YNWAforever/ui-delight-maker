import {
  consultationQuotesEnabled,
  reviewConsultationPricing,
} from "@/server/commands/consultation-quote.server";
import { confirmBy, escape, reviewPage, signIn } from "./browser-review-html.server";
import { closedReviewPage } from "./closed-review-page.server";
import { receiptRedirect, signedReview } from "./sales-review-request.server";

const revisions = [
  ["Audience", "audience"],
  ["Timeline", "timeline"],
  ["KPI", "kpi"],
  ["Budget", "budget"],
] as const;

export async function consultationQuotePage(request: Request) {
  let viewer: Awaited<ReturnType<typeof signedReview>> | undefined;
  try {
    if (!consultationQuotesEnabled()) throw Error("Disabled");
    viewer = await signedReview(request, "consultation-quote");
    const { owner, id, csrf, action } = viewer;
    const result = await reviewConsultationPricing(owner, id, action);
    if (result.status === "cancelled")
      return reviewPage(200, "Review cancelled", "<p>No changes were saved.</p>");
    if (result.status === "saved") {
      if (request.method === "POST") return receiptRedirect(request);
      return reviewPage(
        200,
        result.kind === "revision" ? "Scope revision saved" : "Quotation draft saved",
        `<p>${escape(result.company)}</p><p>Receipt <code>${escape(result.receipt)}</code></p>${
          result.kind === "revision"
            ? `<p>Version ${result.version}</p>`
            : `<p>${escape(result.currency)} ${result.total} · ${escape(result.quote_status)}</p><p>${escape(result.next_step)}</p>`
        }`,
      );
    }
    const title =
      result.kind === "revision" ? "Review scope revision" : "Review unissued quotation";
    const button = result.kind === "revision" ? "Save scope revision" : "Save quotation draft";
    const summary =
      result.kind === "revision"
        ? `<dl>${revisions
            .map(([label, field]) => {
              const [before, after] = [result.original, result.scope].map((scope) => {
                const value = scope[field];
                if (!value) return "Open";
                return field === "budget" ? `${scope.currency} ${value}` : String(value);
              });
              const change = before === after ? after : `${before} → ${after}`;
              return `<dt>${label}</dt><dd>${escape(change)}</dd>`;
            })
            .join("")}</dl>
       <p>Billable items: ${escape(
         result.scope.deliverables
           .filter((item) => item.kind === "priced")
           .map((item) => item.service)
           .join(", "),
       )}</p>`
        : `<dl><dt>Template</dt><dd>${escape(result.template)}</dd><dt>Terms</dt><dd>${escape(result.draft.paymentTerms)}</dd><dt>Valid until</dt><dd>${escape(result.draft.validUntil)}</dd>
       <dt>Total</dt><dd>${escape(result.currency)} ${result.offer.total.toFixed(2)}</dd></dl>
       <ul>${result.offer.lines.map((line) => `<li>${line.quantity} × ${escape(line.service)} · ${escape(result.currency)} ${line.net.toFixed(2)} each · ${line.exception ? escape("Custom rate: " + line.reason) : "Catalogue rate"}<p>${escape(line.description)}</p></li>`).join("")}</ul>
       <p>Saving creates an unissued draft. Manager approval is a separate step.</p>`;
    return reviewPage(
      200,
      title,
      `<p>${escape(result.company)}</p>${summary}
      ${confirmBy(result.expires)}
      <form method="post"><button name="action" value="save">${button}</button><button name="action" value="cancel">Cancel</button><input type="hidden" name="csrf" value="${csrf}"></form>`,
    );
  } catch {
    return closedReviewPage(
      viewer,
      "pricing",
      reviewPage(
        403,
        "Pricing review unavailable",
        "<p>Check your UAT sign-in and ask Sasha for a fresh review.</p>" + signIn,
      ),
    );
  }
}
