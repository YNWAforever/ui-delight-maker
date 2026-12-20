import { createHash, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import { loadClientSessionCatalog } from "@/server/native-ops/client-session-directory.server";
import {
  prepareLeadDraft,
  reviewLeadDraft,
  leadMatchDigest,
  leadPreparationStep,
} from "@/server/commands/lead-draft.server";
import { prepareCampaignBrief, reviewCampaignBrief } from "@/server/commands/campaign-brief.server";
import { saveBrief } from "@/server/commands/sales-brief.server";
import { saveSalesQuote } from "@/server/commands/sales-quote.server";
import { approvalPreparationStep } from "@/server/commands/guided-quote-approval.server";
import { sealReviewGuard, type ReviewGuardClaims } from "@/server/commands/review-guard.server";
import * as database from "@/server/db/neon.server";
import { readCommercialSalesEvidence } from "@/server/native-ops/client-session-commercial.server";
import * as access from "../lead-draft-access.server";
import { registerLeadTools } from "../lead-drafts.server";
import { registerBriefTools } from "../campaign-brief.server";
import { registerQuotationTools } from "../quotation-drafts.server";
import { registerRenewalDraftTools } from "../renewal-drafts.server";
import { registerCampaignOps } from "../campaign-operations.server";
import {
  binding,
  clientSessionActors,
  clientSessionPool,
  sessionTestTransaction,
} from "./client-session-fixture";

const lead = {
  company: "Disposable  Workshop",
  source: "email" as const,
  enquiry: "Plan a webinar",
  next_step: "Agree scope",
};
const brief = {
  title: "One  webinar",
  objective: "Registrations",
  audience: "Local teams",
  deliverables: "Invitation",
  timeline: "March",
  kpis: "Attendance",
  budget: "Unknown",
  email_subject: "Workshop",
  email_body: "Register",
  whatsapp_message: "Join",
  reminders: "Once",
  registration_plan: "Form",
  attendance_plan: "Register",
  open_questions: "Date",
};
type Target = Pick<
  ReviewGuardClaims,
  "parentKind" | "parentId" | "step" | "sessionId" | "purposeKey"
>;
type Scenario = {
  name: string;
  table: string;
  target: Target;
  fields: Record<string, unknown>;
  change: Record<string, unknown>;
};
type Reply = {
  status: string;
  review_id: string;
  review_url?: string;
  approval_review_url?: string;
  expires_at?: string;
  approval_review_expires_at?: string;
};

describe.runIf(!!process.env.DATABASE_TEST_URL)("guarded review preparation", () => {
  let pool: Pool,
    db: PoolClient,
    f: Awaited<ReturnType<typeof clientSessionActors>>,
    manager: string;
  let ctx: McpToolContext, client: Client;
  const sql = async (query: string, ...args: unknown[]) => (await db.query(query, args)).rows;
  beforeAll(async () => {
    pool = await clientSessionPool(true);
  }, 60000);
  beforeEach(async () => {
    db = await sessionTestTransaction(pool);
    f = await clientSessionActors(db);
    manager = (await f.actor("manager")).actor.profileId;
    await sql("update profiles set manager_profile_id=$1 where id=$2", manager, f.owner);
    const clientId = "disposable-reader";
    vi.stubEnv("CLIENTOPS_LEAD_DRAFT_CLIENT", createHash("sha256").update(clientId).digest("hex"));
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", manager);
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_SIGNER", "ab".repeat(32));
    for (const flag of [
      "SALES_ACTIONS",
      "CAMPAIGN_OPERATIONS",
      "CAMPAIGN_MESSAGE_REVIEWS",
      "RENEWAL_PLANNER",
      "RENEWAL_DRAFTS",
      "QUOTATION_QUOTE_PILOT",
      "GUIDED_QUOTE_DECISIONS",
      "GUIDED_APPROVAL_SUBMISSION",
    ])
      vi.stubEnv("CLIENTOPS_" + flag, "true");
    ctx = {
      authorization: f.sales,
      session: f.sales.session,
      credential: { kind: "oauth", clientId },
      tokenName: "fixture",
      scopes: ["read"],
    };
    const server = new McpServer({ name: "local", version: "1" });
    for (const register of [
      registerLeadTools,
      registerBriefTools,
      registerQuotationTools,
      registerRenewalDraftTools,
      registerCampaignOps,
    ])
      register(server, ctx);
    client = new Client({ name: "local", version: "1" });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await server.connect(left);
    await client.connect(right);
  });
  afterEach(async () => {
    await client?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await db.query("rollback");
    db.release();
  });
  afterAll(async () => {
    await pool?.end();
  });
  function guard(target: Target, changes: Partial<ReviewGuardClaims> = {}) {
    const { key, owner, client } = access.leadConfig()!;
    const identity = { owner, client, consent: binding, ...changes };
    const token = sealReviewGuard(
      { owner: identity.owner, client: identity.client, consent: identity.consent, key },
      { purpose: "client-session-preview", expectedReviewId: null, ...target, ...identity },
    );
    if (!token) throw Error("Expected a sealed guard");
    return token;
  }
  async function call(s: Scenario, args: Record<string, unknown>): Promise<Reply> {
    const response = await client.callTool({ name: s.name, arguments: { ...s.fields, ...args } });
    if (response.isError) throw Error("MCP preparation refused");
    const result = JSON.parse((response.content as { text: string }[])[0].text);
    expect(result).not.toHaveProperty("review_guard");
    return result;
  }
  async function step(id: string, pendingId?: string) {
    const catalog = await loadClientSessionCatalog(f.sales, db, f.day);
    const projection = await readCommercialSalesEvidence(f.sales, db, f.day, catalog);
    const row = projection.evidence.find((e) => e.locator.id === id);
    if (pendingId) {
      if (!row?.step?.link || row.step.expectation?.review_id !== pendingId)
        throw Error("Expected the selected pending review");
    } else if (!row?.step?.call)
      throw Error(
        "Expected an actionable step: " + (row?.step?.action ?? projection.unavailable.join(",")),
      );
    return row.step.key;
  }
  function leadCase(): Scenario {
    const { key } = access.leadConfig()!;
    const parentId = leadMatchDigest(key, f.owner, lead.company);
    return {
      name: "prepare_lead_draft",
      table: "sales_lead_reviews",
      fields: lead,
      change: { next_step: "Plan venue" },
      target: { parentKind: "lead", parentId, step: leadPreparationStep(f.owner, parentId) },
    };
  }
  async function briefCase(): Promise<Scenario> {
    const saved = await reviewLeadDraft(
      f.owner,
      (await prepareLeadDraft(f.owner, lead)).review_id,
      "save",
    );
    const [{ id }] = await sql(
      "select id from sales_lead_drafts where receipt_id=$1",
      saved.receipt,
    );
    return {
      name: "prepare_campaign_brief",
      table: "sales_campaign_brief_reviews",
      fields: { ...brief, lead_receipt: saved.receipt },
      change: { whatsapp_message: "Different message" },
      target: { parentKind: "lead_draft", parentId: id, step: await step(id) },
    };
  }
  async function quotationCase(): Promise<Scenario> {
    const source = await briefCase();
    const preview = await prepareCampaignBrief(f.owner, {
      ...brief,
      lead_receipt: String(source.fields.lead_receipt),
    });
    const saved = await reviewCampaignBrief(f.owner, preview.review_id, "save");
    const [{ id }] = await sql(
      "select id from sales_campaign_briefs where receipt_id=$1",
      saved.receipt,
    );
    const line = {
      service: "Copy",
      description: "Invitation",
      quantity: 1,
      unit_price: 3000,
      discount: 0,
      reason: "Custom scope",
    };
    return {
      name: "prepare_quotation_draft",
      table: "sales_quotation_reviews",
      fields: {
        campaign_receipt: saved.receipt,
        business_unit: "fimmick",
        currency: "HKD",
        valid_days: 30,
        payment_terms: "On delivery",
        rights: "One event",
        exclusions: "Sending",
        lines: [line],
      },
      change: { lines: [{ ...line, reason: "Changed justification" }] },
      target: { parentKind: "campaign_brief", parentId: id, step: await step(id) },
    };
  }
  async function renewalCase(): Promise<Scenario> {
    const account = randomUUID(),
      customer = randomUUID(),
      id = randomUUID(),
      product = randomUUID(),
      rate = randomUUID();
    await sql(
      "insert into accounts(id,name,account_owner) values($1,'Workshop '||$1::uuid::text,$2)",
      account,
      f.owner,
    );
    await sql(
      "insert into clients(id,company_name,account_owner,account_id) values($1,'Workshop',$2,$3)",
      customer,
      f.owner,
      account,
    );
    await sql(
      "insert into products(id,name,billing_type) values($1,'Support','retainer')",
      product,
    );
    await sql(
      "insert into engagements(id,client_id,product_id,owner,value,billing_period,renewal_date,status) values($1,$2,$3,$4,2000,'monthly',current_date+180,'active')",
      id,
      customer,
      product,
      f.owner,
    );
    await sql(
      "insert into pricing_templates(id,service,currency,unit_price,active) values($1,'Workshop service','HKD',500,true)",
      rate,
    );
    return {
      name: "prepare_renewal_draft",
      table: "sales_renewal_reviews",
      fields: {
        engagement_id: id,
        goal: "renew",
        title: "Renew support",
        objective: "Support",
        audience: "Teams",
        kpi: "One report",
        timeline: "Monthly",
        exclusions: "Ads",
        dependencies: "Access",
        rights: "Internal",
        payment_terms: "Advance",
        valid_days: 30,
        planned_budget: 3000,
        lines: [{ rate_id: rate, quantity: 1, description: "Support" }],
      },
      change: { planned_budget: 3200 },
      target: { parentKind: "engagement", parentId: id, step: await step(id) },
    };
  }
  async function messageCase(): Promise<Scenario> {
    const id = randomUUID(),
      session = randomUUID();
    await sql(
      "insert into campaign_pilot_access values($1,true,true,now()+interval '2 days')",
      f.owner,
    );
    await sql(
      "insert into campaigns(id,name,type,status,owner) values($1,'Disposable webinar','webinar','active',$2)",
      id,
      f.owner,
    );
    await sql(
      "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$2,'Workshop',now()+interval '2 days',now()+interval '3 days','Asia/Singapore')",
      session,
      id,
    );
    return {
      name: "prepare_campaign_messages",
      table: "campaign_message_reviews",
      fields: {
        campaign_id: id,
        session_id: session,
        purpose: "invitation",
        email_subject: "Webinar",
        email_body: "Register",
        whatsapp_body: "Join",
        call_to_action: "Register",
        timing: "Tomorrow",
      },
      change: { email_body: "Updated wording" },
      target: {
        parentKind: "campaign",
        parentId: id,
        sessionId: session,
        purposeKey: "invitation",
        step: await step(session),
      },
    };
  }
  const rows = (s: Scenario) =>
    sql(`select * from ${s.table} where owner_id=$1 order by id`, f.owner);
  const receipts = () =>
    sql("select id from command_receipts where actor_id=$1 order by id", f.owner);
  it("advertises both optional fields on each preparation", async () => {
    const { tools } = await client.listTools();
    for (const name of [
      "lead_draft",
      "campaign_brief",
      "quotation_draft",
      "renewal_draft",
      "campaign_messages",
    ]) {
      const schema = tools.find((t) => t.name === "prepare_" + name)?.inputSchema;
      for (const field of ["review_guard", "replace_review_id"]) {
        expect(schema?.properties).toHaveProperty(field);
        expect(schema?.required ?? []).not.toContain(field);
      }
    }
  });
  const scenarios = [leadCase, briefCase, quotationCase, renewalCase, messageCase];
  it.each(scenarios.map((make) => ({ name: make.name, make })))(
    "$name reuses, conflicts, replaces and refuses a stale guard",
    async ({ make }) => {
      const s = await make(),
        before = await receipts(),
        review_guard = guard(s.target);
      const first = await call(s, { review_guard });
      expect(first.status).toBe("awaiting_browser");
      expect(new URL(first.review_url!).searchParams.get("id")).toBe(first.review_id);
      const pending = await rows(s);
      expect(pending).toMatchObject([{ state: "pending", id: first.review_id }]);
      expect(first.expires_at).toBe(pending[0].expires_at.toISOString());
      const retry = await call(s, { review_guard });
      expect(retry).toEqual(first);
      const pin = guard(s.target, { expectedReviewId: first.review_id });
      expect(await call(s, { review_guard: pin })).toEqual(first);
      if (s.target.parentKind !== "lead") {
        const focused = await step(s.target.sessionId ?? s.target.parentId, first.review_id);
        const rechecked = guard(s.target, { expectedReviewId: first.review_id, step: focused });
        expect((await call(s, { review_guard: rechecked })).status).toBe("awaiting_browser");
        expect((await call(s, { review_guard: guard(s.target, { step: focused }) })).status).toBe(
          "conflict",
        );
      }
      for (const extra of [{}, { replace_review_id: randomUUID() }]) {
        const result = await call(s, { review_guard, ...s.change, ...extra });
        expect(Object.keys(result).sort()).toEqual(["message", "status"]);
        expect(result.status).toBe("conflict");
      }
      expect(await rows(s)).toEqual(pending);
      const next = await call(s, { review_guard, ...s.change, replace_review_id: first.review_id });
      expect(next.status).toBe("awaiting_browser");
      expect(next.review_id).not.toBe(first.review_id);
      expect(await rows(s)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: first.review_id, state: "superseded", sealed: null }),
          expect.objectContaining({ id: next.review_id, state: "pending" }),
        ]),
      );
      expect(await rows(s)).toHaveLength(2);
      expect((await call(s, { review_guard: pin, replace_review_id: next.review_id })).status).toBe(
        "conflict",
      );
      await sql(
        `update ${s.table} set expires_at=clock_timestamp()-interval '1 second' where id=$1`,
        next.review_id,
      );
      expect(
        (await call(s, { review_guard: guard(s.target, { expectedReviewId: next.review_id }) }))
          .status,
      ).toBe("gone");
      expect(await receipts()).toEqual(before);
      const standalone = await call(s, {});
      const later = await call(s, s.change);
      expect(later.review_id).not.toBe(standalone.review_id);
      expect((await rows(s)).filter((r) => r.state === "pending").map((r) => r.id)).toEqual([
        later.review_id,
      ]);
    },
  );
  it("keeps the guard out of the saved brief and reports gone after browser confirmation", async () => {
    const s = await briefCase();
    const review_guard = guard(s.target);
    const preview = await call(s, { review_guard });
    const focused = await step(s.target.parentId, preview.review_id);
    const pinned = guard(s.target, { step: focused, expectedReviewId: preview.review_id });
    const normalized = await call(s, { review_guard: pinned, title: "One webinar" });
    expect(normalized).toEqual(preview);
    const saved = await reviewCampaignBrief(f.owner, preview.review_id, "save");
    const [row] = await sql(
      "select brief from sales_campaign_briefs where receipt_id=$1",
      saved.receipt,
    );
    expect(row.brief.title).toBe("One webinar");
    expect(row.brief).not.toHaveProperty("review_guard");
    expect(row.brief).not.toHaveProperty("replace_review_id");
    expect((await call(s, { review_guard: pinned, ...s.change })).status).toBe("gone");
    expect(await rows(s)).toMatchObject([{ id: preview.review_id, state: "saved" }]);
  });
  it("checks the resolved parent, step, issuing reader and live consent even on retry", async () => {
    const s = leadCase(),
      review_guard = guard(s.target);
    await call(s, { review_guard });
    const pending = await rows(s);
    const reject = async (args: Record<string, unknown>) => {
      const r = await client.callTool({ name: s.name, arguments: { ...s.fields, ...args } });
      const text = (r.content as { text: string }[])[0].text;
      expect(r.isError || JSON.parse(text).status === "conflict").toBeTruthy();
      expect(text).not.toContain("review_url");
      expect(text).not.toContain(review_guard);
      expect(text).not.toContain(lead.company);
    };
    for (const wrong of [
      { owner: f.other.actor.profileId },
      { client: "1".repeat(64) },
      { consent: "2".repeat(64) },
      { parentKind: "lead_draft" as const },
      { parentId: "0".repeat(64) },
      { step: "9".repeat(24) },
      { purposeKey: "logistics" },
    ])
      await reject({ review_guard: guard(s.target, wrong) });
    await reject({ review_guard: review_guard + "a" });
    await reject({ review_guard, company: "Another business" });
    await reject({ replace_review_id: pending[0].id });
    await reject({ review_guard, claims: s.target });
    await expect(prepareLeadDraft(f.owner, { ...lead, review_guard })).rejects.toThrow();
    ctx.scopes = [];
    await reject({ review_guard });
    ctx.scopes = ["read"];
    vi.mocked(access.leadConsent).mockResolvedValueOnce("d".repeat(64));
    await reject({ review_guard });
    vi.mocked(access.leadConsent).mockRejectedValueOnce(Error("withdrawn"));
    await reject({ review_guard });
    vi.stubEnv("CLIENTOPS_LEAD_DRAFTS", "false");
    await reject({ review_guard });
    expect(await rows(s)).toEqual(pending);
  });
  it("does not reuse unreadable or foreign ciphertext or overwrite a different grant", async () => {
    const s = await briefCase(),
      review_guard = guard(s.target);
    const first = await call(s, { review_guard });
    await sql(
      "update sales_campaign_brief_reviews set sealed='unreadable' where id=$1",
      first.review_id,
    );
    expect((await call(s, { review_guard })).status).toBe("conflict");
    await sql(
      "update sales_campaign_brief_reviews set consent_digest=$1 where id=$2",
      "b".repeat(64),
      first.review_id,
    );
    expect((await call(s, { review_guard, replace_review_id: first.review_id })).status).toBe(
      "conflict",
    );
    expect(await rows(s)).toMatchObject([{ state: "pending", sealed: "unreadable" }]);
  });
  it("rejects a different message session or purpose and a changed report", async () => {
    const s = await messageCase(),
      review_guard = guard(s.target);
    await call(s, { review_guard });
    const original = await rows(s);
    for (const override of [{ sessionId: randomUUID() }, { purposeKey: "logistics" }])
      expect((await call(s, { review_guard: guard(s.target, override) })).status).toBe("conflict");
    await sql(
      "update campaign_sessions set report_version=report_version+1 where id=$1",
      s.target.sessionId,
    );
    expect((await call(s, { review_guard })).status).toBe("conflict");
    expect(await rows(s)).toEqual(original);
  });
  it("guards approval_quote_number under its quote lock and retains approval link metadata", async () => {
    const [{ id: leadId }] = await sql(
      "insert into leads(company_name,assigned_to,source,status) values('Disposable approval',$1,'email','new') returning id",
      f.owner,
    );
    const source = await saveBrief(f.sales, {
      leadId,
      version: 0,
      receiptId: randomUUID(),
      scope: {
        title: "Workshop",
        objective: "Enquiries",
        audience: "Retail",
        kpi: "300 enquiries",
        timeline: "March",
        exclusions: "Ads",
        dependencies: "Assets",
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
    const [{ id: templateId }] = await sql(
      "select id from quote_templates where active and business_unit='fimmick' order by id limit 1",
    );
    const q = await saveSalesQuote(f.sales, {
      briefId: source.id,
      version: 1,
      templateId,
      prices: [{ rateId: null, unitPrice: 1100, discount: 10, reason: "Private exception" }],
      paymentTerms: "30 days",
      validUntil: "2099-10-01",
      overBudget: false,
      receiptId: randomUUID(),
    });
    await sql(
      "insert into sales_quote_reviewer_assignments(quote_id,owner_id,reviewer_id,reason) values($1,$2,$3,'Disposable')",
      q.id,
      f.owner,
      manager,
    );
    const [{ number, digest }] = await sql(
      "select q.number,r.digest from quotes q join sales_quote_reviews r on r.quote_id=q.id where q.id=$1",
      q.id,
    );
    // The wrapper's owned-number lookup normally runs on the global connection.
    const query = database.queryOne;
    vi.spyOn(database, "queryOne").mockImplementation((text, values, connection) =>
      query(text, values, connection ?? db),
    );
    const s: Scenario = {
      name: "prepare_quotation_draft",
      table: "guided_quote_approval_reviews",
      fields: { approval_quote_number: number },
      change: {},
      target: {
        parentKind: "quote",
        parentId: q.id,
        step: approvalPreparationStep(f.owner, q.id, number, digest),
      },
    };
    const review_guard = guard(s.target),
      before = await receipts();
    const first = await call(s, { review_guard });
    expect(first.status).toBe("awaiting_browser");
    expect(new URL(first.approval_review_url!).searchParams.get("id")).toBe(first.review_id);
    expect(await call(s, { review_guard })).toEqual(first);
    const original = await rows(s);
    expect(
      (await call(s, { review_guard: guard(s.target, { parentId: randomUUID() }) })).status,
    ).toBe("conflict");
    vi.stubEnv("CLIENTOPS_QUOTATION_DRAFTS", "false");
    expect((await call(s, { review_guard })).status).toBe("blocked");
    vi.stubEnv("CLIENTOPS_QUOTATION_DRAFTS", "true");
    const other = (await f.actor("manager")).actor.profileId;
    await sql(
      "update sales_quote_reviewer_assignments set reviewer_id=$1 where quote_id=$2",
      other,
      q.id,
    );
    expect((await call(s, { review_guard })).status).toBe("blocked");
    await sql("update profiles set manager_profile_id=$1 where id=$2", other, f.owner);
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", other);
    expect((await call(s, { review_guard })).status).toBe("conflict");
    expect(await rows(s)).toEqual(original);
    const replacement = await call(s, { review_guard, replace_review_id: first.review_id });
    expect(replacement.status).toBe("awaiting_browser");
    expect(replacement.review_id).not.toBe(first.review_id);
    expect((await rows(s)).map((r) => r.state).sort()).toEqual(["pending", "superseded"]);
    expect(await receipts()).toEqual(before);
  });
  for (const make of scenarios) {
    it.each([true, false])(
      make.name + " serializes two waiting preparations, identical %s",
      async (identical) => {
        const s = await make(),
          review_guard = guard(s.target);
        const before = await receipts();
        const actors = [f.owner, f.other.actor.profileId, f.restricted.actor.profileId, manager];
        await db.query("commit");
        const pids = new Set<number>();
        vi.mocked(database.transaction).mockImplementation(async (work) => {
          const connection = await pool.connect();
          try {
            const {
              rows: [{ pid }],
            } = await connection.query("select pg_backend_pid() pid");
            pids.add(pid);
            await connection.query("begin");
            const value = await work(connection);
            await connection.query("commit");
            return value;
          } catch (e) {
            await connection.query("rollback");
            throw e;
          } finally {
            connection.release();
          }
        });
        try {
          // A third connection holds the actual owner lock shared by every command.
          await db.query("begin");
          await sql("select id from profiles where id=$1 for update", f.owner);
          const pending = Promise.allSettled([
            call(s, { review_guard }),
            call(s, { review_guard, ...(!identical && s.change) }),
          ]);
          let waiting = 0;
          try {
            for (let n = 0; n < 200 && waiting !== 2; n++) {
              await new Promise((resolve) => setTimeout(resolve, 10));
              const [{ count }] = await sql(
                "select count(*)::int count from unnest($1::int[]) pid where cardinality(pg_blocking_pids(pid))>0",
                [...pids],
              );
              waiting = count;
            }
          } finally {
            await db.query("commit");
          }
          const results = await pending;
          expect(waiting).toBe(2);
          expect(pids.size).toBeGreaterThanOrEqual(2);
          const replies = results.map((r) => {
            if (r.status === "rejected") throw r.reason;
            return r.value;
          });
          expect(replies.map((r) => r.status).sort()).toEqual([
            "awaiting_browser",
            identical ? "awaiting_browser" : "conflict",
          ]);
          if (identical) expect(replies[0]).toEqual(replies[1]);
          const winner = replies.find((r) => r.status === "awaiting_browser")!;
          expect(await rows(s)).toMatchObject([{ id: winner.review_id, state: "pending" }]);
          expect(await receipts()).toEqual(before);
        } finally {
          await sql(`delete from ${s.table} where owner_id=$1`, f.owner);
          if (s.target.parentKind === "campaign") {
            await sql("delete from campaign_sessions where id=$1", s.target.sessionId);
            await sql("delete from campaigns where id=$1", s.target.parentId);
            await sql("delete from campaign_pilot_access where profile_id=$1", f.owner);
          }
          if (s.target.parentKind === "engagement") {
            const [{ client_id, product_id }] = await sql(
              "delete from engagements where id=$1 returning client_id,product_id",
              s.target.parentId,
            );
            const [{ account_id }] = await sql(
              "delete from clients where id=$1 returning account_id",
              client_id,
            );
            await sql("delete from accounts where id=$1", account_id);
            await sql("delete from products where id=$1", product_id);
            await sql(
              "delete from pricing_templates where id=$1",
              (s.fields.lines as { rate_id: string }[])[0].rate_id,
            );
          }
          await sql("delete from profiles where id=any($1::text[])", actors);
          await sql(
            "delete from command_receipts where actor_id=$1 and scope in ('sales.lead.draft','sales.campaign.brief')",
            f.owner,
          );
        }
      },
    );
  }
});
