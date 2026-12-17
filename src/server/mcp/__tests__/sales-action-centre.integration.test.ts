import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, types } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import type { SalesActionPage } from "@/lib/sales-actions";
import type { Profile } from "@/lib/types";
import {
  loadAuthorizationForProfile,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import {
  confirmGuidedApprovalReview,
  prepareGuidedApprovalReview,
  type GuidedApprovalReviewResult,
} from "@/server/commands/guided-quote-approval.server";
import { saveBrief } from "@/server/commands/sales-brief.server";
import { saveSalesQuote } from "@/server/commands/sales-quote.server";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
import type { Queryable } from "@/server/db/neon.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import { canUseSalesActionCentre, getSalesActionCentre } from "@/server/native-ops/briefing.server";
import * as leadAccess from "../lead-draft-access.server";
import { handleMcpRequest, resetMcpRateLimitForTests } from "../protocol.server";

const connection = vi.hoisted(() => ({
  pool: null as Pool | null,
  count: undefined as { queries: number; transactions: number; approvals: number } | undefined,
  failTasks: false,
  charge: undefined as (() => void) | undefined,
}));
const pool = () => connection.pool!;
vi.mock("@/server/db/neon.server", () => ({
  query: async (sql: string, params: readonly unknown[] = [], db?: Queryable) =>
    (await (db ?? pool()).query(sql, [...params])).rows,
  queryOne: async (sql: string, params: readonly unknown[] = [], db?: Queryable) =>
    (await (db ?? pool()).query(sql, [...params])).rows[0] ?? null,
  transaction: async <T>(work: (db: Queryable) => Promise<T>) => {
    const client = await pool().connect();
    if (connection.count) connection.count.transactions++;
    try {
      await client.query("begin");
      const db: Queryable = {
        query<T>(sql: string, params?: readonly unknown[]) {
          if (connection.count) {
            connection.count.queries++;
            if (sql.includes("current_digest") && sql.includes("stored_digest")) {
              connection.count.approvals++;
            }
            connection.charge?.();
          }
          if (connection.failTasks && sql.includes("select t.id,t.status,t.created_at created")) {
            return (client as unknown as Queryable).query<T>(
              "select * from disposable_task_source_missing",
            );
          }
          return (client as unknown as Queryable).query<T>(sql, params);
        },
      };
      const result = await work(db);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  },
}));

const origin = "https://clientops-uat-20260930.vercel.app";
const clientId = "task3-actions-reader";
const actions = { view: "actions" } as const;
const name = "get_daily_sales_briefing";
let sales: RequestAuthorization;
let manager: string;

async function actor(role: "sales" | "manager", reportsTo?: string) {
  const id = "task3-actions-" + role + "-" + randomUUID();
  const { rows } = await pool().query<Profile>(
    "insert into profiles(id,email,name,role,status,timezone,manager_profile_id) values($1,$2,$1,$3,'active','Asia/Singapore',$4) returning *",
    [id, id + "@example.invalid", role, reportsTo],
  );
  return loadAuthorizationForProfile(rows[0]);
}

function enable(owner: string) {
  const issuer = "https://uat.neon.tech/clientops_uat/auth";
  for (const [key, value] of Object.entries({
    APP_BASE_URL: origin,
    VERCEL_PROJECT_ID: "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ",
    VERCEL_ENV: "production",
    CLIENTOPS_NATIVE_OPS: "true",
    CLIENTOPS_NATIVE_CUTOVER: "true",
    CLIENTOPS_MCP_OAUTH: "true",
    CLIENTOPS_SALES_ACTIONS: "true",
    CLIENTOPS_OPS_EXPLAIN: "false",
    CLIENTOPS_OPS_SIMULATE: "true",
    CLIENTOPS_SALES_PILOT: "true",
    CLIENTOPS_DEAL_FOLLOW_UP: "true",
    CLIENTOPS_QUOTATION_QUOTE_PILOT: "true",
    CLIENTOPS_GUIDED_QUOTE_DECISIONS: "true",
    CLIENTOPS_GUIDED_APPROVAL_SUBMISSION: "true",
    CLIENTOPS_GUIDED_QUOTE_REVIEWER: manager,
    CLIENTOPS_GUIDED_QUOTE_SIGNER: "ab".repeat(32),
    CLIENTOPS_LEAD_DRAFTS: "true",
    CLIENTOPS_LEAD_DRAFT_OWNER: owner,
    CLIENTOPS_LEAD_DRAFT_CLIENT: createHash("sha256").update(clientId).digest("hex"),
    CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
    CLIENTOPS_CALLBACK_ISSUER_PIN: issuer,
    CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
    CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
    NEON_AUTH_URL: issuer,
  }))
    vi.stubEnv(key, value);
}

async function call(args: Record<string, unknown>, tool = name) {
  const reply = await handleMcpRequest(
    new Request(origin + "/api/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer disposable-oauth", "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: tool, arguments: args },
      }),
    }),
    {
      resolveToken: async () => null,
      resolveOAuthToken: async () => ({
        authorization: sales,
        token: {
          credential: { kind: "oauth", clientId },
          profileId: sales.actor.profileId,
          tokenName: "Task 3 fixture",
          scopes: ["read"],
        },
      }),
    },
  );
  expect(reply.status).toBe(200);
  const payload = await reply.json();
  expect(payload.error).toBeUndefined();
  expect(payload.result.isError).not.toBe(true);
  return JSON.parse(payload.result.content[0].text);
}

async function draft(label: string) {
  const owner = sales.actor.profileId;
  const {
    rows: [lead],
  } = await pool().query<{ id: string }>(
    "insert into leads(company_name,assigned_to,source,status) values($1,$2,'email','new') returning id",
    ["Disposable Task 3 " + label, owner],
  );
  const brief = await saveBrief(sales, {
    leadId: lead.id,
    version: 0,
    receiptId: randomUUID(),
    scope: {
      title: "Task 3 action quote",
      objective: "Increase enquiries",
      audience: "Retail teams",
      kpi: "300 enquiries",
      timeline: "Two weeks",
      exclusions: "Paid media",
      dependencies: "Client assets",
      currency: "HKD",
      budget: 2000,
      deliverables: [
        {
          service: "Creative",
          description: "Launch video",
          quantity: 2,
          rights: "30 days",
          kind: "priced",
        },
      ],
    },
  });
  const {
    rows: [template],
  } = await pool().query<{ id: string }>(
    "select id from quote_templates where active and business_unit='fimmick' order by id limit 1",
  );
  const saved = await saveSalesQuote(sales, {
    briefId: brief.id,
    version: 1,
    templateId: template.id,
    prices: [{ rateId: null, unitPrice: 1100, discount: 10, reason: "Task 3 private exception" }],
    paymentTerms: "30 days",
    validUntil: "2099-10-01",
    overBudget: false,
    receiptId: randomUUID(),
  });
  await pool().query(
    "insert into sales_quote_reviewer_assignments(quote_id,owner_id,reviewer_id,reason) values($1,$2,$3,'Disposable Task 3 sample')",
    [saved.id, owner, manager],
  );
  return { ...saved, reference: refFor(owner, "quote:" + brief.id + ":routing") };
}

function review(result: GuidedApprovalReviewResult) {
  if (result.state !== "review") throw Error(result.message);
  return result.review;
}

async function prepare(id: string) {
  return review(await prepareGuidedApprovalReview(sales.actor.profileId, id));
}

async function measure(read: () => Promise<SalesActionPage>) {
  const count = { queries: 0, transactions: 0, approvals: 0 };
  connection.count = count;
  try {
    const page = await read();
    expect(page.partial).toBe(false);
    return { page, ...count };
  } finally {
    connection.count = undefined;
  }
}

describe.runIf(Boolean(process.env.DATABASE_TEST_URL))("sales action centre", () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_TEST_URL!);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      throw new Error("Sales action centre fixtures require disposable loopback PostgreSQL");
    connection.pool = new Pool({
      connectionString: url.href,
      types: {
        getTypeParser: ((oid: number, format?: "text" | "binary") =>
          oid === 1700 ? Number : types.getTypeParser(oid, format)) as typeof types.getTypeParser,
      },
    });
    await runClientOpsMigrations(
      pool(),
      await Promise.all(
        CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
          path,
          sql: await readFile(path, "utf8"),
        })),
      ),
    );
  }, 60000);

  beforeEach(async () => {
    resetMcpRateLimitForTests();
    manager = (await actor("manager")).actor.profileId;
    sales = await actor("sales", manager);
    enable(sales.actor.profileId);
    vi.spyOn(leadAccess, "leadConsent").mockResolvedValue("a".repeat(64));
  });

  afterEach(() => {
    connection.failTasks = false;
    connection.charge = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    await connection.pool?.end();
  });

  it("reads an owned family across preparation and manager handoff without leaking private data", async () => {
    const quote = await draft("submission");
    const owner = sales.actor.profileId;
    const read = () => getSalesActionCentre(sales, { ...actions, reference: quote.reference });
    expect((await read()).items).toMatchObject([
      { reference: quote.reference, title: quote.number, urgency: "needs_review", owner: "You" },
    ]);
    const prepared = await prepare(quote.id);
    const pending = await read();
    expect(pending.items).toMatchObject([
      {
        reference: quote.reference,
        title: quote.number,
        amount: { currency: "HKD", value: 1980 },
        link: {
          audience: "you",
          url: origin + "/api/guided-quote-submission?id=" + prepared.reviewId,
        },
      },
    ]);
    const raw = await call({ view: "deals", reference: quote.reference });
    expect(raw.items[0].approval_review_url).toBe(pending.items[0].link?.url);
    expect(raw.items[0].approval_summary.pricing[0].reason).toBe("Task 3 private exception");
    expect(JSON.stringify(pending)).not.toMatch(
      /Task 3 private exception|approval_summary|sales_action|action_evidence_at|source_key|subject|reviewer_notes/,
    );

    const confirmed = review(await confirmGuidedApprovalReview(owner, prepared.reviewId));
    if (!confirmed.receipt) throw Error("Missing confirmation receipt");
    const managerPage = await read();
    expect(managerPage.items).toMatchObject([
      {
        reference: quote.reference,
        owner: "Manager",
        group: "waiting_on_others",
        link: {
          audience: "manager",
          url: origin + "/api/guided-quote-approval?id=" + confirmed.receipt.approvalId,
        },
      },
    ]);
    expect((await call({ ...actions, reference: quote.reference })).items).toEqual(
      managerPage.items,
    );
    expect(
      (await getSalesActionCentre(await actor("sales"), { ...actions, reference: quote.reference }))
        .items,
    ).toEqual([]);

    await pool().query(
      "update sales_quote_reviewer_assignments set revoked_at=now() where quote_id=$1",
      [quote.id],
    );
    expect((await read()).items).toHaveLength(1);
    expect((await read()).items[0]).not.toHaveProperty("link");
  }, 30000);

  it("withholds only dependent review links after permission loss, changed terms, or elapsed validity", async () => {
    const blocked = await draft("reviewer missing");
    await pool().query(
      "update sales_quote_reviewer_assignments set revoked_at=now() where quote_id=$1",
      [blocked.id],
    );
    await pool().query("update profiles set manager_profile_id=null where id=$1", [
      sales.actor.profileId,
    ]);
    const stale = await draft("stale terms");
    const expired = await draft("expired validity");
    const peer = await draft("unaffected review");
    await prepare(stale.id);
    await prepare(expired.id);
    const peerReview = await prepare(peer.id);
    const context: RequestAuthorization = {
      ...sales,
      overrides: [
        {
          profileId: sales.actor.profileId,
          capability: "quotes.request_approval",
          effect: "deny",
          resourceType: "quote",
          resourceId: stale.id,
          departmentId: null,
          teamId: null,
          expiresAt: null,
          revokedAt: null,
        },
      ],
    };
    const read = (reference: string, auth = sales) =>
      getSalesActionCentre(auth, { ...actions, reference });
    const blocker = await read(blocked.reference);
    expect(blocker.items).toMatchObject([
      { reason: "No eligible manager assigned", urgency: "needs_review" },
    ]);
    expect(blocker.items[0]).not.toHaveProperty("link");
    expect((await read(stale.reference)).items[0].link).toBeDefined();
    expect((await read(stale.reference, context)).items[0]?.link).toBeUndefined();
    await pool().query("update quotes set payment_terms='Changed disposable terms' where id=$1", [
      stale.id,
    ]);
    await pool().query("update quotes set valid_until=current_date-2 where id=$1", [expired.id]);
    for (const reference of [stale.reference, expired.reference]) {
      const page = await read(reference);
      expect(page.partial).toBe(false);
      expect(page.items[0]?.link).toBeUndefined();
    }
    expect((await read(peer.reference)).items[0].link).toMatchObject({
      audience: "you",
      url: origin + "/api/guided-quote-submission?id=" + peerReview.reviewId,
    });
  }, 30000);

  it("paginates the same public order natively and over MCP with a bounded snapshot", async () => {
    const read = () => getSalesActionCentre(sales, actions);
    const first = await draft("volume 1");
    await prepare(first.id);
    const one = await measure(read);
    expect(one.approvals).toBe(1);
    const refs = [first.reference];
    for (let index = 2; index <= 7; index++) {
      const next = await draft("volume " + index);
      await prepare(next.id);
      refs.push(next.reference);
    }
    const many = await measure(read);
    expect(many.queries).toBe(one.queries);
    expect(many.approvals).toBe(1);
    expect([one.transactions, many.transactions]).toEqual([1, 1]);

    const next = await getSalesActionCentre(sales, { ...actions, page: 2 });
    expect(many.page).toMatchObject({ page: 1, next_page: 2 });
    expect(many.page.items).toHaveLength(5);
    expect(next.total).toBe(many.page.total);
    const pages = [many.page, next];
    let remaining = next.next_page;
    while (remaining) {
      const page = await getSalesActionCentre(sales, { ...actions, page: remaining });
      pages.push(page);
      remaining = page.next_page;
    }
    const combined = pages.flatMap((page) => page.items.map((item) => item.reference));
    expect(combined).toEqual(expect.arrayContaining(refs));
    expect(new Set(combined).size).toBe(many.page.total);
    expect((await call({ ...actions, page: 2 })).items).toEqual(next.items);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      // Charge measured SQL work so it exceeds the default while staying inside the briefing allowance.
      const charge = 8500 / many.queries;
      connection.charge = () => vi.advanceTimersByTime(charge);
      const timed = await measure(() => call(actions));
      expect(timed.page.items).toEqual(many.page.items);
      expect(timed.queries).toBe(many.queries);
      expect(timers.mock.calls.map(([, timeout]) => timeout)).toContain(20_000);
      timers.mockClear();
      expect((await call({}, "whoami")).token.scopes).toEqual(["read"]);
      expect(timers.mock.calls.map(([, timeout]) => timeout)).toContain(5_000);
    } finally {
      connection.charge = undefined;
      timers.mockRestore();
      vi.useRealTimers();
    }
  }, 30000);

  it("marks a failed reader partial and preserves surviving items in the PostgreSQL snapshot", async () => {
    const quote = await draft("partial");
    connection.failTasks = true;
    const result = await getSalesActionCentre(sales, { ...actions, reference: quote.reference });
    expect(result).toMatchObject({ partial: true, unavailable_sources: ["tasks"], total: 1 });
    const missing = await getSalesActionCentre(sales, { ...actions, reference: "0".repeat(24) });
    expect(missing).toMatchObject({
      partial: true,
      unavailable_sources: ["tasks"],
      total: 0,
      items: [],
      notice: "Could not verify this item. Refresh your briefing.",
    });
  });

  it("gates the native read by cutover, active Sales identity and capability", async () => {
    const owner = sales.actor.profileId;
    expect(canUseSalesActionCentre(sales)).toBe(true);
    const denied: RequestAuthorization = {
      ...sales,
      overrides: [
        {
          profileId: owner,
          capability: "agents.run",
          effect: "deny",
          resourceType: null,
          resourceId: null,
          departmentId: null,
          teamId: null,
          expiresAt: null,
          revokedAt: null,
        },
      ],
    };
    const wrongProfile = { ...sales, session: (await actor("sales")).session };
    for (const ctx of [denied, wrongProfile, await actor("manager")]) {
      expect(canUseSalesActionCentre(ctx)).toBe(false);
      await expect(getSalesActionCentre(ctx, actions)).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "false");
    expect(canUseSalesActionCentre(sales)).toBe(false);
    await expect(getSalesActionCentre(sales, actions)).rejects.toMatchObject({ code: "FORBIDDEN" });
    vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
    await pool().query("update profiles set status='deactivated' where id=$1", [owner]);
    await expect(getSalesActionCentre(sales, actions)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
