import { randomUUID } from "node:crypto";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  hasProposalDatabase,
  proposalFixture,
  proposalReviewId,
  useProposalDatabase,
  type ProposalFixture,
} from "./proposal-fixture";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import { reviewProposalOptions } from "@/server/commands/proposal-alternatives.server";
import { reviewProposalOptionPromotion } from "@/server/commands/proposal-option-promotion.server";
import { getProfileById } from "@/server/repositories/profiles";
import { CALLBACK_RESOURCE } from "../callback-oauth.server";
import {
  handleMcpRequest,
  resetMcpRateLimitForTests,
  type McpTokenContext,
  type McpToolCallRecord,
} from "../protocol.server";

const opportunities = "list_my_proposal_opportunities";
const prepare = "prepare_proposal_alternatives";
const history = "list_my_proposal_options";
const promote = "prepare_proposal_option_promotion";
const tools = [opportunities, history, prepare, promote];
const origin = "https://clientops-uat-20260930.vercel.app";
let fixture: ProposalFixture;
let sales: McpTokenContext;

async function rpc(context: McpTokenContext, name?: string, args: object = {}) {
  const personal = context.token.credential.kind === "personal";
  const request = new Request(context.callbackGrant?.resource ?? origin + "/api/mcp", {
    method: "POST",
    headers: {
      authorization: personal ? "Bearer fmcp_" + "a".repeat(64) : "Bearer local-oauth",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: name ? "tools/call" : "tools/list",
      params: name ? { name, arguments: args } : {},
    }),
  });
  const audit: McpToolCallRecord[] = [];
  const response = await handleMcpRequest(request, {
    resolveToken: async () => (personal ? context : null),
    resolveOAuthToken: async () => (personal ? null : context),
    recordToolCall: async (record) => {
      audit.push(record);
    },
  });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.error).toBeUndefined();
  if (name && tools.includes(name))
    expect(audit).toMatchObject([
      { tool: name, status: body.result.isError ? "error" : "ok", argsKeys: [], targetIds: [] },
    ]);
  return body.result;
}

async function call(name: string, args: object = {}) {
  const result = await rpc(sales, name, args);
  expect(result.isError, result.content[0].text).not.toBe(true);
  return JSON.parse(result.content[0].text);
}

async function proposalTools(context: McpTokenContext) {
  const listed: Tool[] = (await rpc(context)).tools;
  return listed.filter((tool) => tools.includes(tool.name));
}

async function state() {
  const { rows } = await fixture.db.query(
    `select to_jsonb(deals) as deal,
       (select count(*)::int from quotes where created_by=$1) as quotes,
       (select count(*)::int from human_approvals where requested_by=$1) as approvals,
       (select count(*)::int from sales_briefs where created_by=$1) as briefs,
       (select count(*)::int from proposal_option_sets where owner_id=$1) as sets,
       (select count(*)::int from proposal_option_promotions where owner_id=$1) as promotions,
       array(select id from proposal_option_reviews
             where owner_id=$1 and state='pending') as pending_sets,
       array(select id from proposal_option_promotion_reviews
             where owner_id=$1 and state='pending') as pending_promotions
     from deals where id=$2`,
    [fixture.ownerId, fixture.dealId],
  );
  return rows[0];
}

describe.runIf(hasProposalDatabase)("proposal alternative tools", () => {
  useProposalDatabase();
  beforeEach(async () => {
    fixture = await proposalFixture();
    sales = {
      authorization: fixture.owner,
      token: {
        credential: { kind: "oauth", clientId: fixture.readerClient },
        profileId: fixture.ownerId,
        tokenName: "Sales reader",
        scopes: ["read"],
      },
    };
  });

  afterEach(resetMcpRateLimitForTests);

  it("guides Sasha through owner-only proposal actions and read-only history", async () => {
    vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
    const listed: Tool[] = (await rpc(sales)).tools;
    const description = listed.find(
      (tool) => tool.name === "get_daily_sales_briefing",
    )?.description;
    expect(description).toMatch(/proposal title, reason and next step/i);
    expect(description).toMatch(/baseline has no button/i);
    expect(description).toMatch(/Continue option confirmation.*my_actions.*audience you/);
    expect(description).toMatch(/never open or submit the review link/i);
    expect(description).toMatch(/list_my_proposal_options.*only when.*inspect.*choose/i);
    expect(description).toMatch(/after promotion.*fresh action read/i);
    expect(description).toMatch(/click or timeout leaves the outcome unverified/i);
    expect(listed.find((tool) => tool.name === history)?.description).toMatch(
      /opportunity_reference.*returned proposal action reference/i,
    );
  });

  it("advertises four strict tools when enabled and only saved history when disabled", async () => {
    const listed = await proposalTools(sales);
    expect(listed.map((tool) => tool.name).sort()).toEqual([...tools].sort());
    for (const tool of listed) {
      const read = tool.name === opportunities || tool.name === history;
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.annotations).toMatchObject({
        readOnlyHint: read,
        destructiveHint: false,
        openWorldHint: false,
      });
      if (read) {
        expect(tool.annotations?.idempotentHint).toBe(true);
      } else {
        expect(tool.description).toMatch(/never open or submit the review link/i);
        expect(tool.description).toMatch(/only the signed-in owner can confirm/i);
      }
    }
    vi.stubEnv("CLIENTOPS_PROPOSAL_ALTERNATIVES", "false");
    const disabled = await proposalTools(sales);
    expect(disabled.map((tool) => tool.name)).toEqual([history]);
    expect((await rpc(sales, opportunities)).isError).toBe(true);
  });

  it("excludes callback grants, personal tokens, other clients and other salespeople", async () => {
    const { ownerId: owner, readerClient: clientId } = fixture;
    const other = await getProfileById(fixture.otherId);
    if (!other) throw new Error("Missing second salesperson");
    for (const [key, value] of Object.entries({
      CLIENTOPS_CAMPAIGN_PILOT: "true",
      CLIENTOPS_CALLBACK_CARD: "true",
      CLIENTOPS_CALLBACK_PREVIEW: "true",
      CLIENTOPS_CALLBACK_CONNECT: "true",
      CLIENTOPS_CALLBACK_PILOT_OWNER: owner,
      CLIENTOPS_CALLBACK_WRITE_CLIENT: clientId,
      CLIENTOPS_CALLBACK_REHEARSAL_CLIENT: "ab".repeat(32),
      CLIENTOPS_CALLBACK_REHEARSAL_KEY: "ef".repeat(32),
    }))
      vi.stubEnv(key, value);
    const callbackGrant = {
      clientId,
      owner,
      resource: CALLBACK_RESOURCE,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
      binding: "c".repeat(64),
      check: async () => true,
    };
    for (const context of [
      { ...sales, callbackGrant },
      { ...sales, token: { ...sales.token, credential: { kind: "personal", tokenId: "local" } } },
      { ...sales, token: { ...sales.token, credential: { kind: "oauth", clientId: "another" } } },
      { ...sales, token: { ...sales.token, scopes: ["write"] } },
      {
        authorization: await loadAuthorizationForProfile(other, fixture.db),
        token: { ...sales.token, profileId: other.id },
      },
    ] satisfies McpTokenContext[]) {
      expect(await proposalTools(context)).toEqual([]);
      for (const name of tools) expect((await rpc(context, name)).isError).toBe(true);
    }
  });

  it("returns the active template and pricing references to Sasha through get_sales_catalog", async () => {
    const { service, rateId, templateId, input } = fixture;
    const catalog = await call("get_sales_catalog", { currency: input.currency, query: service });
    expect(catalog.templates).toContainEqual(
      expect.objectContaining({ id: templateId, business_unit: "fimmick" }),
    );
    expect(catalog.rates).toContainEqual(
      expect.objectContaining({
        id: rateId,
        service,
        currency: input.currency,
        unit_price: 100.01,
      }),
    );
  });

  it("rejects extra fields, invalid selectors and invalid pricing before preparation", async () => {
    const { input } = fixture;
    const [first, second] = input.options;
    const line = first.deliverables[0];
    const missingReason = { ...line, pricing: { mode: "discount", discount: 10 } };
    const selection = { option_set_id: randomUUID(), option_id: randomUUID() };
    const before = await state();
    for (const [name, args] of [
      [opportunities, { owner_id: fixture.otherId }],
      [history, { opportunity_reference: "A".repeat(24) }],
      [history, { owner_id: fixture.otherId }],
      [prepare, { ...input, total: 1 }],
      [prepare, { ...input, options: [{ ...first, total: 1 }, second] }],
      [prepare, { ...input, options: [first, first] }],
      [prepare, { ...input, options: [{ ...first, deliverables: [missingReason] }, second] }],
      [promote, { ...selection, option_id: "invalid" }],
      [promote, { ...selection, option_set_id: "invalid" }],
      [promote, { ...selection, quote_id: randomUUID() }],
    ] as const) {
      const result = await rpc(sales, name, args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Input validation error");
    }
    expect(await state()).toEqual(before);
  });

  it("proposal alternative tools follow the owner flag and receipts", async () => {
    const { input, ownerId } = fixture;
    const before = await state();
    const filter = { opportunity_reference: input.opportunity_reference };
    const timers = vi.spyOn(globalThis, "setTimeout");
    onTestFinished(() => timers.mockRestore());
    const open = await call(opportunities);
    expect(timers).toHaveBeenCalledWith(expect.any(Function), 20_000);
    expect(open.items).toContainEqual(
      expect.objectContaining({ reference: input.opportunity_reference, promotion_blocker: null }),
    );
    const preview = await call(prepare, input);
    expect(preview).toMatchObject({
      status: "preview",
      saved: false,
      snapshot: {
        options: [{ total: 100.01 }, { total: 175.02 }],
        suggestion: { option_name: "Launch", basis: "within_budget" },
      },
    });
    expect(preview.review_url).toContain("/api/proposal-options?id=");
    const reviewId = proposalReviewId(preview.review_url);
    expect(await state()).toEqual({ ...before, pending_sets: [reviewId] });
    expect((await call(history)).items).toEqual([]);

    const saved = await reviewProposalOptions(ownerId, reviewId, "save");
    if (saved.status !== "saved") throw new Error("Expected a saved option set");
    const option = saved.snapshot.options[0];
    const selection = { option_set_id: saved.option_set_id, option_id: option.option_id };
    const promotion = await call(promote, selection);
    expect(promotion).toMatchObject({
      status: "preview",
      saved: false,
      summary: {
        option: { option_id: option.option_id, name: "Launch", total: 100.01 },
        destination: { mode: "create", quote_number: null },
      },
    });
    expect(promotion.review_url).toContain("/api/proposal-option-promotion?id=");
    const promotionId = proposalReviewId(promotion.review_url);
    expect(await state()).toEqual({ ...before, sets: 1, pending_promotions: [promotionId] });

    const promoted = await reviewProposalOptionPromotion(ownerId, promotionId, "save");
    if (promoted.status !== "saved") throw new Error("Expected a saved promotion");
    const confirmed = await state();
    expect(confirmed).toMatchObject({ quotes: 1, approvals: 0, promotions: 1 });
    vi.stubEnv("CLIENTOPS_PROPOSAL_ALTERNATIVES", "false");
    expect((await rpc(sales, prepare, input)).isError).toBe(true);
    expect((await rpc(sales, promote, selection)).isError).toBe(true);
    expect((await call(history, { opportunity_reference: "0".repeat(24) })).items).toEqual([]);
    expect((await call(history, filter)).items).toMatchObject([
      {
        option_set_id: saved.option_set_id,
        receipt: saved.receipt,
        opportunity_reference: input.opportunity_reference,
        promotions: [
          {
            receipt: promoted.receipt,
            option_id: option.option_id,
            quote_number: promoted.quote_number,
          },
        ],
      },
    ]);
    expect(await state()).toEqual(confirmed);
  });
});
