import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { reviewGuardFields } from "@/server/commands/review-guard.server";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import { proposalAlternativesInput } from "@/lib/proposal-alternatives";
import {
  listProposalOpportunities,
  listProposalOptions,
  prepareProposalAlternatives,
  proposalAlternativesEnabled,
} from "@/server/commands/proposal-alternatives.server";
import { prepareProposalOptionPromotion } from "@/server/commands/proposal-option-promotion.server";
import { leadReader } from "./lead-draft-access.server";

const opportunities = "list_my_proposal_opportunities";
const prepare = "prepare_proposal_alternatives";
const history = "list_my_proposal_options";
const promote = "prepare_proposal_option_promotion";

export function isProposalAlternativeTool(name: unknown) {
  return name === opportunities || name === prepare || name === history || name === promote;
}

const readAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
  idempotentHint: true,
};
const reviewAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const reviewGuidance =
  " This call creates only a private expiring review. Show the exact review_url. " +
  "Only the signed-in owner can confirm in their browser. Never open or submit the review link.";

async function result(work: () => Promise<unknown>) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await work()) }] };
  } catch {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: "Could not verify this proposal. Check the opportunity and saved options with the salesperson before retrying.",
        },
      ],
    };
  }
}

export function registerProposalAlternativeTools(server: McpServer, ctx: McpToolContext) {
  if (!leadReader(ctx)) return;
  const owner = ctx.authorization.actor.profileId;
  server.registerTool(
    history,
    {
      title: "Check my saved proposal options and promotion receipts",
      description:
        "List my saved option sets, comparisons and promotion receipts, optionally filtered by opportunity_reference. This can be the returned proposal action reference. Verify the receipt after browser confirmation. Use the exact option_set_id and option_id for the salesperson's choice.",
      inputSchema: z.strictObject({
        opportunity_reference: proposalAlternativesInput.shape.opportunity_reference.optional(),
      }),
      annotations: readAnnotations,
    },
    async ({ opportunity_reference }) =>
      result(() => listProposalOptions(owner, opportunity_reference)),
  );

  if (!proposalAlternativesEnabled()) return;
  server.registerTool(
    opportunities,
    {
      title: "Find my eligible proposal opportunities",
      description:
        "List my eligible open opportunities and current promotion blockers. Use the exact reference as opportunity_reference. Ask the salesperson to choose if several match.",
      inputSchema: z.strictObject({}),
      annotations: readAnnotations,
    },
    async () => result(() => listProposalOpportunities(owner)),
  );
  server.registerTool(
    prepare,
    {
      title: "Prepare a private proposal comparison",
      description:
        "Compare two to four options for one opportunity from list_my_proposal_opportunities. " +
        "Use only current active catalogue rates in one currency from get_sales_catalog. Use templates[].id as template_id and rates[].id as rate_id. " +
        "Ask the salesperson for missing facts. Use standard pricing unless the salesperson supplies a custom unit price or discount and a reason. Never invent or alter prices, discounts or reasons. " +
        "Show the calculated comparison of scope, timing, totals, budget position and exceptions. Supply preference only when explicitly stated and show only the returned suggestion. " +
        "Saving the comparison creates an option set without a quotation or approval." +
        reviewGuidance,
      inputSchema: proposalAlternativesInput.extend(reviewGuardFields),
      annotations: reviewAnnotations,
    },
    async (args) => result(() => prepareProposalAlternatives(owner, args, ctx)),
  );
  server.registerTool(
    promote,
    {
      title: "Prepare a chosen proposal option for a quotation draft",
      description:
        "Use the exact option_set_id and option_id from list_my_proposal_options only after the salesperson has chosen an option. " +
        "Show the exact option, scope, pricing, total and destination. Explain whether confirmation will create a draft or update the identified editable draft. Approval is separate." +
        reviewGuidance,
      inputSchema: z.strictObject({
        option_set_id: z.uuid(),
        option_id: z.uuid(),
        ...reviewGuardFields,
      }),
      annotations: reviewAnnotations,
    },
    async (args) => result(() => prepareProposalOptionPromotion(owner, args, ctx)),
  );
}
