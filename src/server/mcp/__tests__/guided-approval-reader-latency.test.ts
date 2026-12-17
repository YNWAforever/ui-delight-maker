import { afterEach, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import type { AppSession } from "@/lib/auth/neon-auth.server";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import * as approval from "@/server/commands/guided-quote-approval.server";
import * as briefing from "@/server/native-ops/briefing.server";
import {
  guidedApprovalReviewsForQuotes,
  pendingApprovalReviewFields,
} from "@/server/native-ops/guided-approval-signals.server";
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
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const ids = Array.from({ length: 6 }, () => randomUUID());

  // 18s for the other sources leaves room for one 1.2s round of verification.
  // Even a second sequential round exceeds the real dispatch deadline.
  vi.spyOn(approval, "guidedApprovalBatch").mockImplementation(async (_db, quoteIds) => {
    await wait(1200);
    const reviews = new Map<string, approval.GuidedApprovalReviewView>();
    for (const id of quoteIds) {
      reviews.set(id, {
        state: "pending",
        reviewId: id,
        current: { approvalStatus: "none" },
        summary: { quoteId: id },
        receipt: null,
      } as approval.GuidedApprovalReviewView);
    }
    return { reviews, ready: new Set<string>() };
  });
  vi.spyOn(briefing, "getBriefing").mockImplementation(async (ctx, _args, overrides) => {
    if (!overrides?.commercial) throw Error("Expected the Sales OAuth deals reader");
    await wait(18000);
    const db = {
      query: async () => {
        throw Error("Unexpected extra read");
      },
    };
    const views = await guidedApprovalReviewsForQuotes(db, ctx.actor.profileId, ids, true);
    return {
      read_only: true,
      partial: false,
      total: views.size,
      items: [...views.values()].slice(0, 5).map(pendingApprovalReviewFields),
    } as Awaited<ReturnType<typeof briefing.getBriefing>>;
  });
  const result = call("get_daily_sales_briefing");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await result).toMatchObject({
    read_only: true,
    partial: false,
    total: 6,
    items: ids.slice(0, 5).map((id) => ({ approval_review_url: expect.stringContaining(id) })),
  });
  expect(timers.mock.calls.map(([, ms]) => ms)).toContain(20_000);
  timers.mockClear();
  await call("whoami");
  const ordinary = timers.mock.calls.map(([, ms]) => ms);
  expect(ordinary).toContain(5_000);
  expect(ordinary).not.toContain(20_000);
});
