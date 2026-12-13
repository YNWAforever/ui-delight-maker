import { reviewLeadDraft } from "@/server/commands/lead-draft.server";
import { escape, reviewPage as page } from "./browser-review-html.server";
import { signedReview, receiptRedirect } from "./sales-review-request.server";
const denied = () =>
  page(
    403,
    "Draft unavailable",
    "<p>Use your signed-in UAT sales browser. Check your saved drafts before requesting a fresh review from Sasha.</p>",
  );
export async function leadPage(request: Request) {
  try {
    const { owner, id, csrf, action } = await signedReview(request, "lead-draft");
    const { fields: f, receipt, expires, cancelled } = await reviewLeadDraft(owner, id, action);
    if (receipt && /^[a-f0-9-]{36}$/.test(receipt)) {
      if (request.method === "POST") return receiptRedirect(request);
      return page(
        200,
        "Lead draft saved",
        `<p>This is a private draft. No active lead was created and nobody was contacted.</p><dl><dt>Audit receipt</dt><dd>${escape(receipt)}</dd></dl><p>Ask Sasha to list your saved lead drafts. This link will show the same receipt.</p>`,
      );
    }
    if (action === "cancel" && cancelled)
      return page(200, "Review cancelled", "<p>No draft was saved.</p>");
    if (action || !f || !expires) return denied();
    const rows = [
      ["Company", f.company],
      ["Source", f.source],
      ["Enquiry", f.enquiry],
      ["Next step", f.next_step],
      ["Contact", f.contact_name],
      ["Email", f.contact_email],
      ["Phone", f.contact_phone],
      ["Owner", "You"],
    ];
    return page(
      200,
      "Review lead draft",
      `<p>Save a private draft for later. This won’t create an active lead or send a message.</p>
  <dl>${rows.map(([k, v]) => (k && v ? "<dt>" + escape(k) + "</dt><dd>" + escape(v) + "</dd>" : "")).join("")}</dl>
  <p>Confirm by ${escape(new Date(expires).toLocaleTimeString("en-GB", { timeZone: "Asia/Singapore" }))} Singapore time. For changes, ask Sasha for a new preview.</p>
  <form method="post"><button type="submit" name="action" value="save">Save lead draft</button><button type="submit" name="action" value="cancel">Cancel</button><input type="hidden" name="csrf" value="${csrf}"></form>`,
    );
  } catch {
    return denied();
  }
}
