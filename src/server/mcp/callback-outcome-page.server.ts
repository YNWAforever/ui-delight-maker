import { outcomesEnabled, reviewOutcome } from "@/server/commands/callback-outcomes.server";
import { confirmBy, escape, reviewPage, signIn } from "./browser-review-html.server";
import { closedReviewPage } from "./closed-review-page.server";
import { receiptRedirect, signedReview } from "./sales-review-request.server";

export async function outcomePage(request: Request) {
  let viewer: Awaited<ReturnType<typeof signedReview>> | undefined;
  try {
    if (!outcomesEnabled()) throw new Error("Disabled");
    viewer = await signedReview(request, "callback-outcome");
    const { owner, id, action, csrf } = viewer;
    const result = await reviewOutcome(owner, id, action);
    if (result.kind === "saved") {
      if (request.method === "POST") return receiptRedirect(request);
      return reviewPage(
        200,
        "Callback outcome saved",
        `<p>Receipt <code>${escape(result.receipt)}</code></p><p>Ask Sasha to verify this receipt. No lead or message was created.</p>`,
      );
    }
    if (result.kind === "cancelled")
      return reviewPage(200, "Review cancelled", "<p>No outcome was saved.</p>");
    const details = result.details;
    const hold =
      details.outcome === "stop_contact"
        ? details.channel
          ? result.channelVerified
            ? `Hold ${details.channel} across campaigns`
            : `No verified ${details.channel} endpoint. Hold this consultation for manual review.`
          : "Hold all verified channels across campaigns"
        : details.outcome === "wrong_contact"
          ? "Hold this consultation for identity review"
          : null;
    const fields = [
      ["Callback", `${result.code} · ${result.campaign} · ${result.session}`],
      ["Outcome", details.outcome.replaceAll("_", " ")],
      ["Summary", details.summary],
      ["Stated need", details.need],
      ["Indicative budget", details.budget ? `${details.currency} ${details.budget}` : undefined],
      ["Next step", details.next_step],
      ["Current task", `${result.currentStatus} · ${result.currentDue ?? "no due date"}`],
      ["After saving", `${result.status} · ${result.due ?? "no due date"} · ${result.timezone}`],
      ["Contact restriction", hold],
    ].filter(([, value]) => value);
    return reviewPage(
      200,
      "Review callback outcome",
      `<dl>${fields.map(([name, value]) => `<dt>${escape(name!)}</dt><dd>${escape(value!)}</dd>`).join("")}</dl>
       <p>This saves the outcome on the existing task. No lead or message will be created.</p>
       ${confirmBy(result.expires)}
      <form method="post"><button name="action" value="save">Save outcome</button><button name="action" value="cancel">Cancel</button><input type="hidden" name="csrf" value="${csrf}"></form>`,
    );
  } catch {
    return closedReviewPage(
      viewer,
      "outcome",
      reviewPage(
        403,
        "Outcome unavailable",
        "<p>Check your UAT sign-in and ask Sasha for a fresh review.</p>" + signIn,
      ),
    );
  }
}
