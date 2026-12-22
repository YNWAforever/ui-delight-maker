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
import { managerQuotation, reviewQuotation } from "@/server/commands/quotation-draft.server";
import { reviewRenewalDraft } from "@/server/commands/renewal-draft.server";
import { reviewMessages } from "@/server/commands/message-review.server";
import { saveBrief } from "@/server/commands/sales-brief.server";
import { saveSalesQuote } from "@/server/commands/sales-quote.server";
import { campaignOperations } from "@/server/commands/campaign-operations.server";
import { approvalPreparationStep } from "@/server/commands/guided-quote-approval.server";
import {
  reviewClosure,
  sealReviewGuard,
  sealReviewGuardForSnapshot,
  type ReviewGuardClaims,
} from "@/server/commands/review-guard.server";
import * as database from "@/server/db/neon.server";
import { updateAccountContact } from "@/server/repositories/account-contacts";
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
  async function observedGuard(
    target: Target,
    connection = db,
    expectedReviewId: string | null = null,
  ) {
    const { key, owner, client } = access.leadConfig()!;
    const identity = { owner, client, consent: binding };
    const token = await sealReviewGuardForSnapshot(
      connection,
      { ...identity, key },
      {
        purpose: "client-session-preview",
        expectedReviewId,
        ...target,
        ...identity,
      },
    );
    if (!token) throw Error("Expected the observed review slot");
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
  async function deny(capability: string, type?: string, id?: string) {
    await sql(
      `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
       values($1,$2,'deny',$3,$4,'Disposable revocation',$5)`,
      f.owner,
      capability,
      type,
      id,
      manager,
    );
  }
  async function guardedResult(
    s: Scenario,
    review_guard: string,
    extra: Record<string, unknown> = {},
  ) {
    const r = await client.callTool({
      name: s.name,
      arguments: { ...s.fields, review_guard, ...extra },
    });
    if (r.isError) return { status: "unavailable" };
    return JSON.parse((r.content as { text: string }[])[0].text);
  }
  it.each([
    { make: briefCase, resource: "sales_lead_draft", capability: "leads.view", pending: false },
    { make: briefCase, resource: "sales_lead_draft", capability: "agents.run", pending: true },
    {
      make: quotationCase,
      resource: "sales_campaign_brief",
      capability: "campaigns.view",
      pending: true,
    },
    { make: quotationCase, resource: "sales_lead_draft", capability: "leads.view", pending: false },
    { make: quotationCase, resource: "sales_lead_draft", capability: "agents.run", pending: true },
  ])(
    "C1 rechecks $resource $capability before preparing or returning a preview (pending $pending)",
    async ({ make, resource, capability, pending }) => {
      const s = await make(),
        token = guard(s.target);
      if (pending) await call(s, { review_guard: token });
      const before = await rows(s);
      const id =
        resource === "sales_lead_draft" && s.target.parentKind === "campaign_brief"
          ? (
              await sql("select draft_id from sales_campaign_briefs where id=$1", s.target.parentId)
            )[0].draft_id
          : s.target.parentId;
      await deny(capability, resource, id);
      expect((await guardedResult(s, token)).status).toBe("unavailable");
      if (pending)
        expect(
          (await guardedResult(s, token, { ...s.change, replace_review_id: before[0].id })).status,
        ).toBe("unavailable");
      expect(await rows(s)).toEqual(before);
    },
  );
  it.each([
    ["sales_quotation_draft", "quotes.view"],
    ["sales_quotation_draft", "agents.run"],
    ["private_quotation", "approvals.view"],
    ["private_quotation", "agents.run"],
  ])(
    "C1 rejected revision rechecks %s %s after the guard was issued",
    async (resource, capability) => {
      const s = await quotationCase();
      const original = await call(s, {});
      const submitted = await reviewQuotation(f.owner, original.review_id, "submit");
      const draft = submitted.quotationId!;
      const { digest } = await managerQuotation(manager, draft);
      await managerQuotation(manager, draft, { action: "reject", digest, notes: "Revise scope" });
      const review_guard = await observedGuard({ ...s.target, step: await step(draft) });
      const saved = await rows(s);
      const before = await receipts();
      await sql("savepoint before_deny");
      await deny(capability, resource, draft);
      expect((await guardedResult(s, review_guard)).status).toBe("unavailable");
      expect(await rows(s)).toEqual(saved);
      await sql("rollback to savepoint before_deny");
      const revision = await call(s, { review_guard });
      expect(revision.status).toBe("awaiting_browser");
      const pending = await rows(s);
      await deny(capability, resource, draft);
      for (const extra of [{}, { ...s.change, replace_review_id: revision.review_id }])
        expect((await guardedResult(s, review_guard, extra)).status).toBe("unavailable");
      expect(await rows(s)).toEqual(pending);
      expect(await receipts()).toEqual(before);
    },
  );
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
    "keeps a $name review open for an hour and tells only its owner how it closed",
    async ({ make }) => {
      const s = await make(),
        kind = s.target.parentKind as keyof typeof close,
        { review_id: id } = await call(s, {});
      const closure = (owner = f.owner) => reviewClosure(owner, id, kind, db);
      const [{ minutes }] = await sql(
        `select extract(epoch from expires_at-clock_timestamp())/60 minutes from ${s.table} where id=$1`,
        id,
      );
      expect(Number(minutes)).toBeGreaterThan(58);
      expect(Number(minutes)).toBeLessThanOrEqual(60);
      expect(await closure()).toBeNull();
      for (const [change, expected] of [
        ["state='superseded',sealed=null", "replaced"],
        ["expires_at=clock_timestamp()-interval '1 second'", "expired"],
      ]) {
        await sql("savepoint closed");
        await sql(`update ${s.table} set ${change} where id=$1`, id);
        expect(await closure()).toBe(expected);
        expect(await closure(f.other.actor.profileId)).toBeNull();
        await sql("rollback to closed");
      }
      await close[kind](f.owner, id, "cancel");
      expect(await closure()).toBe("cancelled");
    },
  );
  it.each(scenarios.map((make) => ({ name: make.name, make })))(
    "R3 expired $name guard stays gone after independent preparation",
    async ({ make }) => {
      const s = await make(),
        before = await receipts();
      const expired = await observedGuard(s.target);
      const first = await call(s, { review_guard: expired });
      await sql(
        `update ${s.table} set expires_at=clock_timestamp()-interval '1 second' where id=$1`,
        first.review_id,
      );
      expect((await call(s, { review_guard: expired })).status).toBe("gone");
      const fresh = await observedGuard(s.target),
        peer = await observedGuard(s.target);
      const winner = await call(s, { review_guard: fresh });
      expect(winner.status).toBe("awaiting_browser");
      expect(winner.review_id).not.toBe(first.review_id);
      const pending = await rows(s);
      for (const extra of [{}, { ...s.change, replace_review_id: winner.review_id }]) {
        const rejected = await call(s, { review_guard: expired, ...extra });
        expect.soft(["gone", "conflict"]).toContain(rejected.status);
        expect.soft(Object.keys(rejected).sort()).toEqual(["message", "status"]);
      }
      expect((await rows(s)).map((r) => r.state).sort()).toEqual(["pending", "superseded"]);
      expect(await rows(s)).toEqual(pending);
      expect(await call(s, { review_guard: fresh })).toEqual(winner);
      expect(await call(s, { review_guard: peer })).toEqual(winner);
      const replacement = await call(s, {
        review_guard: fresh,
        ...s.change,
        replace_review_id: winner.review_id,
      });
      expect(replacement.status).toBe("awaiting_browser");
      expect(await call(s, { review_guard: peer, ...s.change })).toEqual(replacement);
      expect(["gone", "conflict"]).toContain(
        (await call(s, { review_guard: expired, ...s.change })).status,
      );
      const pin = await observedGuard(s.target, db, replacement.review_id);
      const second = await call(s, { review_guard: pin, replace_review_id: replacement.review_id });
      expect(second.status).toBe("awaiting_browser");
      expect(await call(s, { review_guard: fresh })).toEqual(second);
      expect(await call(s, { review_guard: peer })).toEqual(second);
      expect(["gone", "conflict"]).toContain((await call(s, { review_guard: expired })).status);
      await close[s.target.parentKind as keyof typeof close](f.owner, second.review_id, "cancel");
      expect((await call(s, { review_guard: fresh })).status).toBe("gone");
      expect(await receipts()).toEqual(before);
    },
  );
  it("I5 seals an empty snapshot after an invisible insert and rejects replay after cancellation", async () => {
    const s = leadCase();
    const actors = [f.owner, f.other.actor.profileId, f.restricted.actor.profileId, manager];
    const reader = await pool.connect();
    await db.query("commit");
    try {
      await db.query("begin");
      const a = await observedGuard(s.target);
      const first = await call(s, { review_guard: a });
      const [inserted] = await rows(s);
      await reader.query("begin isolation level repeatable read, read only");
      const visible = await reader.query(
        "select id from sales_lead_reviews where owner_id=$1 and match_digest=$2",
        [f.owner, s.target.parentId],
      );
      expect(visible.rows).toHaveLength(0);
      if (Date.now() <= inserted.created_at.getTime())
        await new Promise((resolve) => setTimeout(resolve, 2));
      expect(Date.now()).toBeGreaterThan(inserted.created_at.getTime());
      const b = await observedGuard(s.target, reader);
      await reader.query("commit");
      await db.query("commit");
      await db.query("begin");
      expect(await call(s, { review_guard: b })).toEqual(first);
      await reviewLeadDraft(f.owner, first.review_id, "cancel");
      await db.query("commit");
      await db.query("begin");
      expect((await call(s, { review_guard: b })).status).toBe("gone");
      expect(await rows(s)).toMatchObject([{ state: "cancelled", id: first.review_id }]);
      expect(await receipts()).toHaveLength(0);
      expect((await call(s, { review_guard: await observedGuard(s.target) })).status).toBe(
        "awaiting_browser",
      );
    } finally {
      await reader.query("rollback");
      reader.release();
      await db.query("rollback");
      await sql("delete from sales_lead_reviews where owner_id=$1", f.owner);
      await sql("delete from profiles where id=any($1::text[])", actors);
    }
  });
  it.each(scenarios.map((make) => ({ name: make.name, make })))(
    "I5 $name reuses a replacement past its superseded predecessor deadline",
    async ({ make }) => {
      const s = await make(),
        review_guard = await observedGuard(s.target);
      const before = await receipts();
      const first = await call(s, { review_guard });
      const replace = { review_guard, ...s.change, replace_review_id: first.review_id };
      const next = await call(s, replace);
      expect(next.status).toBe("awaiting_browser");
      await sql(
        `update ${s.table} set expires_at=clock_timestamp()-interval '1 second' where id=$1 and state='superseded'`,
        first.review_id,
      );
      const pending = await rows(s);
      expect((await call(s, replace)).status).toBe("awaiting_browser");
      expect(await call(s, { review_guard, ...s.change })).toEqual(next);
      expect(await rows(s)).toEqual(pending);
      expect(await receipts()).toEqual(before);
    },
  );
  const close = {
    lead: reviewLeadDraft,
    lead_draft: reviewCampaignBrief,
    campaign_brief: reviewQuotation,
    engagement: reviewRenewalDraft,
    campaign: reviewMessages,
  };
  it.each(scenarios.map((make) => ({ name: make.name, make })))(
    "I5 $name cannot replay an empty expectation after cancellation or expiry",
    async ({ make }) => {
      const s = await make(),
        token = await observedGuard(s.target),
        peer = await observedGuard(s.target),
        before = await receipts();
      const first = await call(s, { review_guard: token });
      expect((await call(s, { review_guard: peer })).review_id).toBe(first.review_id);
      await close[s.target.parentKind as keyof typeof close](f.owner, first.review_id, "cancel");
      for (const review_guard of [token, peer]) {
        expect((await call(s, { review_guard })).status).toBe("gone");
      }
      expect(await rows(s)).toMatchObject([{ state: "cancelled", sealed: null }]);
      const fresh = await observedGuard(s.target);
      const second = await call(s, { review_guard: fresh });
      expect(second.status).toBe("awaiting_browser");
      expect(second.review_id).not.toBe(first.review_id);
      await sql(
        `update ${s.table} set expires_at=clock_timestamp()-interval '1 second' where id=$1`,
        second.review_id,
      );
      expect((await call(s, { review_guard: fresh })).status).toBe("gone");
      expect((await call(s, { review_guard: await observedGuard(s.target) })).status).toBe(
        "awaiting_browser",
      );
      expect((await rows(s)).filter((r) => r.state === "pending")).toHaveLength(1);
      expect(await receipts()).toEqual(before);
    },
  );
  it("I5 an unrelated standalone cleanup cannot erase recent closed review evidence", async () => {
    const s = leadCase(),
      review_guard = guard(s.target);
    const first = await call(s, { review_guard });
    await sql(
      "update sales_lead_reviews set created_at=clock_timestamp()-interval '65 minutes',expires_at=clock_timestamp()-interval '1 second' where id=$1",
      first.review_id,
    );
    await call(s, { company: "Another disposable company" });
    expect((await call(s, { review_guard })).status).toBe("gone");
    expect((await rows(s)).find((r) => r.id === first.review_id)?.sealed).toBeNull();
  });
  it("I5 only issues a snapshot guard when the observed pending identity matches the focus", async () => {
    const s = leadCase();
    const token = await observedGuard(s.target);
    const first = await call(s, { review_guard: token });
    await expect(observedGuard(s.target)).rejects.toThrow("Expected the observed review slot");
    await expect(observedGuard(s.target, db, randomUUID())).rejects.toThrow(
      "Expected the observed review slot",
    );
    const pin = await observedGuard(s.target, db, first.review_id);
    expect(await call(s, { review_guard: pin })).toEqual(first);
    await reviewLeadDraft(f.owner, first.review_id, "cancel");
    const next = await call(s, { review_guard: await observedGuard(s.target) });
    expect(next.review_id).not.toBe(first.review_id);
    expect((await call(s, { review_guard: token })).status).toBe("conflict");
  });
  it.each(["lead", "renewal", "approval"])(
    "I5 returns gone for an aged-out %s guard without retained rows",
    async (family) => {
      const s =
        family === "approval"
          ? (await approvalCase()).s
          : family === "renewal"
            ? await renewalCase()
            : leadCase();
      const earlier = Date.now() - 61 * 60_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(earlier);
      let review_guard: string;
      try {
        review_guard = guard(s.target);
      } finally {
        clock.mockRestore();
      }
      expect((await call(s, { review_guard })).status).toBe("gone");
      expect(await rows(s)).toHaveLength(0);
    },
  );
  it("I3 hides opportunity existence from a wrong guard and a reassigned engagement", async () => {
    const s = await renewalCase(),
      id = s.target.parentId;
    const tokens = [
      guard(s.target, { parentId: randomUUID() }),
      guard(s.target, { step: "f".repeat(24) }),
      "invalid",
    ];
    const issued = guard(s.target);
    const before = [];
    for (const token of tokens) before.push(await guardedResult(s, token));
    await sql(
      "insert into deals(name,owner,renewal_engagement_id) values('Disposable opportunity',$1,$2)",
      f.owner,
      id,
    );
    for (const [i, token] of tokens.entries()) {
      expect(await guardedResult(s, token)).toEqual(before[i]);
    }
    expect((await call(s, { review_guard: issued })).status).toBe("gone");
    await sql("update engagements set owner=$1 where id=$2", f.other.actor.profileId, id);
    const inaccessible = await guardedResult(s, issued);
    expect(["conflict", "unavailable"]).toContain(inaccessible.status);
    await sql("delete from deals where renewal_engagement_id=$1", id);
    expect(await guardedResult(s, issued)).toEqual(inaccessible);
    expect(await rows(s)).toEqual([]);
  });
  it.each(["leads.create", "agents.run", "engagements.view"])(
    "I3 respects fresh renewal denial for %s",
    async (capability) => {
      const s = await renewalCase(),
        token = guard(s.target);
      await call(s, { review_guard: token });
      const before = await rows(s);
      if (capability === "leads.create") await deny(capability);
      else await deny(capability, "engagement", s.target.parentId);
      const response = await guardedResult(s, token);
      expect(["unavailable", "conflict"]).toContain(response.status);
      expect(response).not.toHaveProperty("preview");
      expect(await rows(s)).toEqual(before);
    },
  );
  it.each(["logistics", "recording", "thanks"])(
    "I4 reuses the actual focused %s link ahead of new invitations and callbacks",
    async (purpose) => {
      const s = await messageCase(),
        campaign = s.target.parentId,
        session = s.target.sessionId!;
      if (purpose !== "logistics") {
        vi.stubEnv("CLIENTOPS_CALLBACK_PREVIEW", "true");
        await sql(
          "update campaign_sessions set starts_at=now()-interval '3 hours',ends_at=now()-interval '2 hours',attendance_imported_at=now(),finalized_at=now() where id=$1",
          session,
        );
        const person = randomUUID();
        await sql(
          "insert into campaign_members(id,campaign_id,follow_up_owner,follow_up_status) values($1,$2,$3,'not_started')",
          person,
          campaign,
          f.owner,
        );
        await sql(
          "insert into campaign_private_people(member_id,campaign_id,display_name,email) values($1,$2,'Disposable guest','guest@example.invalid')",
          person,
          campaign,
        );
        await sql(
          "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation) values($1,$2,$3,'registered','attended',true)",
          session,
          campaign,
          person,
        );
        const ops = await campaignOperations(f.owner, {
          campaign_id: campaign,
          session_id: session,
        });
        expect("callbacks" in ops && ops.callbacks.length).toBe(1);
      }
      s.fields.purpose = purpose;
      const original = await call(s, {});
      expect(original.status).toBe("awaiting_browser");
      const focused = await step(session, original.review_id);
      const review_guard = guard(s.target, {
        purposeKey: purpose,
        step: focused,
        expectedReviewId: original.review_id,
      });
      expect((await call(s, { review_guard })).status).toBe("awaiting_browser");
      expect(await call(s, { review_guard })).toEqual(original);
      expect((await call(s, { review_guard, ...s.change })).status).toBe("conflict");
      expect(await rows(s)).toHaveLength(1);
    },
  );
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
      const pin = await observedGuard(s.target, db, first.review_id);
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
  it.each(["first preparation", "replacement", "replacement at equal counts"])(
    "R4 refuses a guarded %s when the contact changes between audience reads",
    async (attempt) => {
      const s = await messageCase(),
        account = randomUUID(),
        contact = randomUUID(),
        email = contact + "@example.invalid",
        alternate = account + "@example.invalid";
      await sql(
        "insert into accounts(id,name,account_owner) values($1,$2,$3)",
        account,
        account,
        f.owner,
      );
      await sql(
        "insert into account_contacts(id,account_id,name,email) values($1,$2,'Guest',$3)",
        contact,
        account,
        email,
      );
      await sql(
        "insert into campaign_members(campaign_id,account_id,contact_id) values($1,$2,$3)",
        s.target.parentId,
        account,
        contact,
      );
      await sql(
        "insert into campaign_channel_permissions(endpoint,channel,purpose,permitted,source) values($1,'email','invitation',true,'Test'),($2,'email','invitation',true,'Test')",
        email,
        alternate,
      );
      const review_guard = await observedGuard({
        ...s.target,
        step: await step(s.target.sessionId!),
      });
      const original = attempt === "first preparation" ? null : await call(s, { review_guard });
      if (original)
        expect(original).toMatchObject({ status: "awaiting_browser", eligibility: { email: 1 } });
      const before = await rows(s),
        tickets = await receipts();
      // The preview will see a different audience from the one that issued the guard.
      await updateAccountContact(
        contact,
        attempt === "replacement at equal counts" ? { email: alternate } : { active: false },
        db,
      );
      const writer = await pool.connect();
      await db.query("commit");
      try {
        // The guarded command takes the grant FOR SHARE after reading the preview.
        // Restore the original audience only once PostgreSQL confirms that wait.
        await writer.query("begin");
        await writer.query("select 1 from campaign_pilot_access where profile_id=$1 for update", [
          f.owner,
        ]);
        const [{ pid }] = await sql("select pg_backend_pid() pid");
        await db.query("begin");
        vi.mocked(database.transaction).mockImplementationOnce((work) => work(db));
        const pending = call(s, {
          review_guard,
          ...s.change,
          replace_review_id: original?.review_id,
        });
        try {
          await vi.waitFor(
            async () => {
              const { rows } = await writer.query(
                "select pg_backend_pid()=any(pg_blocking_pids($1)) blocked",
                [pid],
              );
              expect(rows[0].blocked).toBe(true);
            },
            { timeout: 5000 },
          );
          await updateAccountContact(contact, { active: true, email }, writer);
          await writer.query("commit");
        } catch (error) {
          await writer.query("rollback");
          await pending;
          throw error;
        }
        const result = await pending;
        await db.query("commit");
        expect(result.status).toBe("conflict");
        expect(Object.keys(result).sort()).toEqual(["message", "status"]);
        expect(await rows(s)).toEqual(before);
        expect(await receipts()).toEqual(tickets);
        if (original) {
          expect(await reviewMessages(f.owner, original.review_id)).toMatchObject({
            copy: { id: original.review_id },
            summary: { email: 1 },
          });
        } else {
          // Bypass the fixture's isolation override for the standalone path too.
          await db.query("begin");
          vi.mocked(database.transaction).mockImplementationOnce((work) => work(db));
          expect(await call(s, {})).toMatchObject({
            status: "awaiting_browser",
            eligibility: { email: 1 },
          });
          expect(await sql("show transaction_isolation")).toEqual([
            { transaction_isolation: "repeatable read" },
          ]);
        }
      } finally {
        writer.release();
        await db.query("rollback");
        await sql("delete from campaign_message_reviews where owner_id=$1", f.owner);
        await sql("delete from campaigns where id=$1", s.target.parentId);
        await sql("delete from campaign_pilot_access where profile_id=$1", f.owner);
        await sql(
          "delete from campaign_channel_permissions where endpoint in ($1,$2)",
          email,
          alternate,
        );
        await sql("delete from accounts where id=$1", account);
        await sql("delete from profiles where id=any($1::text[])", [
          f.owner,
          f.other.actor.profileId,
          f.restricted.actor.profileId,
          manager,
        ]);
      }
    },
  );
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
  async function approvalCase() {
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
    return { s, q };
  }
  function shortApprovalDeadline() {
    // The database forbids editing an approval deadline, so shorten the first insert.
    // Keep the rollback fixture's isolation handling. Its transaction already
    // contains the setup reads when the preparation command starts.
    const fixture = vi.mocked(database.transaction).getMockImplementation()!;
    vi.mocked(database.transaction).mockImplementationOnce((work) =>
      fixture((connection) =>
        work({
          query: (text, values) =>
            connection.query(
              text.includes("insert into guided_quote_approval_reviews(")
                ? text.replace("interval '30 minutes'", "interval '2 seconds'")
                : text,
              values,
            ),
        }),
      ),
    );
  }
  it("R3 expired approval guard cannot reuse or replace a fresh approval", async () => {
    const { s, q } = await approvalCase(),
      before = await receipts();
    const expired = await observedGuard(s.target);
    shortApprovalDeadline();
    const first = await call(s, { review_guard: expired });
    const [row] = await sql(
      "select extract(epoch from expires_at-clock_timestamp()) remaining from guided_quote_approval_reviews where id=$1",
      first.review_id,
    );
    expect(Number(row.remaining)).toBeLessThan(3);
    await sql("select pg_sleep($1)", Number(row.remaining) + 0.01);
    expect((await call(s, { review_guard: expired })).status).toBe("gone");
    const fresh = await observedGuard(s.target),
      peer = await observedGuard(s.target);
    const winner = await call(s, { review_guard: fresh });
    expect(winner.status).toBe("awaiting_browser");
    const original = await rows(s);
    const retry = await call(s, { review_guard: expired });
    expect.soft(["gone", "conflict"]).toContain(retry.status);
    expect.soft(Object.keys(retry).sort()).toEqual(["message", "status"]);
    expect(await call(s, { review_guard: fresh })).toEqual(winner);
    expect(await call(s, { review_guard: peer })).toEqual(winner);
    const other = (await f.actor("manager")).actor.profileId;
    await sql(
      "update sales_quote_reviewer_assignments set reviewer_id=$1 where quote_id=$2",
      other,
      q.id,
    );
    await sql("update profiles set manager_profile_id=$1 where id=$2", other, f.owner);
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", other);
    const rejected = await call(s, { review_guard: expired, replace_review_id: winner.review_id });
    expect(["conflict", "gone"]).toContain(rejected.status);
    expect(await rows(s)).toEqual(original);
    const replacement = await call(s, { review_guard: fresh, replace_review_id: winner.review_id });
    expect(replacement.status).toBe("awaiting_browser");
    expect(await call(s, { review_guard: peer })).toEqual(replacement);
    expect(["gone", "conflict"]).toContain((await call(s, { review_guard: expired })).status);
    const pin = await observedGuard(s.target, db, replacement.review_id);
    expect(await call(s, { review_guard: pin })).toEqual(replacement);
    const consent = "e".repeat(64);
    vi.mocked(access.leadConsent).mockResolvedValue(consent);
    const rotated = guard(s.target, { consent, expectedReviewId: replacement.review_id });
    expect((await call(s, { review_guard: rotated })).status).toBe("conflict");
    expect(await receipts()).toEqual(before);
  });
  it("I5 reuses an approval replacement past its superseded predecessor deadline", async () => {
    const { s, q } = await approvalCase();
    const review_guard = await observedGuard(s.target);
    const before = await receipts();
    shortApprovalDeadline();
    const first = await call(s, { review_guard });
    const other = (await f.actor("manager")).actor.profileId;
    await sql(
      "update sales_quote_reviewer_assignments set reviewer_id=$1 where quote_id=$2",
      other,
      q.id,
    );
    await sql("update profiles set manager_profile_id=$1 where id=$2", other, f.owner);
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", other);
    const replace = { review_guard, replace_review_id: first.review_id };
    const next = await call(s, replace);
    expect(next.status).toBe("awaiting_browser");
    const [row] = await sql(
      "select extract(epoch from expires_at-clock_timestamp()) remaining from guided_quote_approval_reviews where id=$1 and state='superseded'",
      first.review_id,
    );
    expect(Number(row.remaining)).toBeGreaterThan(0);
    expect(Number(row.remaining)).toBeLessThan(3);
    await sql("select pg_sleep($1)", Number(row.remaining) + 0.01);
    const pending = await rows(s);
    expect((await call(s, replace)).status).toBe("awaiting_browser");
    expect(await call(s, { review_guard })).toEqual(next);
    expect(await rows(s)).toEqual(pending);
    expect(await receipts()).toEqual(before);
  });
  it("I5 binds an empty guard to the closed approval attempt", async () => {
    const { s } = await approvalCase();
    const review_guard = guard(s.target);
    const first = await call(s, { review_guard });
    await sql(
      "update guided_quote_approval_reviews set state='cancelled' where id=$1",
      first.review_id,
    );
    expect((await call(s, { review_guard })).status).toBe("gone");
    expect((await call(s, { review_guard: await observedGuard(s.target) })).status).toBe(
      "awaiting_browser",
    );
    expect((await rows(s)).map((r) => r.state).sort()).toEqual(["cancelled", "pending"]);
  });
  it("I6 refuses both reuse and replacement after approval consent rotates", async () => {
    const { s, q } = await approvalCase();
    const review_guard = guard(s.target);
    const first = await call(s, { review_guard });
    expect(first.status).toBe("awaiting_browser");
    expect(first.review_id).toMatch(
      /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/,
    );
    expect(await call(s, { review_guard })).toEqual(first);
    expect(
      await call(s, { review_guard: guard(s.target, { expectedReviewId: first.review_id }) }),
    ).toEqual(first);
    const original = await rows(s);
    const consent = "d".repeat(64);
    vi.mocked(access.leadConsent).mockResolvedValue(consent);
    const rotated = guard(s.target, { consent, expectedReviewId: first.review_id });
    for (const token of [review_guard, rotated, guard(s.target, { consent })]) {
      const r = await call(s, { review_guard: token });
      expect.soft(r.status).toBe("conflict");
      expect.soft(Object.keys(r).sort()).toEqual(["message", "status"]);
    }
    const other = (await f.actor("manager")).actor.profileId;
    await sql(
      "update sales_quote_reviewer_assignments set reviewer_id=$1 where quote_id=$2",
      other,
      q.id,
    );
    await sql("update profiles set manager_profile_id=$1 where id=$2", other, f.owner);
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", other);
    expect(
      (await call(s, { review_guard: rotated, replace_review_id: first.review_id })).status,
    ).toBe("conflict");
    expect(await rows(s)).toEqual(original);
  });
  it("I6 preserves standalone approval reuse and fails closed for unproven pending provenance", async () => {
    const { s } = await approvalCase();
    const first = await call(s, {});
    expect(await call(s, {})).toEqual(first);
    expect((await call(s, { review_guard: guard(s.target) })).status).toBe("conflict");
    expect(await call(s, {})).toEqual(first);
  });
  it("guards approval_quote_number under its quote lock and retains approval link metadata", async () => {
    const { s, q } = await approvalCase();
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
    it.each(
      make === messageCase
        ? ["identical", "different", "I2 revoke campaign grant", "R3 pause before owner lock"]
        : ["identical", "different"],
    )(make.name + " serializes two waiting preparations, %s", async (race) => {
      const identical = race === "identical",
        revoking = race === "I2 revoke campaign grant";
      const s = await make(),
        review_guard = await observedGuard(s.target);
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
        if (race === "R3 pause before owner lock") {
          // Pause the delayed command after acquiring a real PostgreSQL snapshot
          // in the consent read, before draftAccess locks the sales profile.
          let created: string | undefined;
          vi.mocked(access.leadConsent).mockImplementationOnce(async (owner, connection) => {
            await connection.query("select pg_current_snapshot()");
            const first = await call(s, { review_guard });
            created = first.review_id;
            await reviewMessages(owner, created, "cancel");
            return binding;
          });
          const delayed = await call(s, { review_guard });
          expect(pids.size).toBeGreaterThanOrEqual(2);
          expect(created).toBeTruthy();
          expect(delayed.status).toBe("gone");
          expect(await rows(s)).toMatchObject([{ id: created, state: "cancelled", sealed: null }]);
          const fresh = await observedGuard(s.target);
          const next = await call(s, { review_guard: fresh });
          expect(next.status).toBe("awaiting_browser");
          expect(await call(s, { review_guard: fresh })).toEqual(next);
          expect(await receipts()).toEqual(before);
          return;
        }
        // A third connection holds the actual owner lock shared by every command.
        await db.query("begin");
        await sql("select id from profiles where id=$1 for update", f.owner);
        const pending = Promise.allSettled([
          guardedResult(s, review_guard),
          guardedResult(s, review_guard, identical ? {} : s.change),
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
          if (revoking)
            await sql(
              "update campaign_pilot_access set can_prepare=false where profile_id=$1",
              f.owner,
            );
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
        if (revoking) {
          expect(replies.map((r) => r.status)).toEqual(["unavailable", "unavailable"]);
          expect(await rows(s)).toHaveLength(0);
          expect(await receipts()).toEqual(before);
          return;
        }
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
    });
  }
});
