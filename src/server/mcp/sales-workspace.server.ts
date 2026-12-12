import { z } from "zod";
import type { McpTool } from "@/lib/mcp/tools.server";
import { salesEnabled } from "@/server/commands/sales-brief.server";
import {
  salesOverview,
  salesCatalog,
  getSalesReview,
  getSalesHandoff,
} from "@/server/commands/sales-quote.server";
const target = z.strictObject({
  lead_id: z.uuid().optional(),
  client_id: z.uuid().optional(),
  brief_id: z.uuid().optional(),
});
const catalog = z.strictObject({
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  query: z.string().trim().max(100).optional(),
  page: z.int().positive().max(10000).default(1),
});
const quote = z.strictObject({ quote_id: z.uuid() });
export function availableSalesTools(): readonly McpTool[] {
  return salesEnabled() ? salesTools : [];
}
const salesTools: readonly McpTool[] = [
  {
    definition: {
      name: "get_sales_workspace",
      title: "Resume a sales enquiry",
      description:
        "Read-only. Supply a lead_id, client_id or brief_id. Returns the current salesperson's projects, brief, missing inputs and linked pilot quotes. If multiple projects match, ask which one.",
    },
    inputSchema: target,
    async handler({ authorization }, args) {
      const input = target.parse(args);
      return salesOverview(authorization, {
        leadId: input.lead_id,
        clientId: input.client_id,
        briefId: input.brief_id,
      });
    },
  },
  {
    definition: {
      name: "get_sales_catalog",
      title: "Check price and template options",
      description:
        "Read-only active standard prices and business unit templates. Optional currency and service query, 25 rates per page. Never assume an unknown rate or treat a ceiling as a price.",
    },
    inputSchema: catalog,
    async handler({ authorization }, args) {
      const input = catalog.parse(args);
      const { templates, rates } = await salesCatalog(authorization);
      const matches = rates.filter(
        (r) =>
          (!input.currency || r.currency === input.currency) &&
          r.service.toLowerCase().includes(input.query?.toLowerCase() ?? ""),
      );
      return {
        templates,
        rates: matches.slice((input.page - 1) * 25, input.page * 25),
        total: matches.length,
        page: input.page,
      };
    },
  },
  {
    definition: {
      name: "get_sales_review",
      title: "Read internal quote review",
      description:
        "Read-only internal scope, net line prices, exceptions, reasons, budget variance, eligible reviewer and version freshness for a pilot quote. Private review data must stay out of client messages.",
    },
    inputSchema: quote,
    async handler({ authorization }, args) {
      const review = await getSalesReview(authorization, quote.parse(args).quote_id);
      if (!review) return { pilot: false };
      return {
        pilot: true,
        scope: review.scope,
        prices: review.pricing,
        overBudget: review.over_budget,
        reviewer: review.reviewer?.name ?? null,
        briefVersion: review.brief_version,
        stale: review.stale,
        status: review.status,
      };
    },
  },
  {
    definition: {
      name: "get_sales_handoff",
      title: "Check acceptance and job sheet",
      description:
        "Read-only. Returns a sales-owned quote's stage, issued version, linked job sheet, billing checklist and blockers. Approval alone is not evidence of issuance, delivery or acceptance.",
    },
    inputSchema: quote,
    async handler({ authorization }, args) {
      return getSalesHandoff(authorization, quote.parse(args).quote_id);
    },
  },
];
