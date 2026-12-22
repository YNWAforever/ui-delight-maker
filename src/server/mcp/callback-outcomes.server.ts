import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { reviewGuardFields } from "@/server/commands/review-guard.server";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import {
  listOutcomeTasks,
  outcomesEnabled,
  prepareOutcome,
  prepareOutcomeInput,
  readActionOutcome,
} from "@/server/commands/callback-outcomes.server";
import { actionReferenceInput, callbackNext } from "@/server/commands/callback-eligibility.server";
import { canUseSalesActionCentre } from "@/server/native-ops/briefing.server";
import { leadReader } from "./lead-draft-access.server";
import {
  consultationQuotesEnabled,
  consultationQuoteReadiness,
  consultationQuoteInput,
  consultationRevisionInput,
  prepareConsultationPricing,
  verifyConsultationPricing,
} from "@/server/commands/consultation-quote.server";
import {
  consultationScopesEnabled,
  consultationScopeInput,
  prepareConsultationScope,
  verifyConsultationScope,
} from "@/server/commands/consultation-scope.server";
import {
  conversionEnabled,
  conversionInput,
  prepareConversion,
  verifyConversion,
} from "@/server/commands/consultation-conversion.server";

const historyInput = z.strictObject({ receipt: z.uuid().optional() });
const actionInput = historyInput
  .extend({
    action_reference: actionReferenceInput.optional(),
    review_id: z.uuid().optional(),
  })
  .refine(
    ({ action_reference, review_id, receipt }) =>
      action_reference ? Boolean(review_id) === Boolean(receipt) : !review_id,
    "Provide just the action reference or include both the expected review ID and receipt.",
  );
const legacyPrepare = prepareOutcomeInput.omit({ action_reference: true });

const list = "list_my_callback_outcomes";
const prepare = "prepare_callback_outcome";
const conversion = "prepare_consultation_conversion";
const verifiedConversion = "get_consultation_conversion_receipt";
const scope = "prepare_consultation_scope";
const verifiedScope = "get_consultation_scope_receipt";
const readiness = "get_consultation_quote_readiness";
const reviseScope = "prepare_consultation_scope_revision";
const prepareQuote = "prepare_consultation_quote";
const pricingReceipt = "get_consultation_pricing_receipt";
export const isOutcomeTool = (name: unknown) =>
  name === readiness ||
  name === reviseScope ||
  name === prepareQuote ||
  name === pricingReceipt ||
  name === list ||
  name === prepare ||
  name === conversion ||
  name === verifiedConversion ||
  name === scope ||
  name === verifiedScope;

async function result(work: () => Promise<unknown>) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await work()) }] };
  } catch {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: "Review unavailable. Refresh the callback and check its owner and status.",
        },
      ],
    };
  }
}

export function registerOutcomes(server: McpServer, context: McpToolContext) {
  if (!outcomesEnabled() || !leadReader(context)) return;
  const owner = context.authorization.actor.profileId;
  if (consultationQuotesEnabled() && conversionEnabled()) {
    server.registerTool(
      readiness,
      {
        title: "Check whether a confirmed consultation scope is ready for quoting",
        description:
          "Use the exact original saved scope receipt. Return the current scope version and pricing blockers. Do not invent scope details or prices.",
        inputSchema: z.strictObject({ scope_receipt: z.uuid() }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      ({ scope_receipt }) => result(() => consultationQuoteReadiness(owner, scope_receipt)),
    );
    server.registerTool(
      reviseScope,
      {
        title: "Prepare a browser review of a consultation scope revision",
        description:
          "Use only confirmed audience, timeline, KPI, budget and billable items. Share the exact signed-in review URL. Only Sales may save it in the browser.",
        inputSchema: consultationRevisionInput.extend(reviewGuardFields),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      ({ review_guard, replace_review_id, ...input }) =>
        result(() =>
          prepareConsultationPricing(
            owner,
            { kind: "revision", input, review_guard, replace_review_id },
            context,
          ),
        ),
    );
    server.registerTool(
      prepareQuote,
      {
        title: "Prepare one unissued consultation quotation",
        description:
          "Use the original scope receipt and confirmed template, validity and terms. Exact catalogue rates take precedence. Only pass salesperson-authorized custom amounts and reasons. Report blockers or the returned signed-in review URL. Never save, request approval, issue, or send.",
        inputSchema: consultationQuoteInput.extend(reviewGuardFields),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      ({ review_guard, replace_review_id, ...input }) =>
        result(() =>
          prepareConsultationPricing(
            owner,
            { kind: "quote", input, review_guard, replace_review_id },
            context,
          ),
        ),
    );
    server.registerTool(
      pricingReceipt,
      {
        title: "Verify a saved scope revision or quote receipt",
        description: "Look up the exact browser receipt and report verified status. Read-only.",
        inputSchema: z.strictObject({ receipt: z.uuid() }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      ({ receipt }) => result(() => verifyConsultationPricing(owner, receipt)),
    );
  }
  if (consultationScopesEnabled() && conversionEnabled()) {
    server.registerTool(
      scope,
      {
        title: "Prepare a WhatsApp campaign scope for the converted lead",
        description:
          "Use the exact saved conversion receipt. Propose one invitation and one reminder. Only include audience, timeline, KPI and budget when confirmed by the salesperson. Share blockers and the exact UAT browser review URL. Never save, schedule, send or price the scope in chat.",
        inputSchema: consultationScopeInput.extend(reviewGuardFields),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (args) => result(() => prepareConsultationScope(owner, args, context)),
    );
    server.registerTool(
      verifiedScope,
      {
        title: "Read a confirmed WhatsApp campaign scope by receipt",
        description:
          "Return the exact saved scope and its pricing blockers from the supplied scope receipt. No writes.",
        inputSchema: z.strictObject({ receipt: z.uuid() }),
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      ({ receipt }) => result(() => verifyConsultationScope(owner, receipt)),
    );
  }
  if (conversionEnabled()) {
    server.registerTool(
      conversion,
      {
        title: "Check duplicates and prepare one consultation lead review",
        description:
          "Use the latest saved interested outcome receipt. Ask for the salesperson's confirmed company and enquiry. Never copy a private callback note or budget. Return only the duplicate-check status or the exact signed-in review URL and proposed decision. Only the signed-in salesperson may create or link a lead. Never open the link or submit the review.",
        inputSchema: conversionInput.extend(reviewGuardFields),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (args) => result(() => prepareConversion(owner, args, context)),
    );
    server.registerTool(
      verifiedConversion,
      {
        title: "Verify a saved consultation conversion receipt",
        description:
          "Use the exact receipt from the signed-in UAT browser. Report the verified company and whether it was created or linked. No writes.",
        inputSchema: z.strictObject({ receipt: z.uuid() }),
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      ({ receipt }) => result(() => verifyConversion(owner, receipt)),
    );
  }
  const guided = () =>
    outcomesEnabled() && leadReader(context) && canUseSalesActionCentre(context.authorization);
  const showActions = guided();
  server.registerTool(
    list,
    {
      title: "Find my webinar callback or verify an outcome receipt",
      description:
        "List owned linked callbacks and current status. Pass a receipt only for saved history. Ask the salesperson to select the callback. Do not display opaque references or infer that a call happened." +
        (showActions
          ? " Check one full action_reference before collecting facts. To verify its save include both the expected review_id and browser receipt."
          : ""),
      inputSchema: showActions ? actionInput : historyInput,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    (args) =>
      result(async () => {
        const { action_reference, review_id, receipt }: z.infer<typeof actionInput> = (
          guided() ? actionInput : historyInput
        ).parse(args);
        if (!action_reference) return listOutcomeTasks(owner, receipt);
        const state = await readActionOutcome(
          owner,
          action_reference,
          review_id && receipt ? { review_id, receipt } : undefined,
        );
        return state.status === "saved" ? state : { ...state, next: callbackNext(state) };
      }),
  );
  server.registerTool(
    prepare,
    {
      title: "Prepare one callback outcome for browser review",
      description:
        "Use one exactly selected fresh callback reference and only the salesperson's factual outcome. Retry requires a date. Use correct only for an explicit correction. Return the exact review_url. Only the salesperson may save it. Do not send, create tasks or leads, or open the link." +
        (showActions
          ? " For a guided selection include its full action_reference with the fresh reference. Inspect or cancel an existing review before changing the facts."
          : ""),
      inputSchema: showActions ? prepareOutcomeInput.extend(reviewGuardFields) : legacyPrepare,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (args) =>
      result(() =>
        prepareOutcome(
          owner,
          (guided() ? prepareOutcomeInput.extend(reviewGuardFields) : legacyPrepare).parse(args),
          context,
        ),
      ),
  );
}
