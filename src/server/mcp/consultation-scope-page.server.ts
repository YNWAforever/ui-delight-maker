import {
  consultationScopesEnabled,
  reviewConsultationScope,
} from "@/server/commands/consultation-scope.server";
import { confirmBy, escape, reviewPage, signIn } from "./browser-review-html.server";
import { closedReviewPage } from "./closed-review-page.server";
import { receiptRedirect, signedReview } from "./sales-review-request.server";

export async function consultationScopePage(request: Request) {
  let viewer: Awaited<ReturnType<typeof signedReview>> | undefined;
  try {
    if (!consultationScopesEnabled()) throw new Error("Disabled");
    viewer = await signedReview(request, "consultation-scope");
    const { owner, id, csrf, action } = viewer;
    const result = await reviewConsultationScope(owner, id, action);
    if (result.kind === "cancelled")
      return reviewPage(200, "Review cancelled", "<p>No campaign scope was saved.</p>");
    if (result.kind === "saved" && request.method === "POST") return receiptRedirect(request);
    const { scope, blockers } = result;
    const fields = [
      ["Company", result.company],
      ["Scope", scope.title],
      ["Objective", scope.objective],
      ["Audience", scope.audience],
      ["Timeline", scope.timeline],
      ["KPI", scope.kpi],
      ["Budget", scope.budget === null ? "" : `${scope.currency} ${scope.budget}`],
      ["Depends on", scope.dependencies],
      ["Exclusions", scope.exclusions],
    ];
    if (result.kind === "preview") fields.unshift(["Callback", result.code]);
    const summary = `<dl>${fields.map(([name, value]) => `<dt>${escape(name)}</dt><dd>${escape(value || "Open")}</dd>`).join("")}</dl>
      <h2>Deliverables</h2><ul>${scope.deliverables.map((item) => `<li>${item.quantity} × ${escape(item.service)}. ${escape(item.description)}</li>`).join("")}</ul>
      ${blockers.length ? `<h2>Open before pricing</h2><ul>${blockers.map((item) => `<li>${escape(item)}</li>`).join("")}</ul>` : ""}`;
    if (result.kind === "saved")
      return reviewPage(
        200,
        "Campaign scope saved",
        `<p>Receipt <code>${escape(result.receipt)}</code></p>${summary}`,
      );
    return reviewPage(
      200,
      "Review WhatsApp campaign scope",
      `${summary}
      <p>Saving records one sales scope. It does not create a quote, schedule a campaign or send messages.</p>
      ${confirmBy(result.expires)}
      <form method="post"><button name="action" value="save">Save campaign scope</button><button name="action" value="cancel">Cancel</button><input type="hidden" name="csrf" value="${csrf}"></form>`,
    );
  } catch {
    return closedReviewPage(
      viewer,
      "scope",
      reviewPage(
        403,
        "Scope review unavailable",
        "<p>Check your UAT sign-in and ask Sasha for a fresh review.</p>" + signIn,
      ),
    );
  }
}
