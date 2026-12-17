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
        "Verify the submission, manager decision and next status for one owned quotation using its exact quotation number. Use the deals briefing for discovery. This lookup performs no action.",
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
