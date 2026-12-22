import {
  conversionEnabled,
  reviewConversion,
} from "@/server/commands/consultation-conversion.server";
import { confirmBy, escape, reviewPage, signIn } from "./browser-review-html.server";
import { closedReviewPage } from "./closed-review-page.server";
import { receiptRedirect, signedReview } from "./sales-review-request.server";

export async function conversionPage(request: Request) {
  let viewer: Awaited<ReturnType<typeof signedReview>> | undefined;
  try {
    if (!conversionEnabled()) throw new Error("Disabled");
    viewer = await signedReview(request, "consultation-conversion");
    const { owner, id, csrf, action } = viewer;
    const result = await reviewConversion(owner, id, action);
    if (result.kind === "saved") {
      if (request.method === "POST") return receiptRedirect(request);
      const title = result.decision === "create" ? "Active lead created" : "Existing lead linked";
      return reviewPage(
        200,
        title,
        `<p>${escape(result.company)}</p><p>Receipt <code>${escape(result.receipt)}</code></p>`,
      );
    }
    if (result.kind === "cancelled")
      return reviewPage(200, "Review cancelled", "<p>No lead changes were saved.</p>");
    const button = result.decision === "create" ? "Create active lead" : "Link existing lead";
    return reviewPage(
      200,
      "Review consultation conversion",
      `<dl><dt>Callback</dt><dd>${escape(result.code)}</dd>
       <dt>Company</dt><dd>${escape(result.company)}</dd>
       <dt>Verified contact</dt><dd>${escape(result.person.name)} · ${escape(result.person.email)}</dd>
       ${result.decision === "create" ? `<dt>Enquiry</dt><dd>${escape(result.enquiry)}</dd>` : ""}</dl>
       <p>${result.decision === "create" ? "This creates one active event lead assigned to you." : "This links the consultation to the existing lead without editing its fields."}</p>
       ${confirmBy(result.expires)}
      <form method="post"><button name="action" value="save">${button}</button><button name="action" value="cancel">Cancel</button><input type="hidden" name="csrf" value="${csrf}"></form>`,
    );
  } catch {
    return closedReviewPage(
      viewer,
      "conversion",
      reviewPage(
        403,
        "Conversion unavailable",
        "<p>Check your UAT sign-in and ask Sasha for a fresh review.</p>" + signIn,
      ),
    );
  }
}
