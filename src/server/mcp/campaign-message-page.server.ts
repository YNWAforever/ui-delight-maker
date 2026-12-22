import { reviewMessages } from "@/server/commands/message-review.server";
import { confirmBy, escape as esc, reviewPage as page, signIn } from "./browser-review-html.server";
import { closedReviewPage } from "./closed-review-page.server";
import { signedReview, receiptRedirect } from "./sales-review-request.server";

const denied = () =>
  page(
    403,
    "Messages unavailable",
    "<p>Check the current campaign, report and audience in Sasha. A change to the session, permissions or audience requires a fresh preview.</p>" +
      signIn,
  );
export async function messagePage(request: Request) {
  let viewer: Awaited<ReturnType<typeof signedReview>> | undefined;
  try {
    if (
      process.env.CLIENTOPS_CAMPAIGN_MESSAGE_REVIEWS !== "true" ||
      process.env.CLIENTOPS_CAMPAIGN_OPERATIONS !== "true"
    )
      return denied();
    viewer = await signedReview(request, "campaign-message");
    const { owner, id, action, csrf } = viewer;
    const result = await reviewMessages(owner, id, action);
    if (result.receipt && result.version) {
      if (request.method === "POST") return receiptRedirect(request);
      return page(
        200,
        "Campaign messages saved",
        `<p>Draft version ${result.version} · No messages sent or scheduled.</p><dl><dt>Receipt</dt><dd>${esc(result.receipt)}</dd></dl><p>Ask Sasha for your saved campaign messages. Check permission and suppression again before any external delivery.</p>`,
      );
    }
    if (result.cancelled && action === "cancel")
      return page(200, "Review cancelled", "<p>No campaign messages were saved.</p>");
    const { copy: c, summary: a, expires } = result;
    if (action || !c || !a || !expires || !result.campaign) return denied();
    return page(
      200,
      "Review campaign messages",
      `<h2>${esc(result.campaign)}</h2><p>${esc(result.session ?? "Standalone outreach")} · ${esc(c.audience.purpose)}</p>
   <p>Drafts only. No sending, scheduling or contact export.</p>
   <dl><dt>Email eligible</dt><dd>${a.email}</dd><dt>WhatsApp eligible</dt><dd>${a.whatsapp}</dd><dt>Excluded</dt><dd>${a.excluded} of ${a.candidates}</dd><dt>Timing</dt><dd>${esc(c.reminder)} · ${esc(c.timezone)}</dd><dt>Call to action</dt><dd>${esc(c.cta)}</dd></dl>
   ${a.email + a.whatsapp === 0 ? "<p><strong>No eligible recipients.</strong> Copy can be saved for review only.</p>" : ""}
   <h2>Email</h2><div class="message"><strong>${esc(c.subject)}</strong><br><br>${esc(c.emailBody)}</div>
   <h2>WhatsApp</h2><div class="message">${esc(c.whatsappBody)}</div>
   <p>Replace any placeholders and recheck consent and opt-outs before external delivery.</p>
   ${confirmBy(expires)}
   <form method="post"><button name="action" value="save">Save message drafts</button><button name="action" value="cancel">Cancel</button><input type="hidden" name="csrf" value="${csrf}"></form>`,
    );
  } catch {
    return closedReviewPage(viewer, "campaign", denied());
  }
}
