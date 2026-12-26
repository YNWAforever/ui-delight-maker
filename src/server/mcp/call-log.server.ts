import { z } from "zod";
import { reviewCallLog } from "@/server/commands/call-log.server";
import { confirmBy, escape, reviewPage as page, signIn } from "./browser-review-html.server";
import { receiptRedirect, signedReview } from "./sales-review-request.server";

export const legacyCallLogInput = z
  .strictObject({
    engagement_id: z.string().uuid().optional(),
    lead_id: z.string().uuid().optional(),
    occurred_at: z.iso.datetime({ offset: true }),
    outcome: z.string().trim().min(3).max(200),
    note: z.string().trim().min(3).max(500),
    next_date: z.iso.date(),
  })
  .refine(
    (value) => Boolean(value.engagement_id) !== Boolean(value.lead_id),
    "Choose one engagement or one lead",
  );
const denied = () =>
  page(
    403,
    "Call review unavailable",
    "<p>Use your signed-in UAT sales browser. Ask for a fresh call review if this link has expired.</p>" +
      signIn,
  );

export async function callLogPage(request: Request) {
  try {
    const viewer = await signedReview(request, "call-log");
    const result = await reviewCallLog(viewer.owner, viewer.id, viewer.action);
    if (result.kind === "saved") {
      if (request.method === "POST") return receiptRedirect(request);
      const saved = result.receipt;
      return page(
        200,
        "Call saved",
        `<p>The call and next task are saved. No message was sent.</p><dl><dt>Receipt</dt><dd>${escape(saved.receiptId)}</dd><dt>Task</dt><dd>${escape(saved.taskId)}</dd><dt>Next follow-up</dt><dd>${escape(saved.nextDate)}</dd></dl>`,
      );
    }
    if (result.kind === "cancelled") {
      return page(200, "Review cancelled", "<p>No call was saved.</p>");
    }
    const fields = result.fields;
    const rows = [
      [fields.engagementId ? "Engagement" : "Lead", result.name],
      ["Occurred", fields.occurredAt ?? ""],
      ["Outcome", fields.outcome],
      ["Note", fields.note],
      ["Next follow-up", fields.nextDate],
      ["Owner", "You"],
    ];
    return page(
      200,
      "Review call",
      `<p>Confirm this call and the next task. This does not send a message.</p>
  <dl>${rows.map(([label, value]) => `<dt>${escape(label)}</dt><dd>${escape(value)}</dd>`).join("")}</dl>
  ${confirmBy(result.expires, "For changes, ask for a new review.")}
  <form method="post"><button type="submit" name="action" value="save">Confirm call</button><button type="submit" name="action" value="cancel">Cancel</button><input type="hidden" name="csrf" value="${viewer.csrf}"></form>`,
    );
  } catch {
    return denied();
  }
}
