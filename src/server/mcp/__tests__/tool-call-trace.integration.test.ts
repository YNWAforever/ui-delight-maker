import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ pool: null as Pool | null }));
vi.mock("@/server/db/neon.server", () => ({
  query: async <T>(sql: string, values: readonly unknown[] = []) =>
    (await holder.pool!.query(sql, [...values])).rows as T[],
  queryOne: async <T>(sql: string, values: readonly unknown[] = []) =>
    ((await holder.pool!.query(sql, [...values])).rows[0] ?? null) as T | null,
}));

import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { MCP_TOOL_ERROR_MESSAGES } from "@/lib/mcp/tools.server";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
import { createOAuthMcpAccess, type OAuthMcpConfig } from "@/server/mcp/oauth-access.server";
import type { McpProtocolDeps } from "@/server/mcp/protocol.server";
import { getProfileById } from "@/server/repositories/profiles";
import { handleMcpRequest, McpRateLimiter } from "../protocol.server";
import { recordMcpToolCallTrace } from "../tool-call-trace.server";
import { createMcpAccessToken, resolveMcpAccessToken, touchMcpAccessToken } from "../tokens.server";

const hasDatabase = Boolean(process.env.DATABASE_TEST_URL);
const OWNER = "t25-trace-owner";
const MANAGER = "t25-trace-manager";
const LEAD_ID = "25a00000-0000-4000-8000-000000000001";
const TARGET_APPROVAL_ID = "25a00000-0000-4000-8000-000000000002";
const SEARCH_CLIENT_ID = "25a00000-0000-4000-8000-000000000003";
const OAUTH_TOKEN = "oauth.access.trace.token";

/**
 * A seeded client the owner can see: the OAuth read searches for its unique name and must get the
 * real row back, so the audit trail is evidence of an authorized read rather than an empty query.
 */
const SEARCH_CLIENT_NAME = "T25 OAuth Scope Searchable Client";
const SEARCH_QUERY = "T25 OAuth Scope Searchable";

/**
 * A private argument used only by the personal-token search. It is deliberately different from
 * the seeded prefix so redaction is proven for a value that could never appear in a result.
 */
const PRIVATE_QUERY_MARKER = "canary-trace-never-stored";

/** Distinct OAuth client ids keep each assertion scoped to the call it describes. */
const OAUTH_CLIENT = "oauth-client-trace";
const OAUTH_CLIENT_READ = "oauth-client-read";
const OAUTH_CLIENT_DENIED = "oauth-client-denied";
const OAUTH_CLIENT_WRITE = "oauth-client-write";

const OAUTH_CONFIG: OAuthMcpConfig = {
  issuer: "https://auth.example.test",
  resource: "https://clientops.example.com/api/mcp",
  baseUrl: "https://clientops.example.com",
};

type McpCallRow = {
  id: string;
  token_id: string | null;
  credential_kind: string;
  oauth_client_id: string | null;
  profile_id: string | null;
  tool: string;
  status: string;
  error_code: string | null;
  duration_ms: number | null;
};

type TraceRow = {
  id: string;
  mcp_tool_call_id: string | null;
  agent_run_id: string | null;
  source: string;
  tool_name: string;
  status: string;
  error_code: string | null;
  args_digest: string | null;
  args_keys: string[] | null;
  target_ids: string[] | null;
  input_params: unknown;
  output_result: unknown;
};

type OAuthClaims = { profileId: string; clientId: string | null };

/**
 * The real protocol deps: the personal token store, the real OAuth resolver with only the
 * signature-verification seam replaced by verified claims, the real authorization context and the
 * real audit/trace writer. Nothing in the call path is faked except the claims themselves.
 */
function protocolDeps(
  options: { touchToken?: (tokenId: string) => Promise<unknown>; oauth?: OAuthClaims } = {},
): McpProtocolDeps {
  const claims = options.oauth;
  const oauthAccess = claims
    ? createOAuthMcpAccess(OAUTH_CONFIG, { verify: async () => claims })
    : null;
  return {
    async resolveToken(rawToken: string) {
      const token = await resolveMcpAccessToken(rawToken);
      if (!token) return null;
      const profile = await getProfileById(token.profileId);
      if (!profile || profile.status !== "active") return null;
      return { token, authorization: await loadAuthorizationForProfile(profile) };
    },
    ...(oauthAccess ? { resolveOAuthToken: oauthAccess.resolveOAuthToken } : {}),
    touchToken: options.touchToken ?? touchMcpAccessToken,
    recordToolCall: recordMcpToolCallTrace,
    rateLimiter: new McpRateLimiter({ max: 1_000 }),
    preAuthRateLimiter: new McpRateLimiter({ max: 1_000 }),
  };
}

async function callTool(
  deps: McpProtocolDeps,
  name: string,
  args: Record<string, unknown>,
  token = OAUTH_TOKEN,
): Promise<Response> {
  return handleMcpRequest(
    new Request("https://clientops.example.com/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    deps,
  );
}

/** Tool failures are MCP results on a 200 response; this reads either shape. */
async function toolResult(response: Response): Promise<{ isError: boolean; text: string }> {
  const body = (await response.json()) as {
    result?: { content?: Array<{ type: string; text: string }>; isError?: boolean };
  };
  return {
    isError: body.result?.isError === true,
    text: body.result?.content?.[0]?.text ?? "",
  };
}

async function mcpCallsForPersonalToken(tokenId: string): Promise<McpCallRow[]> {
  const rows = await holder.pool!.query<McpCallRow>(
    "select * from mcp_tool_calls where token_id=$1 order by created_at asc",
    [tokenId],
  );
  return rows.rows;
}

async function oauthMcpCall(
  profileId: string,
  tool: string,
  clientId: string | null,
): Promise<McpCallRow> {
  const rows = await holder.pool!.query<McpCallRow>(
    `select * from mcp_tool_calls
     where profile_id=$1
       and tool=$2
       and credential_kind='oauth'
       and oauth_client_id is not distinct from $3`,
    [profileId, tool, clientId],
  );
  expect(rows.rows).toHaveLength(1);
  return rows.rows[0];
}

async function tracesFor(mcpCallId: string): Promise<TraceRow[]> {
  const rows = await holder.pool!.query<TraceRow>(
    "select * from agent_tool_calls where mcp_tool_call_id=$1",
    [mcpCallId],
  );
  return rows.rows;
}

/**
 * End-to-end evidence for roadmap B1 plus OAuth credential attribution: real routed MCP calls
 * (personal `fmcp_…` bearer tokens and OAuth access tokens) produce one `mcp_tool_calls` audit row
 * and one linked `agent_tool_calls` trace row, with credential kind, acting profile, outcome and a
 * 64-hex argument digest — never raw arguments.
 */
describe("unified agent tool-call trace on isolated PostgreSQL", () => {
  beforeAll(async () => {
    if (!hasDatabase) return;
    holder.pool = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    await runClientOpsMigrations(
      holder.pool,
      await Promise.all(
        CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
          path,
          sql: await readFile(path, "utf8"),
        })),
      ),
    );
    await holder.pool.query(
      "delete from agent_tool_calls where mcp_tool_call_id in (select id from mcp_tool_calls where profile_id like 't25-%')",
    );
    await holder.pool.query("delete from mcp_tool_calls where profile_id like 't25-%'");
    await holder.pool.query("delete from mcp_access_tokens where profile_id like 't25-%'");
    await holder.pool.query("delete from leads where id=$1", [LEAD_ID]);
    await holder.pool.query("delete from clients where id=$1", [SEARCH_CLIENT_ID]);
    await holder.pool.query(
      `insert into profiles(id,email,name,role,status)
       values ($1,$2,'T25 Trace Owner','sales','active')
       on conflict(id) do update set status = excluded.status`,
      [OWNER, `${OWNER}@example.test`],
    );
    await holder.pool.query(
      `insert into profiles(id,email,name,role,status)
       values ($1,$2,'T25 Trace Manager','manager','active')
       on conflict(id) do update set status = excluded.status`,
      [MANAGER, `${MANAGER}@example.test`],
    );
    // Owned by the sales profile: the manager token has no direct reports, so this lead is
    // outside its row scope and must be refused.
    await holder.pool.query(
      `insert into leads(id,company_name,status,assigned_to)
       values ($1,'T25 OAuth scoped lead','new',$2)
       on conflict(id) do update set assigned_to = excluded.assigned_to`,
      [LEAD_ID, OWNER],
    );
    // Owned by the sales profile and visible to it; the workspace search returns this row.
    await holder.pool.query(
      `insert into clients(id,company_name,account_owner)
       values ($1,$2,$3)
       on conflict(id) do update set
         company_name = excluded.company_name, account_owner = excluded.account_owner`,
      [SEARCH_CLIENT_ID, SEARCH_CLIENT_NAME, OWNER],
    );
  }, 60_000);

  afterAll(async () => {
    if (holder.pool) {
      await holder.pool.query(
        "delete from agent_tool_calls where mcp_tool_call_id in (select id from mcp_tool_calls where profile_id like 't25-%')",
      );
      await holder.pool.query("delete from mcp_tool_calls where profile_id like 't25-%'");
      await holder.pool.query("delete from mcp_access_tokens where profile_id like 't25-%'");
      await holder.pool.query("delete from leads where id=$1", [LEAD_ID]);
      await holder.pool.query("delete from clients where id=$1", [SEARCH_CLIENT_ID]);
      await holder.pool.query("delete from profiles where id like 't25-%'");
    }
    await holder.pool?.end();
    holder.pool = null;
  });

  it.runIf(hasDatabase)("registers the trace and credential-attribution migrations", () => {
    expect(CLIENTOPS_MIGRATION_PATHS).toContain("neon/migrations/031_agent_tool_call_trace.sql");
    expect(CLIENTOPS_MIGRATION_PATHS).toContain(
      "neon/migrations/034_mcp_credential_attribution.sql",
    );
  });

  it.runIf(hasDatabase)(
    "writes one linked trace row per personal-token MCP call with digest evidence and no raw arguments",
    async () => {
      const created = await createMcpAccessToken({
        profileId: OWNER,
        name: "Trace laptop",
        expiresInDays: 30,
      });
      const touchToken = vi.fn(touchMcpAccessToken);

      const response = await callTool(
        protocolDeps({ touchToken }),
        "search",
        { query: PRIVATE_QUERY_MARKER },
        created.token,
      );
      expect(response.status).toBe(200);

      const mcpCalls = await mcpCallsForPersonalToken(created.id);
      expect(mcpCalls).toHaveLength(1);
      const mcpCall = mcpCalls[0];
      expect(mcpCall).toMatchObject({
        profile_id: OWNER,
        tool: "search",
        status: "ok",
        error_code: null,
        credential_kind: "personal",
        token_id: created.id,
        oauth_client_id: null,
      });
      // The personal credential keeps its foreign key to a live token row.
      const liveToken = await holder.pool!.query("select id from mcp_access_tokens where id=$1", [
        mcpCall.token_id,
      ]);
      expect(liveToken.rowCount).toBe(1);
      // Only a personal credential is touched; an OAuth call has no token row to touch.
      expect(touchToken).toHaveBeenCalledTimes(1);
      expect(touchToken).toHaveBeenCalledWith(created.id);

      const traces = await tracesFor(mcpCall.id);
      expect(traces).toHaveLength(1);
      const trace = traces[0];
      expect(trace.agent_run_id).toBeNull();
      expect(trace.tool_name).toBe("search");
      expect(trace.source).toBe("mcp");
      expect(trace.status).toBe(mcpCall.status);
      expect(trace.args_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(trace.args_keys).toContain("query");
      // The argument columns exist from migration 001 but the trace writer never populates them.
      expect(trace.input_params).toBeNull();
      expect(trace.output_result).toBeNull();

      const traceText = JSON.stringify(trace);
      expect(traceText).not.toContain(PRIVATE_QUERY_MARKER);
    },
  );

  it.runIf(hasDatabase)(
    "audits an OAuth whoami with the verified client id and no personal token link",
    async () => {
      const touchToken = vi.fn(touchMcpAccessToken);
      const response = await callTool(
        protocolDeps({ oauth: { profileId: OWNER, clientId: OAUTH_CLIENT }, touchToken }),
        "whoami",
        {},
      );
      expect(response.status).toBe(200);

      const { isError, text } = await toolResult(response);
      expect(isError).toBe(false);
      const payload = JSON.parse(text) as {
        profile: { id: string };
        token: Record<string, unknown>;
      };
      // The acting profile is the verified `sub`, never a caller-supplied tool argument.
      expect(payload.profile.id).toBe(OWNER);
      expect(payload.token).toMatchObject({
        kind: "oauth",
        id: `oauth:${OAUTH_CLIENT}`,
        name: "OAuth client",
        prefix: null,
        scopes: ["read"],
      });
      expect(touchToken).not.toHaveBeenCalled();

      const mcpCall = await oauthMcpCall(OWNER, "whoami", OAUTH_CLIENT);
      expect(mcpCall).toMatchObject({
        profile_id: OWNER,
        tool: "whoami",
        status: "ok",
        error_code: null,
        credential_kind: "oauth",
        token_id: null,
        oauth_client_id: OAUTH_CLIENT,
      });
      expect(mcpCall.duration_ms).toBeGreaterThanOrEqual(0);

      const traces = await tracesFor(mcpCall.id);
      expect(traces).toHaveLength(1);
      expect(traces[0]).toMatchObject({
        source: "mcp",
        tool_name: "whoami",
        status: "ok",
        error_code: null,
        agent_run_id: null,
        input_params: null,
        output_result: null,
      });
      expect(traces[0].args_digest).toMatch(/^[0-9a-f]{64}$/);
    },
  );

  it.runIf(hasDatabase)(
    "audits a scoped OAuth CRM read that returns the owned row with a redacted argument digest",
    async () => {
      const touchToken = vi.fn(touchMcpAccessToken);
      const response = await callTool(
        protocolDeps({ oauth: { profileId: OWNER, clientId: OAUTH_CLIENT_READ }, touchToken }),
        "search",
        { query: SEARCH_QUERY },
      );
      expect(response.status).toBe(200);
      const { isError, text } = await toolResult(response);
      expect(isError).toBe(false);
      // The scoped read must actually find the client this profile owns, not merely succeed empty.
      const results = JSON.parse(text) as Array<{ id: string; type: string; title: string }>;
      expect(results).toContainEqual(
        expect.objectContaining({
          id: SEARCH_CLIENT_ID,
          type: "Client",
          title: SEARCH_CLIENT_NAME,
        }),
      );

      const mcpCall = await oauthMcpCall(OWNER, "search", OAUTH_CLIENT_READ);
      expect(mcpCall).toMatchObject({
        credential_kind: "oauth",
        token_id: null,
        oauth_client_id: OAUTH_CLIENT_READ,
        status: "ok",
      });
      expect(touchToken).not.toHaveBeenCalled();

      const traces = await tracesFor(mcpCall.id);
      expect(traces).toHaveLength(1);
      const trace = traces[0];
      expect(trace.args_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(trace.args_keys).toContain("query");
      expect(trace.status).toBe("ok");
      expect(JSON.stringify(trace)).not.toContain(SEARCH_QUERY);
    },
  );

  it.runIf(hasDatabase)(
    "denies an OAuth read outside the token owner's row scope and audits the refusal",
    async () => {
      const touchToken = vi.fn(touchMcpAccessToken);
      const response = await callTool(
        protocolDeps({ oauth: { profileId: MANAGER, clientId: OAUTH_CLIENT_DENIED }, touchToken }),
        "get_lead",
        { id: LEAD_ID },
      );
      expect(response.status).toBe(200);

      const { isError, text } = await toolResult(response);
      expect(isError).toBe(true);
      expect(text).toBe(MCP_TOOL_ERROR_MESSAGES.forbidden);
      expect(text).not.toMatch(/lead|scope|profile/i);
      expect(touchToken).not.toHaveBeenCalled();

      const mcpCall = await oauthMcpCall(MANAGER, "get_lead", OAUTH_CLIENT_DENIED);
      expect(mcpCall).toMatchObject({
        profile_id: MANAGER,
        tool: "get_lead",
        status: "error",
        error_code: "forbidden",
        credential_kind: "oauth",
        token_id: null,
        oauth_client_id: OAUTH_CLIENT_DENIED,
      });

      const traces = await tracesFor(mcpCall.id);
      expect(traces).toHaveLength(1);
      expect(traces[0]).toMatchObject({
        source: "mcp",
        tool_name: "get_lead",
        status: "error",
        error_code: "forbidden",
      });
      expect(traces[0].args_keys).toContain("id");
      // Only the uuid target is retained; the raw arguments are never stored.
      expect(traces[0].target_ids).toContain(LEAD_ID);
    },
  );

  it.runIf(hasDatabase)(
    "refuses a governed write from a read-only OAuth session and audits it as forbidden",
    async () => {
      const touchToken = vi.fn(touchMcpAccessToken);
      const response = await callTool(
        protocolDeps({ oauth: { profileId: OWNER, clientId: OAUTH_CLIENT_WRITE }, touchToken }),
        "propose_manual_message_sent",
        {
          approval_id: TARGET_APPROVAL_ID,
          reference: "WA-oauth-0001",
          idempotency_key: "oauth-idem-0001",
        },
      );
      expect(response.status).toBe(200);

      const { isError, text } = await toolResult(response);
      expect(isError).toBe(true);
      expect(text).toBe(MCP_TOOL_ERROR_MESSAGES.forbidden);
      expect(touchToken).not.toHaveBeenCalled();

      const mcpCall = await oauthMcpCall(OWNER, "propose_manual_message_sent", OAUTH_CLIENT_WRITE);
      expect(mcpCall).toMatchObject({
        status: "error",
        error_code: "forbidden",
        credential_kind: "oauth",
        token_id: null,
        oauth_client_id: OAUTH_CLIENT_WRITE,
      });
      const traces = await tracesFor(mcpCall.id);
      expect(traces).toHaveLength(1);
      expect(traces[0]).toMatchObject({ status: "error", error_code: "forbidden" });
    },
  );

  it.runIf(hasDatabase)(
    "records a null OAuth client id when the verified claims carry none",
    async () => {
      const touchToken = vi.fn(touchMcpAccessToken);
      const response = await callTool(
        protocolDeps({ oauth: { profileId: OWNER, clientId: null }, touchToken }),
        "whoami",
        {},
      );
      expect(response.status).toBe(200);

      const { isError, text } = await toolResult(response);
      expect(isError).toBe(false);
      const payload = JSON.parse(text) as { token: Record<string, unknown> };
      // The display id falls back to the acting profile, never to a fabricated client id.
      expect(payload.token).toMatchObject({
        kind: "oauth",
        id: `oauth:${OWNER}`,
        prefix: null,
      });

      const mcpCall = await oauthMcpCall(OWNER, "whoami", null);
      expect(mcpCall).toMatchObject({
        credential_kind: "oauth",
        oauth_client_id: null,
        token_id: null,
        status: "ok",
      });
      expect(touchToken).not.toHaveBeenCalled();
    },
  );

  it.runIf(hasDatabase)(
    "retires a personal token without losing the audit row's credential kind",
    async () => {
      const created = await createMcpAccessToken({
        profileId: OWNER,
        name: "Trace retirement",
        expiresInDays: 30,
      });
      const touchToken = vi.fn(touchMcpAccessToken);
      const response = await callTool(protocolDeps({ touchToken }), "whoami", {}, created.token);
      expect(response.status).toBe(200);

      const [mcpCall] = await mcpCallsForPersonalToken(created.id);
      expect(mcpCall).toMatchObject({ credential_kind: "personal", token_id: created.id });
      const liveToken = await holder.pool!.query("select id from mcp_access_tokens where id=$1", [
        created.id,
      ]);
      expect(liveToken.rowCount).toBe(1);
      expect(touchToken).toHaveBeenCalledWith(created.id);

      await holder.pool!.query("delete from mcp_access_tokens where id=$1", [created.id]);

      const retired = await holder.pool!.query<Pick<McpCallRow, "credential_kind" | "token_id">>(
        "select credential_kind, token_id from mcp_tool_calls where id=$1",
        [mcpCall.id],
      );
      // The FK clears on token deletion; the credential kind is evidence and must survive.
      expect(retired.rows[0]).toEqual({ credential_kind: "personal", token_id: null });
      expect(await tracesFor(mcpCall.id)).toHaveLength(1);
    },
  );

  it.runIf(hasDatabase)("keeps agent_tool_calls server-only with RLS enabled", async () => {
    const table = (
      await holder.pool!.query(
        "select relrowsecurity from pg_class where relname = 'agent_tool_calls' and relkind = 'r'",
      )
    ).rows[0];
    expect(table.relrowsecurity).toBe(true);

    const policies = (
      await holder.pool!.query(
        "select tablename from pg_policies where tablename = 'agent_tool_calls'",
      )
    ).rows;
    expect(policies).toEqual([]);
  });
});
