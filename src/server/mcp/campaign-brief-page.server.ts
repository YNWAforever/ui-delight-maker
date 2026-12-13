import { reviewCampaignBrief } from "@/server/commands/campaign-brief.server";
import { escape, reviewPage as page } from "./browser-review-html.server";
import { signedReview, receiptRedirect } from "./sales-review-request.server";

const denied = () =>
  page(
    403,
    "Brief unavailable",
    "<p>Use the browser signed in to your UAT sales account. Check your saved briefs with Sasha before requesting a fresh review.</p>",
  );
export async function campaignBriefPage(request: Request) {
  try {
    if (process.env.CLIENTOPS_CAMPAIGN_BRIEFS !== "true") return denied();
    const { owner, id, action, csrf } = await signedReview(request, "campaign-brief");
    const { fields: f, receipt, expires, cancelled } = await reviewCampaignBrief(owner, id, action);
    if (receipt && /^[a-f0-9-]{36}$/.test(receipt)) {
      if (request.method === "POST") return receiptRedirect(request);
      return page(
        200,
        "Campaign brief saved",
        `<p>Your private brief is linked to the lead draft. No email or WhatsApp message was sent or scheduled.</p><dl><dt>Audit receipt</dt><dd>${escape(receipt)}</dd></dl><p>Ask Sasha to show your saved campaign brief. This link will reopen the same receipt.</p>`,
      );
    }
    if (action === "cancel" && cancelled)
      return page(200, "Review cancelled", "<p>No campaign brief was saved.</p>");
    if (action || !f || !expires) return denied();
    const deadline = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Singapore",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).format(expires);
    const details = (rows: string[][]) =>
      "<dl>" +
      rows.map(([k, v]) => "<dt>" + escape(k) + "</dt><dd>" + escape(v) + "</dd>").join("") +
      "</dl>";
    const section = (label: string, copy: string) =>
      "<h2>" + label + "</h2><div class='message'>" + escape(copy) + "</div>";
    return page(
      200,
      "Review campaign brief",
      `<p><strong>${escape(f.company)}</strong> · Private draft</p>
  <p>Saving keeps the lead as a draft. No message will be sent or scheduled and no quote will be created.</p>
  <h2>${escape(f.title)}</h2>
  ${details([
    ["Enquiry", f.enquiry],
    ["Next step", f.next_step],
    ["Objective", f.objective],
    ["Audience", f.audience],
    ["Deliverables", f.deliverables],
    ["Timeline", f.timeline],
    ["KPIs", f.kpis],
    ["Budget", f.budget],
  ])}
  ${section("Email invitation", f.email_subject + "\n\n" + f.email_body)}
  ${section("WhatsApp invitation", f.whatsapp_message)}
  <h2>Webinar follow-up</h2>
  ${details([
    ["Reminders", f.reminders],
    ["Registration", f.registration_plan],
    ["Attendance", f.attendance_plan],
    ["To confirm", f.open_questions],
  ])}
  <p>Confirm by <strong>${escape(deadline)} Singapore time</strong>. For changes, ask Sasha for a new preview.</p>
  <form method="post"><button type="submit" name="action" value="save">Save campaign brief</button><button type="submit" name="action" value="cancel">Cancel</button><input type="hidden" name="csrf" value="${csrf}"></form>`,
    );
  } catch {
    return denied();
  }
}
