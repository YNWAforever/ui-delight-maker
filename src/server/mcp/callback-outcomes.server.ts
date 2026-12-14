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

const list = "list_my_callback_outcomes";
const prepare = "prepare_callback_outcome";
export const isOutcomeTool = (name: unknown) => name === list || name === prepare;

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
