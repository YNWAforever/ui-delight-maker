import { afterEach, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import type { AppSession } from "@/lib/auth/neon-auth.server";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import * as neon from "@/server/db/neon.server";
import * as lead from "../lead-draft-access.server";
import { handleMcpRequest, resetMcpRateLimitForTests } from "../protocol.server";

const owner = "local-sales";
const clientId = "local-reader";
const auth: RequestAuthorization = {
  session: { profile: { id: owner, role: "sales", status: "active" } } as AppSession,
  actor: {
    profileId: owner,
    role: "sales",
    status: "active",
    managedDepartmentIds: [],
    managedTeamIds: [],
    directReportIds: [],
  },
  overrides: [],
  now: new Date(),
};

async function call(name: string) {
  const token = {
    credential: { kind: "oauth" as const, clientId },
    profileId: owner,
    tokenName: "test",
    scopes: ["read" as const],
  };
  const request = new Request("https://clientops-uat-20260930.vercel.app/api/mcp", {
    method: "POST",
    headers: { Authorization: "Bearer test-oauth", "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: name === "whoami" ? {} : { view: "deals" } },
    }),
  });
  const reply = await handleMcpRequest(request, {
    resolveToken: async () => null,
    resolveOAuthToken: async () => ({ token, authorization: auth }),
    recordToolCall: async () => {},
  });
  expect(reply.status).toBe(200);
  const body = await reply.json();
  expect(body.error).toBeUndefined();
  expect(body.result.isError).not.toBe(true);
  return JSON.parse(body.result.content[0].text);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetMcpRateLimitForTests();
});

it("returns a slow deals briefing with pending reviews within the registered allowance and keeps ordinary dispatch at 5s", async () => {
  vi.stubEnv("VERCEL_PROJECT_ID", "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ");
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
  vi.stubEnv("CLIENTOPS_NATIVE_OPS", "true");
  vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "true");
  vi.stubEnv("CLIENTOPS_MCP_OAUTH", "true");
  vi.stubEnv("CLIENTOPS_OPS_EXPLAIN", "false");
  vi.stubEnv("CLIENTOPS_OPS_SIMULATE", "true");

  for (const [key, value] of Object.entries({
    CLIENTOPS_SALES_PILOT: "true",
    CLIENTOPS_QUOTATION_QUOTE_PILOT: "true",
    CLIENTOPS_GUIDED_QUOTE_DECISIONS: "true",
    CLIENTOPS_GUIDED_QUOTE_REVIEWER: "local-manager",
    CLIENTOPS_GUIDED_QUOTE_SIGNER: "ab".repeat(32),
    CLIENTOPS_GUIDED_APPROVAL_SUBMISSION: "true",
    CLIENTOPS_LEAD_DRAFTS: "true",
    CLIENTOPS_LEAD_DRAFT_OWNER: owner,
    CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
    CLIENTOPS_CALLBACK_ISSUER_PIN: "https://uat.neon.tech/clientops_uat/auth",
    CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
    CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
    NEON_AUTH_URL: "https://uat.neon.tech/clientops_uat/auth",
  }))
    vi.stubEnv(key, value);

  vi.stubEnv("CLIENTOPS_DEAL_FOLLOW_UP", "true");
  vi.stubEnv("CLIENTOPS_LEAD_DRAFT_CLIENT", createHash("sha256").update(clientId).digest("hex"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const timers = vi.spyOn(globalThis, "setTimeout");
  vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVISIONS", "true");
  vi.spyOn(lead, "leadConsent").mockResolvedValue("a".repeat(64));
  const manager = "local-manager";

  const quotes = Array.from({ length: 6 }, (_, index) => ({
    id: randomUUID(),
    number: "Q20260000" + index,
    created_by: owner,
    brief_id: randomUUID(),
    lead_id: randomUUID(),
    client_id: null,
    guided: true,
    status: "revised",
    issued_quote_id: randomUUID(),
    issuedVersion: randomUUID(),
    updated_at: "2026-12-10T10:00:00Z",
    reviewId: randomUUID(),
    digest: String(index).repeat(64),
  }));
  const revised = quotes[0];

  const scope = {
    title: "Renewal",
    objective: "Reach",
    audience: "Teams",
    kpi: "Leads",
    timeline: "June",
    exclusions: "",
    dependencies: "",
    budget: null,
    currency: "HKD",
    deliverables: [],
  };
  function rows(sql: string, params: readonly unknown[]) {
    const requested = (ids: unknown) =>
      quotes.filter((q) => Array.isArray(ids) && ids.includes(q.id));
    if (sql.includes("with revision_families"))
      return quotes
        .filter((q) => Array.isArray(params[1]) && params[1].includes(q.brief_id))
        .map((q) => ({
          family: {
            brief_id: q.brief_id,
            issued_quote_id: q.issued_quote_id,
            current_brief_version: 1,
            owner_id: owner,
          },
          source: {
            ...q,
            scope,
            brief_version: 1,
            pricing: [],
            total_value: 10,
            currency: "HKD",
            id: q.issued_quote_id,
            parent_quote_id: null,
            issued_version_id: q.issuedVersion,
            status: "sent",
            number: "Q202500001",
          },
          latest: {
            ...q,
            scope,
            brief_version: 1,
            pricing: [],
            total_value: 10,
            currency: "HKD",
            parent_quote_id: q.issued_quote_id,
            issued_version_id: null,
          },
          outcome: null,
          job: null,
          assigned: null,
          saved: {
            id: randomUUID(),
            created_at: q === revised ? "2026-12-08T10:00:00Z" : "2026-12-09T10:00:00Z",
            result: {},
          },
          requested: null,
        }));
    if (sql.includes("to_jsonb(p) profile"))
      return [
        { profile: auth.session.profile, departments: [], teams: [], reports: [], overrides: [] },
      ];
    if (sql.includes("select timezone,now()"))
      return [{ timezone: "Asia/Singapore", at: "2026-12-17T10:00:00Z" }];
    if (sql.includes("as brief_id,q.number")) return quotes;
    if (sql.includes("select l.id,l.account_id")) return quotes.map((q) => ({ id: q.lead_id }));
    if (sql.includes("to_regclass")) return [{ present: true }];
    if (sql.includes(" as rule,") || sql.includes("'no_manager'")) return [];
    if (sql.includes("current_date and r.digest"))
      return quotes.map((q) => ({ id: q.id, ready: true }));
    if (sql.includes("select distinct on (sales_brief_id)"))
      return quotes.map((q) => ({ brief_id: q.brief_id, quote_id: q.id, status: q.status }));
    if (sql.includes("from guided_quote_approval_reviews r"))
      return requested(params[1]).map((q) => ({
        id: q.reviewId,
        owner_id: owner,
        quote_id: q.id,
        reviewer_id: manager,
        brief_version: 1,
        snapshot_digest: q.digest,
        state: "pending",
        expires_at: "2099-10-01T00:00:00Z",
        expired: false,
      }));
    if (sql.includes("select * from profiles")) return [auth.session.profile];
    if (sql.includes("stored_digest"))
      return requested(params[0]).map((q) => ({
        ...q,
        brief_owner: owner,
        sales_brief_id: q.brief_id,
        review_brief_id: q.brief_id,
        quote_status: q.status,
        quote_number: q.number,
        business_unit: "fimmick",
        currency: "HKD",
        total_value: 10,
        valid_today: true,
        valid_until: "2099-10-01",
        review_brief_version: 1,
        current_brief_version: 1,
        stored_digest: q.digest,
        current_digest: q.digest,
        replaces_id: q.issued_quote_id,
        company: "Studio",
        scope_customer: "Studio",
        scope,
        template_id: "template",
        template_active: true,
        template_business_unit: "fimmick",
        pricing: [
          {
            service: "Design",
            description: "Layout",
            quantity: 1,
            standard: null,
            gross: 10,
            discount: 0,
            net: 10,
            total: 10,
            exception: false,
            reason: "",
          },
        ],
      }));
    if (sql.includes("select id,company_name from leads"))
      return quotes.map((q) => ({ id: q.lead_id, company_name: "Studio" }));
    if (sql.includes("select a.quote_id,m.id,m.name") || sql.includes("select candidate.quote_id"))
      return requested(params[1]).map((q) => ({
        quote_id: q.id,
        id: manager,
        name: "Manager",
        pilot: true,
      }));
    return [];
  }

  // Charge every SQL round trip, including the approval and revision sources.
  const roundTrip = 450;
  // Keep the dispatch near its deadline even as the real query count falls.
  const otherWork = 9450;
  let calls = 0;
  let familyLoads = 0;
  const checked: string[] = [];
  const adapter: neon.Queryable = {
    async query<T>(sql: string, params: readonly unknown[] = []) {
      calls++;
      if (calls === 1) await new Promise<void>((resolve) => setTimeout(resolve, otherWork));
      if (sql.includes("with revision_families")) familyLoads++;
      if (sql.includes("stored_digest") && Array.isArray(params[0])) checked.push(...params[0]);
      await new Promise<void>((resolve) => setTimeout(resolve, roundTrip));
      return { rows: rows(sql, params) as T[] };
    },
  };
  vi.spyOn(neon, "transaction").mockImplementation((work) => work(adapter));
  const [briefing] = await Promise.all([
    call("get_daily_sales_briefing"),
    vi.advanceTimersByTimeAsync(20_000),
  ]);
  expect(familyLoads).toBe(1);
  expect(checked.sort()).toEqual(quotes.map((q) => q.id).sort());
  expect(briefing).toMatchObject({ read_only: true, partial: false, total: 6, next_page: 2 });
  expect(briefing.items).toHaveLength(5);
  expect(
    briefing.items.some((item: { approval_review_url: string }) =>
      item.approval_review_url?.endsWith(revised.reviewId),
    ),
  ).toBe(true);
  for (const item of briefing.items) {
    const quote = quotes.find((q) => q.id === item.approval_summary.quoteId);
    expect(item.approval_review_url).toContain(quote!.reviewId);
    expect(item.approval_request_receipt).toBeUndefined();
  }
  expect(otherWork + calls * roundTrip).toBeLessThan(20_000);
  // Even one additional round trip per extra candidate would exhaust this budget.
  expect(otherWork + (calls + quotes.length - 1) * roundTrip).toBeGreaterThan(20_000);
  expect(timers.mock.calls.map(([, ms]) => ms)).toContain(20_000);
  timers.mockClear();
  await call("whoami");
  const ordinary = timers.mock.calls.map(([, ms]) => ms);
  expect(ordinary).toContain(5_000);
  expect(ordinary).not.toContain(20_000);
});
