import { createHash, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { toolArgumentDigest } from "@/lib/tool-call-digest";
import { clientSessionMoves, type ClientSessionResult } from "@/lib/client-sessions";
import { mcpToolsForContext, type McpToolContext } from "@/lib/mcp/tools.server";
import { reviewCampaignBrief } from "@/server/commands/campaign-brief.server";
import { prepareLeadDraft, reviewLeadDraft } from "@/server/commands/lead-draft.server";
import { openReviewGuard } from "@/server/commands/review-guard.server";
import * as database from "@/server/db/neon.server";
import * as access from "../lead-draft-access.server";
import { CALLBACK_RESOURCE } from "../callback-oauth.server";
import { createMcpServer, handleMcpRequest, type McpToolCallRecord } from "../protocol.server";
import {
  binding,
  clientSessionActors,
  clientSessionPool,
  readOnlySession,
  sessionTestTransaction,
} from "./client-session-fixture";

const session = "get_client_session";
const daily = "get_daily_sales_briefing";
const clientId = "disposable-session-reader";
const lookup = { move: "find", selector: "Disposable webinar" };
const facts = {
  title: "Winter webinar",
  objective: "Registrations",
  audience: "Subscribers",
  deliverables: "Email and WhatsApp invitations",
  timeline: "January",
  kpis: "Attendance",
  budget: "Unknown",
  email_subject: "Webinar invitation",
  email_body: "Please register for our January webinar.",
  whatsapp_message: "Join our January webinar.",
  reminders: "One",
  registration_plan: "Form",
  attendance_plan: "Check in",
  open_questions: "Date",
};

describe.runIf(!!process.env.DATABASE_TEST_URL)("client sessions over MCP", () => {
  let pool: Pool, db: PoolClient, actors: Awaited<ReturnType<typeof clientSessionActors>>;
  let ctx: McpToolContext;
  const clients: Client[] = [];
  beforeAll(async () => {
    pool = await clientSessionPool(true);
  }, 60000);
  beforeEach(async () => {
    db = await sessionTestTransaction(pool);
    actors = await clientSessionActors(db);
    vi.stubEnv("CLIENTOPS_LEAD_DRAFT_CLIENT", createHash("sha256").update(clientId).digest("hex"));
    vi.stubEnv("CLIENTOPS_GUIDED_CLIENT_SESSIONS", "true");
    vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
    ctx = {
      authorization: actors.sales,
      session: actors.sales.session,
      credential: { kind: "oauth", clientId },
      tokenName: "local",
      scopes: ["read"],
    };
  });
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await db.query("rollback");
    db.release();
  });
  afterAll(async () => {
    await pool?.end();
  });

  async function connect(context = ctx) {
    const server = createMcpServer(context);
    const client = new Client({ name: "local-sales", version: "1" });
    clients.push(client);
    const [left, right] = InMemoryTransport.createLinkedPair();
    await server.connect(left);
    await client.connect(right);
    return client;
  }

  async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
    const reply = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
    expect(reply.isError, name).not.toBe(true);
    const first = reply.content[0];
    if (first.type !== "text") throw Error("Expected a text result");
    return JSON.parse(first.text);
  }

  function read(client: Client, args: Record<string, unknown>): Promise<ClientSessionResult> {
    return readOnlySession(db, () => call(client, session, args));
  }

  async function refused(client: Client, name = session, args: Record<string, unknown> = lookup) {
    const reply = await client.callTool({ name, arguments: args });
    expect(reply.isError, name).toBe(true);
  }

  it("publishes the eight read moves, coordinated instructions and a guarded specialist", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const tool = tools.find((entry) => entry.name === session);
    expect(tool).toMatchObject({
      title: expect.stringMatching(/client session/i),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: { properties: { move: { enum: [...clientSessionMoves] } } },
    });
    expect(mcpToolsForContext(ctx).find((t) => t.definition.name === session)?.oauthReadOnly).toBe(
      "clientSession",
    );
    const description = tool!.description!;
    for (const move of clientSessionMoves)
      expect(description).toMatch(new RegExp("\\b" + move + "\\b"));
    expect(description).toMatch(/whoami.*original.*Sales.*OAuth/i);
    expect(description).toMatch(/named_client.*mismatch.*numbered list/i);
    expect(description).toMatch(/never display.*references.*tokens.*guards.*user-entered labels/i);
    expect(description).toMatch(/keep.*review_guard.*replace_review_id/i);
    expect(description).toMatch(
      /approval_quote_number.*only business field.*exact returned review_guard/i,
    );
    expect(description).toMatch(
      /after successful preparation.*get_client_session.*move:"recheck".*existing continuation.*matching pending review.*expectation\.review_id.*match.*review_id.*withhold the link.*fresh continuation.*expectation.*show the single returned link.*move:"verify"/i,
    );
    expect(description).toMatch(
      /expected_review_id.*and.*expected_version.*both.*callback outcome.*require.*review ID.*browser receipt/i,
    );
    expect(description).toMatch(
      /expected_review_id.*expected_version.*receipt.*status:"verified"/i,
    );
    expect(description).toMatch(/only the returned next step.*same work.*wait/i);
    expect(description).toMatch(/absent.*fresh selection.*earlier schema.*refresh/i);
    expect(
      tools.find((t) => t.name === "prepare_campaign_brief")?.inputSchema.properties,
    ).toHaveProperty("review_guard");
    expect(tools.map((t) => t.name)).not.toContain("write_client_session");
    await refused(client, "write_client_session");
    await refused(client, session, { ...lookup, call: { name: "prepare_campaign_brief" } });
  });

  it("keeps the returned guard and recheck in every advertised approval preparation instruction", async () => {
    for (const flag of [
      "QUOTATION_QUOTE_PILOT",
      "GUIDED_QUOTE_DECISIONS",
      "GUIDED_APPROVAL_SUBMISSION",
      "RENEWAL_PLANNER",
      "RENEWAL_DRAFTS",
    ])
      vi.stubEnv("CLIENTOPS_" + flag, "true");
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", (await actors.actor("manager")).actor.profileId);
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_SIGNER", "ab".repeat(32));
    const client = await connect();
    const { tools } = await client.listTools();
    for (const name of [daily, "prepare_quotation_draft", "list_my_renewal_drafts"]) {
      const description = tools.find((tool) => tool.name === name)?.description;
      expect(description, name).toMatch(
        /approval_quote_number.*only business field.*client session.*exact returned review_guard.*recheck.*approval_review_url/i,
      );
    }
  });

  it("removes only the session when disabled and rejects a previously listed call", async () => {
    const client = await connect();
    const enabled = (await client.listTools()).tools;
    expect(enabled.map((tool) => tool.name)).toContain(session);
    vi.stubEnv("CLIENTOPS_GUIDED_CLIENT_SESSIONS", "false");
    const disabled = await connect();
    const { tools } = await disabled.listTools();
    expect(tools).toEqual(enabled.filter((tool) => tool.name !== session));
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([daily, "get_client_360", "prepare_campaign_brief"]),
    );
    expect(tools.find((t) => t.name === daily)?.inputSchema.properties).toMatchObject({
      view: { enum: expect.arrayContaining(["guide"]) },
    });
    await refused(disabled);
    await refused(client);
  });

  it("rechecks the original Sales connection even if the client cached its catalogue", async () => {
    const client = await connect();
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(session);
    vi.stubEnv(
      "CLIENTOPS_LEAD_DRAFT_CLIENT",
      createHash("sha256").update("different").digest("hex"),
    );
    await refused(client);
    const fresh = await connect();
    expect((await fresh.listTools()).tools.map((tool) => tool.name)).not.toContain(session);
    await refused(fresh);
  });

  it("excludes other connections, scopes, owners, roles and revoked capabilities from list and call", async () => {
    const { owner, sales, other, restricted } = actors;
    const contexts: McpToolContext[] = [
      { ...ctx, credential: { kind: "personal", tokenId: randomUUID() } },
      { ...ctx, credential: { kind: "oauth", clientId: "other" } },
      { ...ctx, scopes: ["write"] },
      { ...ctx, authorization: other, session: other.session },
      { ...ctx, session: other.session },
      {
        ...ctx,
        callbackGrant: {
          owner,
          clientId,
          resource: CALLBACK_RESOURCE,
          binding,
          expiresAt: Date.now() + 60000,
          check: async () => true,
        },
      },
    ];
    for (const capability of ["agents.run", "leads.view", "leads.create"] as const) {
      contexts.push({
        ...ctx,
        authorization: {
          ...sales,
          overrides: [
            {
              profileId: owner,
              capability,
              effect: "deny",
              resourceType: null,
              resourceId: null,
              departmentId: null,
              teamId: null,
              expiresAt: null,
              revokedAt: null,
            },
          ],
        },
      });
    }
    for (const context of contexts) {
      const client = await connect(context);
      expect((await client.listTools()).tools.map((t) => t.name)).not.toContain(session);
      await refused(client);
    }
    vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", restricted.actor.profileId);
    const accounting = await connect({
      ...ctx,
      authorization: restricted,
      session: restricted.session,
    });
    expect((await accounting.listTools()).tools.map((t) => t.name)).not.toContain(session);
    await refused(accounting);
  });

  it.each(["NATIVE_CUTOVER", "SALES_PILOT", "SALES_ACTIONS", "LEAD_DRAFTS"])(
    "rechecks %s for discovery and execution",
    async (flag) => {
      const before = await connect();
      vi.stubEnv("CLIENTOPS_" + flag, "false");
      const after = await connect();
      expect((await after.listTools()).tools.map((t) => t.name)).not.toContain(session);
      await refused(after);
      await refused(before);
    },
  );

  it("requires fresh consent and an active database owner even on an open connection", async () => {
    const client = await connect();
    vi.mocked(access.leadConsent).mockResolvedValueOnce("");
    expect(await read(client, lookup)).toMatchObject({
      status: "unavailable",
      choices: [],
      step: null,
    });
    await db.query("update profiles set role='accounting' where id=$1", [actors.owner]);
    expect(await read(client, lookup)).toMatchObject({
      status: "unavailable",
      choices: [],
      step: null,
    });
  });

  async function httpCall(
    name: string,
    args: Record<string, unknown>,
    records?: McpToolCallRecord[],
  ) {
    const { authorization } = ctx;
    const response = await handleMcpRequest(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: { authorization: "Bearer disposable", "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args, timeout: 20000 },
        }),
      }),
      {
        recordToolCall: async (record) => records?.push(record),
        resolveToken: async () => null,
        resolveOAuthToken: async () => ({
          authorization,
          token: {
            credential: ctx.credential,
            tokenName: ctx.tokenName,
            scopes: ctx.scopes,
            profileId: actors.owner,
          },
        }),
      },
    );
    expect(response.status).toBe(200);
    return (await response.json()).result;
  }

  it("keeps session arguments out of the protocol audit for lookup and verification", async () => {
    const records: McpToolCallRecord[] = [];
    await db.query("insert into accounts(id,name,account_owner) values($1,$2,$3)", [
      randomUUID(),
      lookup.selector,
      actors.owner,
    ]);
    const found = await readOnlySession(db, () => httpCall(session, lookup, records));
    const { continuation } = JSON.parse(found.content[0].text);
    expect(continuation).toEqual(expect.any(String));
    const reviewId = randomUUID();
    const verify = { move: "verify", continuation, expected_review_id: reviewId };
    const result = await readOnlySession(db, () => httpCall(session, verify, records));
    expect(result.isError).not.toBe(true);
    expect(records).toHaveLength(2);
    for (const value of [reviewId, lookup.selector, continuation])
      expect(JSON.stringify(records)).not.toContain(value);
    for (const record of records) {
      expect(record).toMatchObject({
        profileId: actors.owner,
        tool: session,
        status: "ok",
        errorCode: null,
        argsDigest: toolArgumentDigest("mcp", session, {}).sha256,
        argsKeys: [],
        targetIds: [],
      });
      expect(record.durationMs).toBeGreaterThanOrEqual(0);
    }
  });

  it("reserves 20s for the registered read and returns no partial data on the inner deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timers = vi.spyOn(globalThis, "setTimeout");
    expect((await httpCall("whoami", {})).isError).not.toBe(true);
    expect(timers).toHaveBeenCalledWith(expect.any(Function), 5000);
    expect(timers).not.toHaveBeenCalledWith(expect.any(Function), 20000);
    timers.mockClear();
    vi.mocked(database.transaction).mockImplementationOnce(() => new Promise<never>(() => {}));
    const pending = httpCall(session, lookup);
    await vi.advanceTimersByTimeAsync(19000);
    const result = await pending;
    expect(timers).toHaveBeenCalledWith(expect.any(Function), 20000);
    expect(result.isError).not.toBe(true);
    const data = JSON.parse(result.content[0].text);
    expect(data).toMatchObject({
      read_only: true,
      status: "incomplete",
      choices: [],
      focus: null,
      step: null,
    });
    expect(data).not.toHaveProperty("counts");
    expect(data).not.toHaveProperty("evidence");
    timers.mockClear();
    vi.stubEnv("CLIENTOPS_GUIDED_CLIENT_SESSIONS", "false");
    expect((await httpCall(session, lookup)).isError).toBe(true);
    expect(timers).not.toHaveBeenCalledWith(expect.any(Function), 20000);
  });

  const rows = async (sql: string) => (await db.query(sql, [actors.owner])).rows;
  const reviews = () =>
    rows(
      "select id,state,expires_at from sales_campaign_brief_reviews where owner_id=$1 order by state",
    );

  async function findAndSelect(client: Client) {
    const { owner } = actors;
    const company = "Disposable webinar studio";
    const draft = await prepareLeadDraft(owner, {
      company,
      source: "email",
      enquiry: "Private webinar",
      next_step: "Agree the invitation plan",
    });
    const lead = await reviewLeadDraft(owner, draft.review_id, "save");
    // A second, unrelated scope makes Sales choose the private enquiry by name.
    await db.query("insert into accounts(id,name,account_owner) values($1,$2,$3)", [
      randomUUID(),
      company,
      owner,
    ]);
    const guide = await readOnlySession(db, () => call(client, daily, { view: "guide" }));
    expect(guide).toMatchObject({ status: "ok", sales_total: 0, items: [] });
    const start = performance.now();
    const list = await read(client, lookup);
    const elapsed = performance.now() - start;
    console.info("Local MCP session find", Math.round(elapsed), "ms");
    expect(elapsed).toBeLessThan(20000);
    expect(list.status).toBe("choose");
    const position =
      list.choices.findIndex((c) => c.kind === "lead_draft" && c.title === company) + 1;
    expect(position).toBeGreaterThan(0);
    const focus = await read(client, { move: "select", position, continuation: list.continuation });
    expect(focus.status).toBe("focused");
    expect(focus.focus?.kind).toBe("lead_draft");
    const prepare = focus.step?.call;
    if (prepare?.name !== "prepare_campaign_brief") throw Error("Expected campaign brief offer");
    expect(prepare.arguments.lead_receipt).toBe(lead.receipt);
    expect(typeof prepare.arguments.review_guard).toBe("string");
    expect(await reviews()).toEqual([]);
    return { focus, name: prepare.name, args: { ...prepare.arguments, ...facts } };
  }

  it("saves one private brief outside the guide, verifies it by receipt and stops at the same-brief quotation offer", async () => {
    const client = await connect();
    expect(await call(client, "whoami")).toMatchObject({
      profile: { id: actors.owner, role: "sales", status: "active" },
      token: { kind: "oauth", scopes: ["read"] },
    });
    const start = performance.now();
    const { focus, name, args } = await findAndSelect(client);
    const prepared = await call(client, name, args);
    expect(prepared.status).toBe("awaiting_browser");
    const pending = await read(client, { move: "recheck", continuation: focus.continuation });
    expect(pending.step?.link?.label).toBe("Review campaign brief");
    expect(pending.step?.link?.expires_at).toBe(prepared.expires_at);
    expect(pending.step?.link?.url === prepared.review_url).toBe(true);
    expect(pending.step?.expectation?.review_id).toBe(prepared.review_id);
    const saved = await reviewCampaignBrief(actors.owner, prepared.review_id, "save");
    expect(saved.receipt).toBeTruthy();
    const verify = {
      move: "verify",
      continuation: pending.continuation,
      expected_review_id: pending.step!.expectation!.review_id,
      receipt: saved.receipt,
    };
    const wrong = await read(client, { ...verify, receipt: randomUUID() });
    expect(wrong.status).toBe("unverified");
    expect(wrong.step).toBeNull();
    const next = await read(client, verify);
    expect(next.status).toBe("verified");
    expect(next.focus).toMatchObject({ kind: "brief", title: facts.title });
    expect(next.evidence).toMatchObject({ receipt: saved.receipt, resulting_stage: "saved" });
    expect(next.step?.call?.name).toBe("prepare_quotation_draft");
    expect(next.step?.call?.arguments.campaign_receipt).toBe(saved.receipt);
    const briefs = await rows(
      "select id,review_id,receipt_id from sales_campaign_briefs where owner_id=$1",
    );
    expect(briefs).toEqual([
      { id: expect.any(String), review_id: prepared.review_id, receipt_id: saved.receipt },
    ]);
    expect(
      openReviewGuard(
        { ...access.leadConfig()!, consent: binding },
        String(next.step!.call!.arguments.review_guard),
      ),
    ).toMatchObject({
      parentKind: "campaign_brief",
      parentId: briefs[0].id,
      expectedReviewId: null,
      step: next.step!.key,
    });
    expect(
      await rows(
        "select id from command_receipts where actor_id=$1 and scope='sales.campaign.brief'",
      ),
    ).toEqual([{ id: saved.receipt }]);
    expect(await rows("select id from sales_quotation_reviews where owner_id=$1")).toEqual([]);
    expect(await rows("select id from sales_quotation_drafts where owner_id=$1")).toEqual([]);
    expect(await rows("select id from quotes where created_by=$1")).toEqual([]);
    console.info(
      "Local MCP brief rehearsal (all turns and checks)",
      Math.round(performance.now() - start),
      "ms",
    );
  });

  it("recovers a lost committed response and requires the exact current review for a changed fact", async () => {
    const client = await connect();
    const { name, args } = await findAndSelect(client);
    const actorsToRemove = [
      actors.owner,
      actors.other.actor.profileId,
      actors.restricted.actor.profileId,
    ];
    try {
      // Commit the first preparation, then discard its response. All later attempts roll back.
      vi.mocked(database.transaction).mockImplementationOnce(async (work) => {
        const value = await work(db);
        await db.query("commit");
        await db.query("begin isolation level repeatable read");
        return value;
      });
      await client.callTool({ name, arguments: args });
      const original = (
        await pool.query(
          "select id,state,expires_at from sales_campaign_brief_reviews where owner_id=$1",
          [actors.owner],
        )
      ).rows;
      expect(original).toEqual([
        { id: expect.any(String), state: "pending", expires_at: expect.any(Date) },
      ]);
      const retry = await call(client, name, args);
      expect(retry.review_id).toBe(original[0].id);
      expect(new URL(retry.review_url).search).toBe("?id=" + original[0].id);
      expect(retry.expires_at).toBe(original[0].expires_at.toISOString());
      expect(await reviews()).toEqual(original);
      const changed = { ...args, audience: "New subscribers" };
      for (const attempt of [changed, { ...changed, replace_review_id: randomUUID() }]) {
        const result = await call(client, name, attempt);
        expect(result.status).toBe("conflict");
        expect(result).not.toHaveProperty("review_url");
        expect(await reviews()).toEqual(original);
      }
      const replacement = await call(client, name, {
        ...changed,
        replace_review_id: retry.review_id,
      });
      expect(replacement.status).toBe("awaiting_browser");
      expect(replacement.review_id).not.toBe(retry.review_id);
      expect(await reviews()).toMatchObject([
        { state: "pending", id: replacement.review_id },
        { state: "superseded", id: retry.review_id },
      ]);
      expect(await rows("select id from sales_campaign_briefs where owner_id=$1")).toEqual([]);
    } finally {
      await db.query("rollback");
      await db.query("delete from accounts where account_owner=$1", [actors.owner]);
      await db.query("delete from profiles where id=any($1::text[])", [actorsToRemove]);
      await db.query(
        "delete from command_receipts where actor_id=$1 and scope='sales.lead.draft'",
        [actors.owner],
      );
    }
  });
});
