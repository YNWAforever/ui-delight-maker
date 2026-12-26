import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { salesCallInput, salesCallLogEnabled } from "@/lib/sales-call-log";
import { getCallReceipt, prepareSalesCall } from "@/server/commands/sales-call.server";
import { prepareCallLog, readSalesCallReceipt } from "@/server/commands/call-log.server";
import { canUseSalesActionCentre } from "@/server/native-ops/briefing.server";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import { leadReader } from "./lead-draft-access.server";
import { legacyCallLogInput } from "./call-log.server";

export const prepareCallLogTool = "prepare_call_log";
export const getCallReceiptTool = "get_call_receipt";

export function isSalesCallTool(name: unknown) {
  return name === prepareCallLogTool || name === getCallReceiptTool;
}

const prepareInput = z
  .strictObject({
    occurred_at: z.iso.datetime({ offset: true }),
    outcome: z.string().trim().min(1).max(200),
    action_reference: salesCallInput.shape.action_reference,
    summary: salesCallInput.shape.summary.optional(),
    next_task_title: salesCallInput.shape.next_task_title.optional(),
    next_due_date: salesCallInput.shape.next_due_date.optional(),
    engagement_id: legacyCallLogInput.shape.engagement_id,
    lead_id: legacyCallLogInput.shape.lead_id,
    note: legacyCallLogInput.shape.note.optional(),
    next_date: legacyCallLogInput.shape.next_date.optional(),
  })
  .refine(
    (input) =>
      salesCallInput.safeParse(input).success || legacyCallLogInput.safeParse(input).success,
    "Provide structured call facts or a legacy lead/engagement call, not a mixture",
  );

const receiptInput = z
  .strictObject({
    receipt: z.uuid().optional(),
    receipt_id: z.uuid().optional(),
  })
  .refine((input) => Boolean(input.receipt) !== Boolean(input.receipt_id), "Provide one receipt");

async function result(work: () => Promise<unknown>) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await work()) }] };
  } catch {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: "Call log unavailable. Check your Sales sign-in, the selected work and the supplied facts.",
        },
      ],
    };
  }
}

export function registerSalesCallTools(server: McpServer, context: McpToolContext) {
  if (
    !salesCallLogEnabled() ||
    !leadReader(context) ||
    !canUseSalesActionCentre(context.authorization)
  )
    return;
  const owner = context.authorization.actor.profileId;
  server.registerTool(
    prepareCallLogTool,
    {
      title: "Prepare a factual call log and next task for owner confirmation",
      description:
        "Use only facts the salesperson confirmed about a call that happened. Supply happened-at with timezone, outcome, short factual summary, next task title and due date. For stale-lead, expiring-quote or renewal work pass its exact action_reference from get_daily_sales_briefing; omit it only for an explicit general note. Return the exact signed-in review_url. Only the salesperson can confirm. No message is sent and no approval is requested.",
      inputSchema: prepareInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (args) =>
      result(() => {
        const legacy = legacyCallLogInput.safeParse(args);
        if (!legacy.success) return prepareSalesCall(context.authorization, args);
        const fields = legacy.data;
        return prepareCallLog(owner, {
          engagementId: fields.engagement_id,
          leadId: fields.lead_id,
          occurredAt: fields.occurred_at,
          outcome: fields.outcome,
          note: fields.note,
          nextDate: fields.next_date,
        });
      }),
  );
  server.registerTool(
    getCallReceiptTool,
    {
      title: "Verify a saved call and follow-up task receipt",
      description:
        "Read-only. Use only the exact receipt from the signed-in browser confirmation. Returns the saved call facts, task ID, due date and status for the owner. Never invents a receipt or treats a draft as a call.",
      inputSchema: receiptInput,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ receipt, receipt_id }) =>
      result(() =>
        receipt_id
          ? readSalesCallReceipt(context.authorization, receipt_id)
          : getCallReceipt(owner, receipt!),
      ),
  );
}
