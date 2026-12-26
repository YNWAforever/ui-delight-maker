import { reviewSalesCall } from "@/server/commands/sales-call.server";
import { SALES_CALL_OUTCOME_LABELS } from "@/lib/sales-call-log";
import { confirmBy, escape, reviewPage, signIn } from "./browser-review-html.server";
import { receiptRedirect, signedReview } from "./sales-review-request.server";

export async function salesCallPage(request: Request) {
  try {
    const viewer = await signedReview(request, "sales-call");
    const result = await reviewSalesCall(viewer.owner, viewer.id, viewer.action);
    if (result.kind === "saved") {
      if (request.method === "POST") return receiptRedirect(request);
      return reviewPage(
        200,
        "Call and follow-up saved",
        `<p>Receipt <code>${escape(result.receipt)}</code></p>
         <p>The call record and its dated task were saved together. Nothing was sent to the client.</p>
         <p><a href="/sales-actions">Return to Sales Action Centre</a></p>`,
      );
    }
    if (result.kind === "cancelled")
      return reviewPage(
        200,
        "Call log cancelled",
        `<p>No call was recorded and no task was created.</p><p><a href="/sales-actions">Return to Sales Action Centre</a></p>`,
      );
    const fields = [
      ["Contact", result.target_label],
      ["Outcome", SALES_CALL_OUTCOME_LABELS[result.outcome]],
      ["What happened", result.summary],
      ["Call time", new Date(result.occurred_at).toISOString()],
      ["Next follow-up task", result.next_task_title],
      ["Follow-up due", result.next_due_date],
      ["Owner", "You"],
    ];
    return reviewPage(
      200,
      "Confirm a call and its next task",
      `<p>Check these facts. Confirming saves one call and one task assigned to you. It does not send a message or request approval.</p>
       <dl>${fields.map(([name, value]) => `<dt>${escape(name!)}</dt><dd>${escape(value!)}</dd>`).join("")}</dl>
       ${confirmBy(result.expires)}
       <form method="post"><button name="action" value="save">Save call and task</button><button name="action" value="cancel">Cancel</button><input type="hidden" name="csrf" value="${viewer.csrf}"></form>`,
    );
  } catch {
    return reviewPage(
      403,
      "Call review unavailable",
      "<p>Check your UAT Sales sign-in and ask Sasha for a fresh review.</p>" + signIn,
    );
  }
}
