import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import { guidedApprovalSubmissionEnabled } from "@/server/commands/guided-quote-approval.server";
import { getQuotationApprovalStatus } from "@/server/commands/quotation-approval-status.server";
import { leadReader } from "./lead-draft-access.server";

const name = "get_quotation_approval_status";
export const isQuotationApprovalStatusTool = (tool: unknown) => tool === name;

export function registerQuotationApprovalStatus(server: McpServer, ctx: McpToolContext) {
  if (!leadReader(ctx) || !guidedApprovalSubmissionEnabled()) return;
  server.registerTool(
    name,
    {
      title: "Verify one quotation's approval status",
      description:
        "Use the read-only get_quotation_approval_status lookup with the exact quotation number after a browser submission or a claimed manager decision. " +
        "Use the deals briefing or list_my_renewal_drafts for discovery. " +
        "Report Pending manager approval only for pending_manager with matching persisted approval_id and approval_request_receipt, the assigned reviewer_name, and the returned manager_url. " +
        "For later verified stages (approved_internally, changes_requested, issued, accepted), report the original approval_request_receipt when returned and report the current lifecycle separately. " +
        "For a verified manager decision, report the separate decision_receipt. " +
        "Report approved_internally as internal approval, with issuance and sending tracked separately. " +
        "For changes_requested, share the saved reviewer_notes privately with the owner and look up the revise action in the deals briefing. " +
        "An error or timeout leaves the attempted save unverified. Withhold any claim that the save failed and use a fresh exact read to verify the outcome.",
      inputSchema: z.strictObject({
        quote_number: z
          .string()
          .trim()
          .min(1)
          .regex(/^Q[0-9]{5,16}(?:-[0-9a-z]{1,12})?$/i),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ quote_number }) => {
      try {
        const status = await getQuotationApprovalStatus(
          ctx.authorization.actor.profileId,
          quote_number,
        );
        return { content: [{ type: "text", text: JSON.stringify(status) }] };
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: "Could not verify quotation approval status." }],
        };
      }
    },
  );
}
