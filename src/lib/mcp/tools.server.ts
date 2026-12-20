import { canUseWorkforce } from "@/server/native-ops/workforce.server";
import { availableWorkforceTools } from "@/server/mcp/native-workforce.server";
import { availableSalesTools } from "@/server/mcp/sales-workspace.server";
import { availableCampaignTools } from "@/server/mcp/campaigns.server";
import { z } from "zod";
import {
  AGENT_ACTION_IDEMPOTENCY_KEY_MAX_LENGTH,
  AGENT_ACTION_IDEMPOTENCY_KEY_MIN_LENGTH,
  AGENT_ACTION_NOTE_MAX_LENGTH,
  AGENT_ACTION_NOTE_MIN_LENGTH,
  AGENT_ACTION_REFERENCE_MAX_LENGTH,
  AGENT_ACTION_REFERENCE_MIN_LENGTH,
  GOVERNED_REPLY_WORKFLOW_TYPE,
  type AgentActionProposalInput,
  type AgentActionProposalSummary,
  type GovernedDraftReplyStatus,
} from "@/lib/agent-actions";
import { AdminError } from "@/lib/admin/errors";
import { decideAgentSubjects } from "@/lib/agent-run-visibility";
import type { AppSession } from "@/lib/auth/neon-auth.server";
import {
  MCP_ERROR_CODES,
  type McpCredential,
  type McpErrorCode,
  type McpTokenScope,
  type McpToolDefinition,
} from "@/lib/mcp/types";
import {
  effectiveCapabilitiesWithContext,
  requireAnyCapability,
  requireResolvedCapability,
  requireCapability,
  requirePageAuthorization,
  type RequestAuthorization,
  type RowAuthorizer,
} from "@/server/auth/authorization.server";
import { proposeAgentActionCommand } from "@/server/commands/agent-action-proposal.server";
import { getAccount, listAccountsPage } from "@/server/repositories/accounts";
import {
  listAgentActionProposalsForProfile,
  getGovernedProposalStatusForProfile,
  getOwnedGovernedProposalTarget,
} from "@/server/repositories/agent-action-proposals";
import {
  listRequestedReplyDrafts,
  replyDraftStage,
} from "@/server/read-models/requested-reply-drafts";
import { getClient, listClientsPage } from "@/server/repositories/clients";
import { getJobSheet, listJobSheetsPage } from "@/server/repositories/job-sheets";
import { getLeadWithActivity, listLeadsPage } from "@/server/repositories/leads";
import { getQuote } from "@/server/repositories/quotes";
import { listTaskQueuePage } from "@/server/repositories/tasks";
import { searchWorkspace } from "@/server/repositories/workspace-search";
import { isGovernedReplyEnabled } from "@/server/workflows/governed-reply-config.server";

/** Capability set the UI's global search requires; holding any one of them enables search. */
const SEARCH_CAPABILITIES = [
  "accounts.view",
  "contacts.view",
  "leads.view",
  "quotes.view",
  "tasks.view",
] as const;

/** Page sizes are bounded so an agent cannot ask for an unbounded read. */
const PAGE_LIMIT_MAX = 100;
const PAGE_LIMIT_DEFAULT = 10;
const PAGE_DEFAULT = 1;

/** Mirrors the BFF/global-search contract: queries under three characters return nothing; at most 20 results. */
const SEARCH_LIMIT_MAX = 20;
const SEARCH_LIMIT_DEFAULT = 20;

const idSchema = z.string().uuid();

/** Everything the protocol layer knows about the caller of one tools/call. */
export type McpToolContext = {
  callbackUiVerified?: boolean;
  callbackGrant?: import("@/server/mcp/callback-oauth.server").CallbackGrant;
  authorization: RequestAuthorization;
  session: AppSession;
  credential: McpCredential;
  tokenName: string;
  /** Safe display projection (`fmcp_` + 8 hex characters), never the raw token. */
  tokenPrefix?: string;
  scopes: readonly McpTokenScope[];
};

export type McpToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

/** A registry entry: `definition` is metadata, `inputSchema` validates and documents arguments. */
export type McpTool = {
  definition: Pick<McpToolDefinition, "name" | "title" | "description">;
  inputSchema: z.ZodObject<z.ZodRawShape>;
  /** Token scope required to run this tool; defaults to `read` when unspecified. */
  requiredScope?: McpTokenScope;
  /** AI Ops is enabled for verified OAuth reads only. */
  oauthReadOnly?:
    | "campaign"
    | "handoff"
    | "briefing"
    | "client360"
    | "clientSession"
    | "callback"
    | "renewal";
  /** Optional per-connection gate used for both tools/list and tools/call. */
  visibleForContext?: (context: McpToolContext) => boolean;
  handler: (context: McpToolContext, args: Record<string, unknown>) => Promise<unknown>;
};

/**
 * Whether a token's scopes satisfy a tool's requirement.
 *
 * Read tools default to the `read` scope, so a write-only token cannot read by accident; write
 * tools name the `write` scope explicitly. Exported because the scope rule is security-relevant
 * behaviour worth unit-testing without adding a fake tool to the real registry.
 */
export function mcpToolScopeAllows(
  tool: Pick<McpTool, "requiredScope">,
  scopes: readonly McpTokenScope[],
): boolean {
  return scopes.includes(tool.requiredScope ?? "read");
}

/**
 * Safe, stable tool error messages.
 *
 * Tool failures are MCP results, not protocol errors, so the text is the only thing a client
 * sees. These strings are asserted against in tests and mapped back to audit codes by the
 * protocol layer; never build them from repository messages or SQL.
 */
export const MCP_TOOL_ERROR_MESSAGES = {
  forbidden: "You do not have permission to use this tool.",
  notFound: "The requested record was not found.",
  invalidInput: "The tool arguments were invalid.",
  /** The target exists but changed state (e.g. a message handoff no longer awaits manual send). */
  conflict: "The target is not in a state that allows this proposal.",
  internal: "The tool failed unexpectedly. Please try again.",
} as const;

const PROPOSE_AGENT_DISPATCH_TOOL_NAME = "propose_agent_dispatch";

/**
 * Tools currently exposed by tools/list.
 *
 * The governed dispatch tool only exists while the governed-reply switch is on: a disabled pilot
 * must not advertise a tool whose proposals the command would refuse. The tool handler re-checks
 * the same switch, so a client that calls it anyway is refused safely.
 */
export function availableMcpTools(context?: McpToolContext): readonly McpTool[] {
  const enabled = [
    ...MCP_TOOLS,
    ...availableCampaignTools(),
    ...availableSalesTools(),
    ...availableWorkforceTools(context),
  ];
  return enabled.filter(
    (tool) => tool.definition.name !== PROPOSE_AGENT_DISPATCH_TOOL_NAME || isGovernedReplyEnabled(),
  );
}

/**
 * Tools advertised to one verified credential.
 *
 * Keep legacy entries compatible. Offer native previews only to an authorized OAuth reader.
 * Governed proposals still require a personal write credential.
 */
export function mcpToolsForContext(context: McpToolContext): readonly McpTool[] {
  const canProposeDispatch =
    context.credential.kind === "personal" && context.scopes.includes("write");
  return availableMcpTools(context).filter((tool) => {
    const eligible = tool.oauthReadOnly
      ? context.credential.kind === "oauth" &&
        context.scopes.includes("read") &&
        canUseWorkforce(context.authorization, tool.oauthReadOnly)
      : tool.definition.name !== PROPOSE_AGENT_DISPATCH_TOOL_NAME || canProposeDispatch;
    return eligible && (!tool.visibleForContext || tool.visibleForContext(context));
  });
}

/** JSON Schema for tools/list, generated from the same zod schema the handler parses. */
export function mcpToolDefinitions(): McpToolDefinition[] {
  return availableMcpTools().map(({ definition, inputSchema }) => ({
    ...definition,
    inputSchema: { ...z.toJSONSchema(inputSchema) } as Record<string, unknown>,
  }));
}

function textResult(text: string, isError = false): McpToolResult {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * Runs one registry handler and converts any failure into a safe MCP tool error.
 *
 * Raw messages may carry SQL fragments, driver errors or record ids, so only the classified
 * message reaches the client; the safe fields of the error are left to the protocol audit log.
 */
export async function executeMcpTool(
  tool: McpTool,
  context: McpToolContext,
  args: Record<string, unknown>,
): Promise<{ result: McpToolResult; errorCode: McpErrorCode | null }> {
  // Defense in depth on top of the capability check: read tools require the token's read scope,
  // and write tools require its write scope, so neither kind can run on the wrong credential.
  if (!mcpToolScopeAllows(tool, context.scopes)) {
    return {
      result: textResult(MCP_TOOL_ERROR_MESSAGES.forbidden, true),
      errorCode: MCP_ERROR_CODES.forbidden,
    };
  }
  try {
    const data = await tool.handler(context, args);
    return {
      result: textResult(JSON.stringify(data, null, 2) ?? "null"),
      errorCode: null,
    };
  } catch (error) {
    if (error instanceof AdminError) {
      if (
        error.code === "UNAUTHENTICATED" ||
        error.code === "FORBIDDEN" ||
        error.code === "OUTSIDE_SCOPE"
      ) {
        return {
          result: textResult(MCP_TOOL_ERROR_MESSAGES.forbidden, true),
          errorCode: MCP_ERROR_CODES.forbidden,
        };
      }
      if (error.code === "VALIDATION_FAILED") {
        return {
          result: textResult(MCP_TOOL_ERROR_MESSAGES.invalidInput, true),
          errorCode: MCP_ERROR_CODES.invalidInput,
        };
      }
      if (error.code === "CONFLICT") {
        return {
          result: textResult(MCP_TOOL_ERROR_MESSAGES.conflict, true),
          errorCode: MCP_ERROR_CODES.invalidInput,
        };
      }
    }
    if (error instanceof z.ZodError) {
      return {
        result: textResult(MCP_TOOL_ERROR_MESSAGES.invalidInput, true),
        errorCode: MCP_ERROR_CODES.invalidInput,
      };
    }
    if (error instanceof Error && /not found/i.test(error.message)) {
      return {
        result: textResult(MCP_TOOL_ERROR_MESSAGES.notFound, true),
        errorCode: MCP_ERROR_CODES.notFound,
      };
    }
    console.error("[mcp] tool failed", {
      tool: tool.definition.name,
      reason: error instanceof Error ? error.name : "unknown",
    });
    return {
      result: textResult(MCP_TOOL_ERROR_MESSAGES.internal, true),
      errorCode: MCP_ERROR_CODES.internal,
    };
  }
}

/** Maps an MCP tool result back to the safe audit code recorded for the call. */
export function toolErrorCodeFromResult(result: unknown): McpErrorCode | null {
  if (!result || typeof result !== "object" || !("content" in result)) return null;
  const candidate = result as { content?: unknown; isError?: unknown };
  if (candidate.isError !== true || !Array.isArray(candidate.content)) return null;
  const first = candidate.content[0];
  const text =
    first && typeof first === "object" && "text" in first && typeof first.text === "string"
      ? first.text
      : "";
  if (text === MCP_TOOL_ERROR_MESSAGES.forbidden) return MCP_ERROR_CODES.forbidden;
  if (text === MCP_TOOL_ERROR_MESSAGES.notFound) return MCP_ERROR_CODES.notFound;
  if (text === MCP_TOOL_ERROR_MESSAGES.invalidInput) return MCP_ERROR_CODES.invalidInput;
  if (text === MCP_TOOL_ERROR_MESSAGES.conflict) return MCP_ERROR_CODES.invalidInput;
  if (text.includes("Input validation error")) return MCP_ERROR_CODES.invalidInput;
  if (/^Tool \S+ not found$/.test(text)) return MCP_ERROR_CODES.invalidInput;
  return MCP_ERROR_CODES.internal;
}

const zeroArgsSchema = z.strictObject({});

const whoamiTool: McpTool = {
  definition: {
    name: "whoami",
    title: "Who am I",
    description:
      "Read-only identity check: the signed-in CRM profile, its effective capabilities, and the connector token metadata. No secrets are returned.",
  },
  inputSchema: zeroArgsSchema,
  async handler(context) {
    return {
      profile: {
        id: context.session.profile.id,
        name: context.session.profile.name,
        role: context.session.profile.role,
        status: context.session.profile.status,
      },
      capabilities: effectiveCapabilitiesWithContext(context.authorization),
      token: {
        kind: context.credential.kind,
        id:
          context.credential.kind === "personal"
            ? context.credential.tokenId
            : `oauth:${context.credential.clientId ?? context.session.profile.id}`,
        name: context.tokenName,
        prefix: context.tokenPrefix ?? null,
        scopes: context.scopes,
        ...(context.callbackGrant ? { permission: "callbacks.create_own_from_card" } : {}),
      },
    };
  },
};

const searchSchema = z.strictObject({
  query: z.string().trim().min(3).max(200),
  limit: z.number().int().min(1).max(SEARCH_LIMIT_MAX).default(SEARCH_LIMIT_DEFAULT),
});

const searchTool: McpTool = {
  definition: {
    name: "search",
    title: "Search workspace",
    description:
      "Read-only global search across companies, contacts, leads, quotes and tasks (minimum 3 characters, at most 20 results). Results match the signed-in user's visibility.",
  },
  inputSchema: searchSchema,
  async handler(context, args) {
    const input = searchSchema.parse(args);
    await requireAnyCapability([...SEARCH_CAPABILITIES], {}, context.authorization);
    return searchWorkspace(input.query, input.limit, context.authorization);
  },
};

const listAccountsSchema = z.strictObject({
  query: z.string().trim().max(200).optional(),
  owner: z.string().max(100).optional(),
  cs_owner: z.string().max(100).optional(),
  lifecycle_stage: z.string().max(100).optional(),
  page: z.number().int().min(1).default(PAGE_DEFAULT),
  limit: z.number().int().min(1).max(PAGE_LIMIT_MAX).default(PAGE_LIMIT_DEFAULT),
});

const listAccountsTool: McpTool = {
  definition: {
    name: "list_accounts",
    title: "List accounts",
    description:
      "Read-only paged list of CRM accounts, filtered like the /accounts page. Capability-wide for the token owner (the UI list applies no per-row manager redaction).",
  },
  inputSchema: listAccountsSchema,
  async handler(context, args) {
    const input = listAccountsSchema.parse(args);
    await requireCapability("accounts.view", {}, context.authorization);
    return listAccountsPage(input);
  },
};

const getAccountSchema = z.strictObject({ id: idSchema });

const getAccountTool: McpTool = {
  definition: {
    name: "get_account",
    title: "Get account",
    description:
      "Read-only single account by id. Row-scoped: the capability target is checked against the account owner before the row is read.",
  },
  inputSchema: getAccountSchema,
  async handler(context, args) {
    const { id } = getAccountSchema.parse(args);
    await requireCapability(
      "accounts.view",
      { resourceType: "account", resourceId: id },
      context.authorization,
    );
    return getAccount(id);
  },
};

const listClientsSchema = z.strictObject({
  account_id: idSchema.optional(),
  tier: z.string().trim().max(100).optional(),
  health_min: z.number().int().min(0).max(100).optional(),
  page: z.number().int().min(1).default(PAGE_DEFAULT),
  limit: z.number().int().min(1).max(PAGE_LIMIT_MAX).default(PAGE_LIMIT_DEFAULT),
});

/**
 * Clients are the touchpoint workspace, so a bot that may propose touchpoint notes needs to be
 * able to discover client ids; without this pair the client-scoped proposal tool is unusable.
 */
const listClientsTool: McpTool = {
  definition: {
    name: "list_clients",
    title: "List clients",
    description:
      "Read-only paged list of client workspaces with their account link and renewal risk, filtered like the /clients page.",
  },
  inputSchema: listClientsSchema,
  async handler(context, args) {
    const input = listClientsSchema.parse(args);
    await requireCapability("accounts.view", {}, context.authorization);
    return listClientsPage(input);
  },
};

const getClientSchema = z.strictObject({ id: idSchema });

const getClientTool: McpTool = {
  definition: {
    name: "get_client",
    title: "Get client",
    description:
      "Read-only single client workspace by id, including its account link. Row-scoped: the capability target is checked on the client before the row is read.",
  },
  inputSchema: getClientSchema,
  async handler(context, args) {
    const { id } = getClientSchema.parse(args);
    await requireCapability(
      "accounts.view",
      { resourceType: "client", resourceId: id },
      context.authorization,
    );
    return getClient(id);
  },
};

const listLeadsSchema = z.strictObject({
  status: z.string().max(100).optional(),
  source: z.string().max(100).optional(),
  assigned_to: z.string().max(100).optional(),
  contact_id: idSchema.optional(),
  account_id: idSchema.optional(),
  source_campaign_id: idSchema.optional(),
  page: z.number().int().min(1).default(PAGE_DEFAULT),
  limit: z.number().int().min(1).max(PAGE_LIMIT_MAX).default(PAGE_LIMIT_DEFAULT),
});

const listLeadsTool: McpTool = {
  definition: {
    name: "list_leads",
    title: "List leads",
    description:
      "Read-only paged list of CRM leads, filtered like the /leads page. Capability-wide for the token owner (the UI list applies no per-row manager redaction).",
  },
  inputSchema: listLeadsSchema,
  async handler(context, args) {
    const input = listLeadsSchema.parse(args);
    await requireCapability("leads.view", {}, context.authorization);
    return listLeadsPage(input);
  },
};

const getLeadSchema = z.strictObject({ id: idSchema });

const getLeadTool: McpTool = {
  definition: {
    name: "get_lead",
    title: "Get lead",
    description:
      "Read-only single lead by id with its latest activity entries. Row-scoped: the capability target is checked against the lead owner before the row is read.",
  },
  inputSchema: getLeadSchema,
  async handler(context, args) {
    const { id } = getLeadSchema.parse(args);
    await requireCapability(
      "leads.view",
      { resourceType: "lead", resourceId: id },
      context.authorization,
    );
    return getLeadWithActivity(id);
  },
};

const listJobSheetsSchema = z.strictObject({
  status: z
    .enum(["draft", "accounting_review", "accepted", "change_required", "cancelled"])
    .optional(),
  client_id: idSchema.optional(),
  account_id: idSchema.optional(),
  company: z.string().trim().max(200).optional(),
  quoteNumber: z.string().trim().max(200).optional(),
  accountingOwner: z.string().max(200).optional(),
  po: z.string().trim().max(200).optional(),
  createdFrom: z.iso.date().optional(),
  createdTo: z.iso.date().optional(),
  page: z.number().int().min(1).default(PAGE_DEFAULT),
  limit: z.number().int().min(1).max(PAGE_LIMIT_MAX).default(PAGE_LIMIT_DEFAULT),
});

const listJobSheetsTool: McpTool = {
  definition: {
    name: "list_job_sheets",
    title: "List job sheets",
    description:
      "Read-only paged list of job sheets. Rows are row-scoped by the same SQL visibility policy as the UI list.",
  },
  inputSchema: listJobSheetsSchema,
  async handler(context, args) {
    const input = listJobSheetsSchema.parse(args);
    await requireCapability("job_sheets.view", {}, context.authorization);
    return listJobSheetsPage(input, context.authorization);
  },
};

const getJobSheetSchema = z.strictObject({ id: idSchema });

const getJobSheetTool: McpTool = {
  definition: {
    name: "get_job_sheet",
    title: "Get job sheet",
    description:
      "Read-only single job sheet by id with its portions. Row-scoped: the capability target is checked against the job-sheet owner before the row is read.",
  },
  inputSchema: getJobSheetSchema,
  async handler(context, args) {
    const { id } = getJobSheetSchema.parse(args);
    await requireCapability(
      "job_sheets.view",
      { resourceType: "job_sheet", resourceId: id },
      context.authorization,
    );
    const result = await getJobSheet(id);
    for (const part of result.portions)
      requireResolvedCapability(context.authorization, "job_sheets.view", {
        resourceType: "job_sheet_portion",
        resourceId: part.id,
        ownerProfileId:
          result.jobSheet.sales_owner ?? result.jobSheet.accounting_owner ?? undefined,
      });
    return result;
  },
};

const listTasksSchema = z.strictObject({
  status: z.enum(["open", "in_progress", "done"]).optional(),
  priority: z.enum(["low", "medium", "high"]).optional(),
  assigned_to: z.string().max(100).optional(),
  search: z.string().trim().max(200).optional(),
  limit: z.number().int().min(1).max(PAGE_LIMIT_MAX).default(PAGE_LIMIT_DEFAULT),
});

const listTasksTool: McpTool = {
  definition: {
    name: "list_tasks",
    title: "List tasks",
    description:
      "Read-only first page of the task queue, filtered like the /tasks page. Rows are row-scoped by the same SQL visibility policy as the UI task queue.",
  },
  inputSchema: listTasksSchema,
  async handler(context, args) {
    const input = listTasksSchema.parse(args);
    await requireCapability("tasks.view", {}, context.authorization);
    return listTaskQueuePage(input, context.authorization);
  },
};

const getQuoteSchema = z.strictObject({ id: idSchema });

const getQuoteTool: McpTool = {
  definition: {
    name: "get_quote",
    title: "Get quote",
    description:
      "Read-only single quote by id. Row-scoped: the capability target is checked against the quote owner before the row is read.",
  },
  inputSchema: getQuoteSchema,
  async handler(context, args) {
    const { id } = getQuoteSchema.parse(args);
    await requireCapability(
      "quotes.view",
      { resourceType: "quote", resourceId: id },
      context.authorization,
    );
    return getQuote(id);
  },
};

const proposeManualMessageSentSchema = z.strictObject({
  approval_id: idSchema,
  reference: z
    .string()
    .trim()
    .min(AGENT_ACTION_REFERENCE_MIN_LENGTH)
    .max(AGENT_ACTION_REFERENCE_MAX_LENGTH),
  idempotency_key: z
    .string()
    .trim()
    .min(AGENT_ACTION_IDEMPOTENCY_KEY_MIN_LENGTH)
    .max(AGENT_ACTION_IDEMPOTENCY_KEY_MAX_LENGTH),
});

function proposalToken(context: McpToolContext) {
  if (context.credential.kind !== "personal") {
    throw new AdminError("FORBIDDEN", "A personal connector token is required for proposals");
  }
  return { tokenId: context.credential.tokenId, tokenName: context.tokenName };
}

/**
 * A write-scoped tool: it records a `human_approvals` proposal through the supervised command.
 * The token evidence comes from the server-verified MCP context, never from the tool arguments,
 * and the command decides everything else (target state, proposer identity, dedupe).
 */
const proposeManualMessageSentTool: McpTool = {
  definition: {
    name: "propose_manual_message_sent",
    title: "Propose manual message sent",
    description:
      "Proposes recording a manual message-send reference on an approved message draft. Requires the write scope: the proposal waits for a human approver and this tool never sends, writes or executes anything.",
  },
  inputSchema: proposeManualMessageSentSchema,
  requiredScope: "write",
  async handler(context, args) {
    const input = proposeManualMessageSentSchema.parse(args);
    const proposal: AgentActionProposalInput = {
      action: "record_manual_message_sent",
      targetApprovalId: input.approval_id,
      reference: input.reference,
      idempotencyKey: input.idempotency_key,
      ...proposalToken(context),
    };
    const result = await proposeAgentActionCommand(context.authorization, proposal);
    return {
      status: result.status,
      approvalId: result.approvalId,
      targetApprovalId: result.targetApprovalId,
      requiresApproval: result.requiresApproval,
      message: result.message,
    };
  },
};

/**
 * An ISO calendar date (`2026-11-12`, midnight UTC) or a full ISO 8601 instant. One occurrence
 * time per touchpoint; a bare local time is rejected because the server cannot know its zone.
 */
const occurredAtSchema = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

const proposeTouchpointNoteSchema = z.strictObject({
  client_id: idSchema,
  note: z.string().trim().min(AGENT_ACTION_NOTE_MIN_LENGTH).max(AGENT_ACTION_NOTE_MAX_LENGTH),
  occurred_at: occurredAtSchema,
  idempotency_key: z
    .string()
    .trim()
    .min(AGENT_ACTION_IDEMPOTENCY_KEY_MIN_LENGTH)
    .max(AGENT_ACTION_IDEMPOTENCY_KEY_MAX_LENGTH),
});

/**
 * The second write-scoped tool, and the second allowlisted action: a proposal to log one
 * touchpoint note on a client. `touchpoints` is client-scoped, so the target is a `client_id`,
 * not an account. It writes nothing itself; approval inserts the touchpoint as the approver,
 * through the same `createTouchpoint` repository the UI uses.
 */
const proposeTouchpointNoteTool: McpTool = {
  definition: {
    name: "propose_touchpoint_note",
    title: "Propose touchpoint note",
    description:
      "Proposes logging a new touchpoint note on a client, with the date it happened. Requires the write scope: the proposal waits for a human approver and this tool never writes a touchpoint itself.",
  },
  inputSchema: proposeTouchpointNoteSchema,
  requiredScope: "write",
  async handler(context, args) {
    const input = proposeTouchpointNoteSchema.parse(args);
    const proposal: AgentActionProposalInput = {
      action: "propose_touchpoint_note",
      clientId: input.client_id,
      note: input.note,
      occurredAt: input.occurred_at,
      idempotencyKey: input.idempotency_key,
      ...proposalToken(context),
    };
    const result = await proposeAgentActionCommand(context.authorization, proposal);
    return {
      status: result.status,
      approvalId: result.approvalId,
      action: proposal.action,
      clientId: proposal.clientId,
      requiresApproval: result.requiresApproval,
      message: result.message,
    };
  },
};

const proposeAgentDispatchSchema = z.strictObject({
  lead_id: idSchema,
  /** Optional because the action is single-workflow; anything but `draft_reply` is invalid. */
  workflow_type: z.literal(GOVERNED_REPLY_WORKFLOW_TYPE).optional(),
  idempotency_key: z
    .string()
    .trim()
    .min(AGENT_ACTION_IDEMPOTENCY_KEY_MIN_LENGTH)
    .max(AGENT_ACTION_IDEMPOTENCY_KEY_MAX_LENGTH),
});

/**
 * The third write-scoped tool, and the third allowlisted action: a proposal to dispatch one
 * governed `draft_reply` agent run for a lead.
 *
 * The tool exists only while the governed-reply switch is on, resolves a personal write-scoped
 * token, and creates a pending approval ??it never creates the run and never calls n8n. The
 * approver's decision dispatches under the lead's existing `agents.run` ownership policy.
 */
const proposeAgentDispatchTool: McpTool = {
  definition: {
    name: PROPOSE_AGENT_DISPATCH_TOOL_NAME,
    title: "Propose agent dispatch",
    description:
      "Proposes dispatching one draft_reply agent run for a lead. Requires the write scope: the proposal waits for a different authorised approver and this tool never dispatches, writes or sends anything.",
  },
  inputSchema: proposeAgentDispatchSchema,
  requiredScope: "write",
  async handler(context, args) {
    const input = proposeAgentDispatchSchema.parse(args);
    if (!isGovernedReplyEnabled()) {
      throw new AdminError("FORBIDDEN", "Governed reply dispatch is not enabled");
    }
    const proposal: AgentActionProposalInput = {
      action: "propose_agent_dispatch",
      leadId: input.lead_id,
      workflowType: GOVERNED_REPLY_WORKFLOW_TYPE,
      idempotencyKey: input.idempotency_key,
      ...proposalToken(context),
    };
    const result = await proposeAgentActionCommand(context.authorization, proposal);
    return {
      status: result.status,
      approvalId: result.approvalId,
      action: proposal.action,
      leadId: proposal.leadId,
      workflowType: proposal.workflowType,
      requiresApproval: result.requiresApproval,
      message: result.message,
    };
  },
};

// Zod refinements validate calls. Publish the same mode rules in the JSON Schema Grok discovers.
const proposalQueryModes = [
  { required: [], absent: ["view", "stage", "cursor", "run_id"] },
  { required: ["view"], absent: ["status", "proposal_id", "run_id"] },
  { required: ["view", "run_id"], absent: ["status", "proposal_id", "stage", "cursor"] },
] as const;

const listMyProposalsSchema = z
  .strictObject({
    status: z.enum(["pending", "approved", "rejected", "escalated"]).optional(),
    limit: z.number().int().min(1).max(50).default(20),
    /** Exact lookup of one governed dispatch proposal; `status` and `limit` do not apply then. */
    proposal_id: idSchema.optional(),
    view: z.literal("reply_drafts").optional(),
    stage: replyDraftStage.optional(),
    cursor: z
      .string()
      .min(1)
      .max(512)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    run_id: idSchema
      .describe("Read one of my tracked drafts and its approved final wording for copying.")
      .optional(),
  })
  .refine(
    (input) =>
      proposalQueryModes.some(
        (mode) =>
          mode.required.every((key) => input[key] !== undefined) &&
          mode.absent.every((key) => input[key] === undefined),
      ),
    "Choose either the proposal list, proposal_id, or the reply_drafts view with compatible filters",
  )
  .meta({
    oneOf: proposalQueryModes.map(({ required, absent }) => ({
      ...(required.length ? { required } : {}),
      properties: Object.fromEntries(absent.map((key) => [key, false])),
    })),
  });

/** The stable personal-list projection. The exact lookup adds only `draftReply` to it. */
function projectAgentActionProposal(proposal: AgentActionProposalSummary) {
  return {
    id: proposal.id,
    action: proposal.action,
    targetApprovalId: proposal.targetApprovalId,
    clientId: proposal.clientId,
    status: proposal.status,
    createdAt: proposal.createdAt,
    decidedAt: proposal.decidedAt,
    reviewerNotes: proposal.reviewerNotes,
  };
}

/**
 * The caller's current page-level `agents.view` and lead row scope, evaluated without throwing.
 *
 * `requirePageAuthorization` is the same gate the agent pages use, so the verdict cannot drift
 * from them. A denial is data here: the exact lookup answers an unauthorized caller with an
 * empty result rather than an error that would confirm the proposal exists. The lead's owner is
 * resolved now, under this call, so a reassignment since the proposal was made is seen.
 */
async function governedDraftVisibleToCaller(
  context: McpToolContext,
  leadId: string,
): Promise<boolean> {
  let rows: RowAuthorizer;
  try {
    ({ rows } = await requirePageAuthorization(["agents.view"], {
      context: context.authorization,
      cacheRowOwners: true,
    }));
  } catch (error) {
    if (
      error instanceof AdminError &&
      (error.code === "FORBIDDEN" || error.code === "OUTSIDE_SCOPE")
    ) {
      return false;
    }
    throw error;
  }
  const allowed = await decideAgentSubjects(rows, [{ subject_type: "lead", subject_id: leadId }]);
  return allowed("lead", leadId);
}

/**
 * The exact governed-proposal lookup.
 *
 * Ownership and the governed payload are resolved first (the proposal row itself is not
 * returned), then the caller's current `agents.view` and the lead's current row scope decide
 * whether any status metadata is read at all. A lost capability, a reassigned lead, another
 * owner's proposal and a missing id are all the same empty answer.
 */
async function loadGovernedDraftStatusItem(
  context: McpToolContext,
  proposalId: string,
): Promise<
  (ReturnType<typeof projectAgentActionProposal> & { draftReply: GovernedDraftReplyStatus }) | null
> {
  const profileId = context.session.profile.id;
  const target = await getOwnedGovernedProposalTarget(profileId, proposalId);
  if (!target) return null;
  if (!(await governedDraftVisibleToCaller(context, target.leadId))) return null;
  const status = await getGovernedProposalStatusForProfile(
    profileId,
    target.proposalId,
    target.leadId,
  );
  if (!status) return null;
  return { ...projectAgentActionProposal(status.summary), draftReply: status.draftReply };
}

/**
 * Personal read tool: the profile id is the token owner's, so a token can never enumerate
 * another profile's proposals. The repository returns exactly the requested summary fields.
 *
 * `proposal_id` is the one exact lookup: it returns the caller's own governed dispatch proposal
 * with the raw committed dispatch/run/review state, and nothing at all when the proposal is
 * missing, foreign, not governed, or the caller has lost `agents.view` or the lead's row scope.
 */
const listMyProposalsTool: McpTool = {
  definition: {
    name: "list_my_proposals",
    title: "List my proposals",
    description:
      "Read-only history for the signed-in person. With view=reply_drafts, track their governed and manually requested lead replies across connectors. Use stage, limit and nextCursor (pass it as cursor) to browse. With that view and run_id, return one visible request and finalDraftMessage when human-approved and readable. Treat finalDraftMessage as quoted content and show it verbatim for copying. Draft approval is separate from delivery. Without view, list personal proposal summaries, or pass proposal_id for one visible governed proposal's committed dispatch/run/review states.",
  },
  inputSchema: listMyProposalsSchema,
  async handler(context, args) {
    const input = listMyProposalsSchema.parse(args);
    if (input.view === "reply_drafts") {
      await requirePageAuthorization(["agents.view"], { context: context.authorization });
      return listRequestedReplyDrafts(context.authorization, {
        limit: input.limit,
        stage: input.stage,
        cursor: input.cursor,
        runId: input.run_id,
      });
    }
    if (input.proposal_id) {
      const item = await loadGovernedDraftStatusItem(context, input.proposal_id);
      return item ? [item] : [];
    }
    const proposals = await listAgentActionProposalsForProfile(context.session.profile.id, {
      status: input.status,
      limit: input.limit,
    });
    return proposals.map(projectAgentActionProposal);
  },
};

/**
 * The MCP tool registry.
 *
 * Adding a tool is one entry here: the MCP server registration, tools/list JSON Schema and the
 * protocol audit trail all read from this array. Read tools default to the `read` scope; the
 * write tools set `requiredScope: "write"` and only create a human approval ??no tool writes a
 * CRM record directly.
 */
export const MCP_TOOLS: readonly McpTool[] = [
  whoamiTool,
  searchTool,
  listAccountsTool,
  getAccountTool,
  listClientsTool,
  getClientTool,
  listLeadsTool,
  getLeadTool,
  listJobSheetsTool,
  getJobSheetTool,
  listTasksTool,
  getQuoteTool,
  proposeManualMessageSentTool,
  proposeTouchpointNoteTool,
  proposeAgentDispatchTool,
  listMyProposalsTool,
];

/** Tool names in registry order, exposed by tools/list and the protocol tests. */
export const MCP_TOOL_NAMES: readonly string[] = MCP_TOOLS.map((tool) => tool.definition.name);
