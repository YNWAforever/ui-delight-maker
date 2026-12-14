import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import {
  listOutcomeTasks,
  outcomesEnabled,
  prepareOutcome,
  prepareOutcomeInput,
} from "@/server/commands/callback-outcomes.server";
import { leadReader } from "./lead-draft-access.server";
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

const list = "list_my_callback_outcomes";
const prepare = "prepare_callback_outcome";
const conversion = "prepare_consultation_conversion";
const verifiedConversion = "get_consultation_conversion_receipt";
const scope = "prepare_consultation_scope";
const verifiedScope = "get_consultation_scope_receipt";
export const isOutcomeTool = (name: unknown) =>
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
  if (consultationScopesEnabled() && conversionEnabled()) {
    server.registerTool(
      scope,
      {
        title: "Prepare a WhatsApp campaign scope for the converted lead",
        description:
          "Use the exact saved conversion receipt. Propose one invitation and one reminder. Only include audience, timeline, KPI and budget when confirmed by the salesperson. Share blockers and the exact UAT browser review URL. Never save, schedule, send or price the scope in chat.",
        inputSchema: consultationScopeInput,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (args) => result(() => prepareConsultationScope(owner, args)),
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
        inputSchema: conversionInput,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (args) => result(() => prepareConversion(owner, args)),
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
  server.registerTool(
    list,
    {
      title: "Find my webinar callback or verify an outcome receipt",
      description:
        "List owned linked callbacks and current status. Pass a receipt only to verify a saved outcome. Ask the salesperson to select the callback. Do not display opaque references or infer that a call happened.",
      inputSchema: z.strictObject({ receipt: z.uuid().optional() }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ receipt }) => result(() => listOutcomeTasks(owner, receipt)),
  );
  server.registerTool(
    prepare,
    {
      title: "Prepare one callback outcome for browser review",
      description:
        "Use one exactly selected fresh callback reference and only the salesperson's factual outcome. Retry requires a date. Use correct only for an explicit correction. Return the exact review_url. Only the salesperson may save it. Do not send, create tasks or leads, or open the link.",
      inputSchema: prepareOutcomeInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (args) => result(() => prepareOutcome(owner, args)),
  );
}
