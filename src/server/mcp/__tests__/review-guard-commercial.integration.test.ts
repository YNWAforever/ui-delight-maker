import { createHash, randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import { loadClientSessionCatalog } from "@/server/native-ops/client-session-directory.server";
import * as directory from "@/server/native-ops/client-session-directory.server";
import { readCommercialSalesEvidence } from "@/server/native-ops/client-session-commercial.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import { linkHistoricalCallback } from "@/server/commands/campaign-callbacks.server";
import { reviewOutcome } from "@/server/commands/callback-outcomes.server";
import { reviewConversion } from "@/server/commands/consultation-conversion.server";
import { reviewConsultationScope } from "@/server/commands/consultation-scope.server";
import { reviewConsultationPricing } from "@/server/commands/consultation-quote.server";
import { reviewProposalOptions } from "@/server/commands/proposal-alternatives.server";
import { reviewProposalOptionPromotion } from "@/server/commands/proposal-option-promotion.server";
import { saveBrief } from "@/server/commands/sales-brief.server";
import { saveSalesQuote } from "@/server/commands/sales-quote.server";
import { salesDigest } from "@/server/commands/sales-guard.server";
import { approvalPreparationStep } from "@/server/commands/guided-quote-approval.server";
import {
  commercialReviewTarget,
  consultationPreparationStep,
  replacementReviewId,
  reviewClosure,
  sealReviewGuard,
  sealReviewGuardForSnapshot,
  type ReviewGuardClaims,
} from "@/server/commands/review-guard.server";
import * as database from "@/server/db/neon.server";
import * as access from "../lead-draft-access.server";
import { registerQuotationTools } from "../quotation-drafts.server";
import { registerOutcomes } from "../callback-outcomes.server";
import { registerProposalAlternativeTools } from "../proposal-alternatives.server";
import {
  binding,
  clientSessionActors,
  clientSessionPool,
  sessionTestTransaction,
  readOnlySession,
} from "./client-session-fixture";

const families = {
  comparison: ["prepare_proposal_alternatives", "proposal_option_reviews", reviewProposalOptions],
  promotion: [
    "prepare_proposal_option_promotion",
    "proposal_option_promotion_reviews",
    reviewProposalOptionPromotion,
  ],
  outcome: ["prepare_callback_outcome", "callback_outcome_reviews", reviewOutcome],
  conversion: [
    "prepare_consultation_conversion",
    "consultation_conversion_reviews",
    reviewConversion,
  ],
  scope: ["prepare_consultation_scope", "consultation_scope_reviews", reviewConsultationScope],
  revision: [
    "prepare_consultation_scope_revision",
    "consultation_quote_reviews",
    reviewConsultationPricing,
  ],
  pricing: ["prepare_consultation_quote", "consultation_quote_reviews", reviewConsultationPricing],
} as const;
type Family = keyof typeof families;
type Case = {
  kind: Family | "quote";
  id: string;
  fields: Record<string, unknown>;
  change: Record<string, unknown>;
  source?: string;
  version?: number;
  digest?: string;
};
type Target = Pick<ReviewGuardClaims, "parentKind" | "parentId" | "purposeKey" | "step">;
type Reply = {
  status: string;
  review_id: string;
  review_url: string;
  approval_review_url?: string;
  expires_at?: string;
  expires?: string;
  approval_review_expires_at?: string;
};
const all = Object.keys(families) as Family[];
const table = (s: Case) =>
  s.kind === "quote" ? "guided_quote_approval_reviews" : families[s.kind][1];
const name = (s: Case) => (s.kind === "quote" ? "prepare_quotation_draft" : families[s.kind][0]);
const preview = (s: Case) =>
  s.kind === "comparison" || s.kind === "promotion" ? "preview" : "awaiting_browser";

describe.runIf(!!process.env.DATABASE_TEST_URL)("guarded commercial preparations", () => {
  let pool: Pool,
    db: PoolClient,
    f: Awaited<ReturnType<typeof clientSessionActors>>,
    client: Client,
    ctx: McpToolContext,
    manager: string;
  const sql = async (text: string, ...args: unknown[]) => (await db.query(text, args)).rows;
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
      "PROPOSAL_ALTERNATIVES",
      "CAMPAIGN_OPERATIONS",
      "CALLBACK_PREVIEW",
      "CALLBACK_OUTCOMES",
      "CONSULTATION_CONVERSION",
      "CONSULTATION_SCOPES",
      "CONSULTATION_QUOTES",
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
      registerProposalAlternativeTools,
      registerOutcomes,
      registerQuotationTools,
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
  async function call(s: Case, extra: Record<string, unknown> = {}): Promise<Reply> {
    const result = await client.callTool({ name: name(s), arguments: { ...s.fields, ...extra } });
    const { text } = (result.content as { text: string }[])[0];
    if (result.isError)
      throw Error(
        /^(Review unavailable|Could not verify this proposal)/.test(text)
          ? "Preparation refused"
          : text,
      );
    const response = JSON.parse(text);
    expect(response).not.toHaveProperty("review_guard");
    return response;
  }
  async function projected(id: string) {
    const catalog = await loadClientSessionCatalog(f.sales, db, f.day);
    const result = await readCommercialSalesEvidence(f.sales, db, f.day, catalog);
    const step = result.evidence.find((e) => e.locator.id === id)?.step;
    if (!step) throw Error("Missing focused step");
    return step;
  }
  async function target(s: Case): Promise<Target> {
    if (s.kind === "quote")
      return {
        parentKind: "quote",
        parentId: s.id,
        step: approvalPreparationStep(
          f.owner,
          s.id,
          String(s.fields.approval_quote_number),
          s.digest!,
        ),
      };
    const step =
      s.kind === "outcome" || s.kind === "comparison" || s.kind === "promotion"
        ? (await projected(s.id)).key
        : consultationPreparationStep(f.owner, s.kind, s.id, s.source!, s.version);
    return { ...commercialReviewTarget(s.kind, s.id), step };
  }
  function identity() {
    const { client, key, owner } = access.leadConfig()!;
    return { client, key, owner, consent: binding };
  }
  async function issue(s: Case, expectedReviewId: string | null = null, opportunity?: string) {
    return readOnlySession(db, async () => {
      const { key, ...actor } = identity();
      const review_guard = await sealReviewGuardForSnapshot(
        db,
        { key, ...actor },
        {
          ...actor,
          ...(await target(s)),
          ...(opportunity && { step: (await projected(opportunity)).key }),
          purpose: "client-session-preview",
          expectedReviewId,
        },
      );
      if (!review_guard) throw Error("Expected snapshot guard");
      return { review_guard };
    });
  }
  const rows = (s: Case) =>
    sql(
      `select * from ${table(s)} where ${s.kind === "outcome" ? "actor_id" : "owner_id"}=$1 ${s.kind === "pricing" ? "and kind='quote'" : s.kind === "revision" ? "and kind='revision'" : ""} order by id`,
      f.owner,
    );
  const receipts = () =>
    sql("select id from command_receipts where actor_id=$1 order by id", f.owner);
  const idOf = (result: Reply) => new URL(result.review_url).searchParams.get("id")!;
  async function proposal(
    kind: "comparison" | "promotion",
    links?: { account: string; contact: string; campaign: string },
  ): Promise<Case> {
    const id = randomUUID(),
      lead = randomUUID(),
      rate_id = randomUUID();
    await sql(
      "insert into leads(id,company_name,assigned_to,source) values($1,'Disposable retail',$2,'email')",
      lead,
      f.owner,
    );
    await sql(
      "insert into deals(id,owner,lead_id,name,stage,probability,value,expected_close_date) values($1,$2,$3,'Winter launch','qualified',40,400,'2099-02-01')",
      id,
      f.owner,
      lead,
    );
    await sql(
      "insert into pricing_templates(id,service,currency,unit_price,active) values($1,$2,'HKD',100,true)",
      rate_id,
      "Artwork " + id,
    );
    if (links) {
      await sql("update leads set account_id=$2 where id=$1", lead, links.account);
      await sql(
        "update deals set account_id=$2,contact_id=$3,source_campaign_id=$4 where id=$1",
        id,
        links.account,
        links.contact,
        links.campaign,
      );
    }
    const [{ template_id }] = await sql(
      "select id template_id from quote_templates where active and business_unit='fimmick' limit 1",
    );
    const options = ["Launch", "Extended"].map((name, index) => ({
      name,
      summary: name + " artwork",
      timeline: "One week",
      dependencies: "Assets",
      exclusions: "Print",
      deliverables: [
        {
          rate_id,
          quantity: index + 1,
          description: "Artwork",
          rights: "Owned channels",
          pricing: { mode: "standard" },
        },
      ],
    }));
    const fields = {
      opportunity_reference: refFor(f.owner, "proposal-opportunity:" + id),
      title: "Campaign " + id.slice(0, 8),
      objective: "Sales",
      audience: "Retail",
      kpi: "Registrations",
      template_id,
      currency: "HKD",
      planned_budget: 150,
      payment_terms: "Net 30",
      valid_until: "2099-02-01",
      options,
    };
    const changed = structuredClone(options);
    changed[0].deliverables[0].description = "Different artwork";
    const comparison: Case = { kind: "comparison", id, fields, change: { options: changed } };
    if (kind === "comparison") return comparison;
    const saved = await reviewProposalOptions(f.owner, idOf(await call(comparison)), "save");
    if (saved.status !== "saved") throw Error("Expected saved comparison");
    return {
      kind,
      id,
      fields: {
        option_set_id: saved.option_set_id,
        option_id: saved.snapshot.options[0].option_id,
      },
      change: { option_id: saved.snapshot.options[1].option_id },
    };
  }
  async function callback(): Promise<Case> {
    const campaign = randomUUID(),
      session = randomUUID(),
      member = randomUUID(),
      id = randomUUID();
    await sql(
      "insert into campaign_pilot_access values($1,true,true,now()+interval '2 days')",
      f.owner,
    );
    await sql(
      "insert into campaigns(id,name,type,status,owner) values($1,'Spring webinar','webinar','active',$2)",
      campaign,
      f.owner,
    );
    await sql(
      "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$2,'Workshop',now()-interval '3 hours',now()-interval '2 hours','Asia/Singapore')",
      session,
      campaign,
    );
    await sql(
      "insert into campaign_members(id,campaign_id,follow_up_owner,follow_up_status) values($1,$2,$3,'task_created')",
      member,
      campaign,
      f.owner,
    );
    await sql(
      "insert into campaign_private_people(member_id,campaign_id,email,display_name) values($1,$2,$3,'Sample Guest')",
      member,
      campaign,
      member + "@example.invalid",
    );
    await sql(
      "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation) values($1,$2,$3,'registered','attended',true)",
      session,
      campaign,
      member,
    );
    await sql(
      "insert into tasks(id,title,description,assigned_to,due_date,status) values($1,'Consultation · Operator check · 12 Dec 2026','Pilot guest 1\nCampaign member: '||$2::text,$3,'2099-12-14','open')",
      id,
      member,
      f.owner,
    );
    expect(await linkHistoricalCallback(f.owner, id)).toMatchObject({ status: "linked" });
    const ready = await projected(id);
    expect(ready.call?.name).toBe("prepare_callback_outcome");
    const details = { outcome: "call_later", summary: "Retry", next_date: "2099-12-18" };
    return {
      kind: "outcome",
      id,
      fields: { ...ready.call!.arguments, details },
      change: { details: { ...details, next_date: "2099-12-19" } },
    };
  }
  async function scenario(kind: Family): Promise<Case> {
    if (kind === "comparison" || kind === "promotion") return proposal(kind);
    const task = await callback();
    if (kind === "outcome") return task;
    const interested = await call(task, {
      details: { outcome: "interested", summary: "Confirmed" },
    });
    const outcome = await reviewOutcome(f.owner, idOf(interested), "save");
    if (outcome.kind !== "saved") throw Error("Expected saved outcome");
    const conversion: Case = {
      kind: "conversion",
      id: task.id,
      source: outcome.receipt,
      fields: {
        outcome_receipt: outcome.receipt,
        company: "Disposable " + task.id,
        enquiry: "Workshop",
      },
      change: { enquiry: "Workshop follow-up" },
    };
    if (kind === "conversion") return conversion;
    const saved = await reviewConversion(f.owner, idOf(await call(conversion)), "save");
    if (saved.kind !== "saved") throw Error("Expected saved conversion");
    const [{ lead_id }] = await sql(
      "select lead_id from sales_consultation_leads where created_by=$1",
      f.owner,
    );
    const scope: Case = {
      kind: "scope",
      id: lead_id,
      source: saved.receipt,
      fields: {
        conversion_receipt: saved.receipt,
        title: "Workshop",
        objective: "Registration",
        invitation: "Invite",
        reminder: "Remind",
        currency: "HKD",
      },
      change: { budget: 5000 },
    };
    if (kind === "scope") return scope;
    const confirmed = await reviewConsultationScope(f.owner, idOf(await call(scope)), "save");
    if (confirmed.kind !== "saved") throw Error("Expected saved scope");
    const [{ id }] = await sql("select id from sales_briefs where lead_id=$1", lead_id);
    const source = confirmed.receipt;
    const revision: Case = {
      kind: "revision",
      id,
      source,
      version: 1,
      fields: {
        scope_receipt: source,
        audience: "Retail",
        timeline: "One week",
        kpi: "Attendance",
        budget: 8000,
        billable: ["WhatsApp invitation"],
      },
      change: { budget: 8200 },
    };
    if (kind === "revision") return revision;
    expect(
      await reviewConsultationPricing(f.owner, idOf(await call(revision)), "save"),
    ).toMatchObject({ status: "saved", version: 2 });
    return {
      kind,
      id,
      source,
      version: 2,
      fields: {
        scope_receipt: source,
        template: "Fimmick",
        valid_until: "2099-10-30",
        payment_terms: "Net 30",
        invitation_custom_rate: { amount: 1000, reason: "Agreed rate" },
      },
      change: { payment_terms: "Net 45" },
    };
  }
  async function approval() {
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
        kpi: "Enquiries",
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
    const input = {
      briefId: source.id,
      version: 1,
      templateId,
      prices: [{ rateId: null, unitPrice: 1100, discount: 10, reason: "Private exception" }],
      paymentTerms: "30 days",
      validUntil: "2099-10-01",
      overBudget: false,
      receiptId: randomUUID(),
    };
    const q = await saveSalesQuote(f.sales, input);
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
    const query = database.queryOne;
    vi.spyOn(database, "queryOne").mockImplementation((text, values, connection) =>
      query(text, values, connection ?? db),
    );
    const s: Case = {
      kind: "quote",
      id: q.id,
      digest,
      fields: { approval_quote_number: number },
      change: {},
    };
    return { s, input };
  }
  it("advertises optional guards only on the original reader's preparations", async () => {
    const { tools } = await client.listTools();
    for (const kind of all) {
      const schema = tools.find((t) => t.name === families[kind][0])!.inputSchema;
      for (const field of ["review_guard", "replace_review_id"]) {
        expect(schema.properties).toHaveProperty(field);
        expect(schema.required ?? []).not.toContain(field);
      }
    }
    for (const t of tools.filter((t) => !t.name.startsWith("prepare_")))
      expect(t.inputSchema.properties).not.toHaveProperty("review_guard");
    for (const register of [registerOutcomes, registerProposalAlternativeTools]) {
      const server = new McpServer({ name: "other", version: "1" });
      const add = vi.spyOn(server, "registerTool");
      register(server, { ...ctx, credential: { kind: "oauth", clientId: "other" } });
      expect(add).not.toHaveBeenCalled();
    }
  });
  function stopped(result: Reply, status = "conflict") {
    expect(result).toEqual({ status, message: expect.any(String) });
  }
  it.each(all)(
    "%s reuses, conflicts, replaces one live predecessor, rejects stale pins and closed chains",
    async (kind) => {
      const s = await scenario(kind);
      const guard = await issue(s),
        before = await receipts();
      const first = await call(s, guard);
      expect(first.status).toBe(preview(s));
      expect(first.review_id).toBe(idOf(first));
      const original = await rows(s);
      expect(original).toMatchObject([{ id: first.review_id, state: "pending" }]);
      expect(await call(s, guard)).toEqual(first);
      const pin = await issue(s, first.review_id);
      expect(await call(s, pin)).toEqual(first);
      stopped(await call(s, { ...guard, ...s.change }));
      stopped(await call(s, { ...pin, ...s.change, replace_review_id: randomUUID() }));
      expect(await rows(s)).toEqual(original);
      const next = await call(s, { ...pin, ...s.change, replace_review_id: first.review_id });
      expect(next.status).toBe(preview(s));
      expect(next.review_id).toBe(
        replacementReviewId({ c: access.leadConfig()!, binding }, kind, first.review_id),
      );
      expect(await call(s, { ...guard, ...s.change })).toEqual(next);
      stopped(await call(s, { ...pin, replace_review_id: next.review_id }));
      const current = await rows(s);
      expect(current).toHaveLength(2);
      expect(current.find((r) => r.id === first.review_id)).toMatchObject({
        state: "superseded",
        sealed: null,
      });
      expect(current.find((r) => r.id === next.review_id)).toMatchObject({
        state: "pending",
        sealed: expect.any(String),
      });
      const currentPin = await issue(s, next.review_id);
      await families[kind][2](f.owner, next.review_id, "cancel");
      for (const token of [guard, pin, currentPin]) stopped(await call(s, token), "gone");
      const fresh = await call(s, await issue(s));
      expect(fresh.review_id).not.toBe(next.review_id);
      stopped(await call(s, { ...guard, ...s.change, replace_review_id: fresh.review_id }));
      expect((await rows(s)).filter((r) => r.state === "pending")).toMatchObject([
        { id: fresh.review_id },
      ]);
      expect(await receipts()).toEqual(before);
    },
  );
  it.each(all)(
    "%s rejects tampering, wrong focus, credential and revoked resource access",
    async (kind) => {
      const s = await scenario(kind);
      const correct = await target(s);
      const guard = await issue(s);
      const first = await call(s, guard);
      const original = await rows(s);
      const { key, ...actor } = identity();
      for (const changes of [
        { parentId: randomUUID() },
        { owner: randomUUID() },
        { client: "b".repeat(64) },
        { consent: "c".repeat(64) },
        { step: "a".repeat(24) },
        { purposeKey: "wrong" },
      ]) {
        const claims = {
          ...actor,
          ...correct,
          purpose: "client-session-preview" as const,
          expectedReviewId: first.review_id,
          ...changes,
        };
        const token = sealReviewGuard({ ...claims, key }, claims)!;
        stopped(
          await call(s, { ...s.change, review_guard: token, replace_review_id: first.review_id }),
        );
      }
      stopped(await call(s, { review_guard: guard.review_guard + "!" }));
      await expect(call(s, { replace_review_id: first.review_id })).rejects.toThrow(
        "Preparation refused",
      );
      const [capability, type] =
        kind === "comparison" || kind === "promotion"
          ? ["accounts.update", "deal"]
          : kind === "scope"
            ? ["leads.update", "lead"]
            : ["tasks.update", "task"];
      const id =
        type === "task"
          ? (await sql("select task_id from callback_task_links where actor_id=$1", f.owner))[0]
              .task_id
          : s.id;
      await sql(
        "insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by) values($1,$2,'deny',$3,$4,'Disposable revocation',$5)",
        f.owner,
        capability,
        type,
        id,
        manager,
      );
      for (const extra of [{}, { ...s.change, replace_review_id: first.review_id }])
        await expectRefused(s, { ...guard, ...extra });
      expect(await rows(s)).toEqual(original);
    },
  );
  it.each([
    ["conversion", "leads.create", "campaign_member"],
    ["conversion", "leads.create", "campaign"],
    ["scope", "agents.run", "lead"],
    ["pricing", "agents.run", "lead"],
    ["revision", "agents.run", "sales_brief"],
  ] as const)("revoking %s %s on its %s blocks review access", async (kind, capability, type) => {
    const s = await scenario(kind),
      guard = await issue(s);
    const first = await call(s, guard),
      original = await rows(s);
    const [link] = await sql(
      "select member_id,campaign_id from callback_task_links where actor_id=$1",
      f.owner,
    );
    const id =
      type === "campaign_member"
        ? link.member_id
        : type === "campaign"
          ? link.campaign_id
          : type === "sales_brief"
            ? s.id
            : (
                await sql(
                  "select lead_id from sales_consultation_leads where member_id=$1",
                  link.member_id,
                )
              )[0].lead_id;
    await sql(
      "insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by) values($1,$2,'deny',$3,$4,'Disposable revocation',$5)",
      f.owner,
      capability,
      type,
      id,
      manager,
    );
    for (const extras of [{}, { ...s.change, replace_review_id: first.review_id }])
      await expectRefused(s, { ...guard, ...extras });
    expect(await rows(s)).toEqual(original);
  });
  async function denyResource(capability: string, type: string, id: string) {
    await sql(
      "insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by) values($1,$2,'deny',$3,$4,'Guard regression',$5)",
      f.owner,
      capability,
      type,
      id,
      manager,
    );
  }
  async function ownedAccount() {
    const [a] = await sql(
      "insert into accounts(name,account_owner) values($1,$2) returning id",
      "Disposable " + randomUUID(),
      f.owner,
    );
    return a.id as string;
  }
  async function expectRefused(s: Case, args: Record<string, unknown>) {
    const result = await client.callTool({ name: name(s), arguments: { ...s.fields, ...args } });
    if (result.isError) {
      expect((result.content as { text: string }[])[0].text).toMatch(
        /^(Review unavailable|Could not verify this proposal)/,
      );
    } else {
      const reply = JSON.parse((result.content as { text: string }[])[0].text);
      expect(["blocked", "conflict", "gone"]).toContain(reply.status);
      expect(reply).not.toHaveProperty("review_id");
      expect(reply).not.toHaveProperty("review_url");
      expect(reply).not.toHaveProperty("snapshot");
    }
  }
  for (const kind of ["comparison", "promotion"] as const) {
    it.each(["campaign", "account_contact", "commercial"])(
      "C1 " + kind + " refuses revoked %s on create, reuse and replacement",
      async (resource) => {
        const account = await ownedAccount();
        const [campaign] = await sql(
          "insert into campaigns(name,type,status,owner) values('Disposable','webinar','active',$1) returning id",
          f.owner,
        );
        const [contact] = await sql(
          "insert into account_contacts(account_id,name) values($1,'Disposable') returning id",
          account,
        );
        const s = await proposal(kind, { account, contact: contact.id, campaign: campaign.id });
        const guard = await issue(s);
        const revoke = () =>
          resource === "commercial"
            ? denyResource("engagements.view", "account", account)
            : denyResource(
                "agents.run",
                resource,
                resource === "campaign" ? campaign.id : contact.id,
              );
        await sql("savepoint authorized");
        await revoke();
        await expectRefused(s, guard);
        expect(await rows(s)).toHaveLength(0);
        await sql("rollback to authorized");
        const first = await call(s, guard);
        expect(first.status).toBe("preview");
        const before = await rows(s);
        await revoke();
        await expectRefused(s, guard);
        await expectRefused(s, { ...guard, ...s.change, replace_review_id: first.review_id });
        expect(await rows(s)).toEqual(before);
      },
    );
  }

  it.each([
    "project owner",
    "conflicting opportunity",
    "delivery section",
    "rolled-up project owner",
  ])("C2 rejects callback access lost through %s", async (change) => {
    const s = await callback(),
      account = await ownedAccount();
    const [deal, other] = await sql(
      "insert into deals(owner,name,account_id) values($1,'Launch',$2),($1,'Other',$2) returning id",
      f.owner,
      account,
    );
    const [project] = await sql(
      "insert into projects(owner,account_id,name,deal_id) values($1,$2,'Delivery',$3) returning id",
      f.owner,
      account,
      deal.id,
    );
    await sql(
      "update tasks set account_id=$2,project_id=$3,deal_id=$4 where id=$1",
      s.id,
      account,
      project.id,
      deal.id,
    );
    const guard = await issue(s, null, change.startsWith("rolled") ? deal.id : undefined);
    const first = await call(s, guard);
    expect(first.status).toBe("awaiting_browser");
    const original = await rows(s);
    if (change === "delivery section") await denyResource("job_sheets.view", "account", account);
    else if (change === "conflicting opportunity")
      await sql("update projects set deal_id=$2 where id=$1", project.id, other.id);
    else await sql("update projects set owner=$2 where id=$1", project.id, f.other.actor.profileId);
    await expectRefused(s, guard);
    await expectRefused(s, { ...guard, ...s.change, replace_review_id: first.review_id });
    expect(await rows(s)).toEqual(original);
  });

  it.each(["conversion", "scope", "revision", "pricing"] as const)(
    "C2 enforces the completed callback project for %s",
    async (kind) => {
      const s = await scenario(kind),
        account = await ownedAccount();
      const [project] = await sql(
        "insert into projects(owner,account_id,name) values($1,$2,'Delivery') returning id",
        f.owner,
        account,
      );
      await sql("update tasks set project_id=$2 where assigned_to=$1", f.owner, project.id);
      const guard = await issue(s);
      const first = await call(s, guard);
      expect(first.status).toBe("awaiting_browser");
      const original = await rows(s);
      await sql("update projects set owner=$2 where id=$1", project.id, f.other.actor.profileId);
      await expectRefused(s, guard);
      await expectRefused(s, { ...guard, ...s.change, replace_review_id: first.review_id });
      expect(await rows(s)).toEqual(original);
    },
  );
  it.each(["conversion", "scope", "revision", "pricing"] as const)(
    "C2 checks linked lead contact and account ownership for %s",
    async (kind) => {
      const s = await scenario(kind),
        account = await ownedAccount();
      const [contact] = await sql(
        "insert into account_contacts(account_id,name) values($1,'Disposable') returning id",
        account,
      );
      if (kind === "conversion") {
        await sql(
          `insert into leads(company_name,assigned_to,contact_email,contact_name,source,account_id,contact_id)
        select $1,$2,p.email,p.display_name,'event',$3,$4 from campaign_private_people p join callback_task_links l on l.member_id=p.member_id where l.actor_id=$2`,
          s.fields.company,
          f.owner,
          account,
          contact.id,
        );
      } else
        await sql(
          "update leads set account_id=$2,contact_id=$3 where assigned_to=$1",
          f.owner,
          account,
          contact.id,
        );
      const guard = await issue(s);
      const first = await call(s, guard);
      expect(first.status).toBe("awaiting_browser");
      const original = await rows(s);
      await sql("savepoint linked_lead");
      await denyResource("agents.run", "account_contact", contact.id);
      await expectRefused(s, guard);
      await expectRefused(s, { ...guard, ...s.change, replace_review_id: first.review_id });
      await sql("rollback to linked_lead");
      await sql(
        "update accounts set account_owner=$2 where id=$1",
        account,
        f.other.actor.profileId,
      );
      await expectRefused(s, guard);
      expect(await rows(s)).toEqual(original);
    },
  );
  it("I5 reuses the reader's exact pinned submission link only with current approval evidence", async () => {
    vi.stubEnv("CLIENTOPS_DEAL_FOLLOW_UP", "true");
    const { s, input } = await approval(),
      guard = await issue(s);
    const first = await call(s, guard);
    const pin = await readOnlySession(db, async () => {
      const step = await projected(s.id);
      expect(step.action).toBe("quotation_submission");
      expect(step.expectation?.review_id).toBe(first.review_id);
      expect(step.link?.url).toBe(first.approval_review_url);
      const { key, ...actor } = identity();
      const review_guard = await sealReviewGuardForSnapshot(
        db,
        { ...actor, key },
        {
          ...actor,
          purpose: "client-session-preview",
          parentKind: "quote",
          parentId: s.id,
          expectedReviewId: first.review_id,
          step: step.key,
        },
      );
      if (!review_guard) throw Error("Missing submission guard");
      return { review_guard };
    });
    expect((await call(s, pin)).status).toBe("awaiting_browser");
    expect(await call(s, pin)).toEqual(first);
    const before = await rows(s);
    const { key, ...actor } = identity();
    const step = (await projected(s.id)).key;
    const rotated = { ...actor, consent: "e".repeat(64) };
    vi.mocked(access.leadConsent).mockResolvedValue(rotated.consent);
    const rotatedGuard = await readOnlySession(db, () =>
      sealReviewGuardForSnapshot(
        db,
        { ...rotated, key },
        {
          ...rotated,
          purpose: "client-session-preview",
          parentKind: "quote",
          parentId: s.id,
          expectedReviewId: first.review_id,
          step,
        },
      ),
    );
    stopped(await call(s, { review_guard: rotatedGuard, replace_review_id: first.review_id }));
    vi.mocked(access.leadConsent).mockResolvedValue(binding);
    await saveSalesQuote(f.sales, {
      ...input,
      previousId: s.id,
      previousDigest: s.digest,
      receiptId: randomUUID(),
      paymentTerms: "90 days",
    });
    stopped(await call(s, { ...pin, replace_review_id: first.review_id }));
    expect(await rows(s)).toEqual(before);
  });
  it("I1 rejects a change to a promotion destination and rechecks its brief visibility", async () => {
    const s = await proposal("promotion"),
      guard = await issue(s);
    const first = await call(s, guard);
    const saved = await reviewProposalOptionPromotion(f.owner, first.review_id, "save");
    if (saved.status !== "saved") throw Error("Expected promoted quote");
    // The session's saved comparison step is no longer current after a save.
    stopped(await call(s, guard), "gone");
    const [{ sales_brief_id }] = await sql(
      "select sales_brief_id from quotes where id=$1",
      saved.quote_id,
    );
    const next = await call(s);
    const pin = await issue(s, next.review_id);
    expect(await call(s, pin)).toEqual(next);
    const original = await rows(s);
    await sql("savepoint edited_quote");
    await sql("update quotes set payment_terms='Changed terms' where id=$1", saved.quote_id);
    await sql(
      "update sales_quote_reviews set digest=$1 where quote_id=$2",
      await salesDigest(db, saved.quote_id),
      saved.quote_id,
    );
    stopped(await call(s, pin));
    await expectRefused(s, { ...pin, ...s.change, replace_review_id: next.review_id });
    expect(await rows(s)).toEqual(original);
    await sql("rollback to savepoint edited_quote");
    await sql("savepoint same_version");
    const replacement = await call(s, { ...pin, ...s.change, replace_review_id: next.review_id });
    expect(replacement.status).toBe("preview");
    expect(replacement.review_id).not.toBe(next.review_id);
    await sql("rollback to same_version");
    await sql(
      "insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by) values($1,'quotes.view','deny','sales_brief',$2,'Disposable revocation',$3)",
      f.owner,
      sales_brief_id,
      manager,
    );
    expect((await call(s, pin)).status).toBe("blocked");
    expect(await rows(s)).toEqual(original);
  });
  it.each(all)("tells only its owner how a %s review closed", async (kind) => {
    const s = await scenario(kind),
      id = idOf(await call(s)),
      review = families[kind][2];
    const closure = (owner = f.owner) => reviewClosure(owner, id, kind, db);
    expect(await closure()).toBeNull();
    const lapsed = "expires_at=clock_timestamp()-interval '1 second'";
    const dated = kind === "comparison" || kind === "promotion";
    for (const [change, expected] of [
      ["state='superseded',sealed=null", "replaced"],
      [lapsed + (dated ? ",created_at=clock_timestamp()-interval '2 hours'" : ""), "expired"],
    ]) {
      await sql("savepoint closed");
      // Saved proposal reviews refuse new dates. Only this rolled-back copy may lapse early.
      if (dated) await sql(`alter table ${table(s)} disable trigger user`);
      await sql(`update ${table(s)} set ${change} where id=$1`, id);
      expect(await closure()).toBe(expected);
      expect(await closure(f.other.actor.profileId)).toBeNull();
      await sql("rollback to closed");
    }
    await review(f.owner, id, "cancel");
    expect(await closure()).toBe("cancelled");
  });
  // Automatic vacuum takes this same lock on a table for a moment.
  async function busy(name: string) {
    const other = await pool.connect();
    await other.query("begin");
    await other.query(`lock table ${name} in share update exclusive mode`);
    return async () => {
      await other.query("rollback");
      other.release();
    };
  }
  it.each([
    ["conversion", "leads", { kind: "saved" }],
    ["pricing", "quotes", { status: "saved" }],
  ] as const)("saves a %s review while maintenance briefly holds %s", async (kind, name, saved) => {
    const s = await scenario(kind),
      id = idOf(await call(s));
    const release = await busy(name);
    const save = expect(families[kind][2](f.owner, id, "save")).resolves.toMatchObject(saved);
    await setTimeout(400);
    await release();
    await save;
  });
  it.each([
    ["conversion", "permission", "leads.create"],
    ["conversion", "campaign access", null],
    ["pricing", "permission", "quotes.create"],
    ["pricing", "campaign access", null],
  ] as const)("refuses a %s save when %s ends during the table wait", async (kind, _, denied) => {
    const id = idOf(await call(await scenario(kind)));
    vi.spyOn(database, "transaction").mockImplementationOnce((work) =>
      work({
        async query<T>(text: string, values?: readonly unknown[]) {
          const result = await (db as database.Queryable).query<T>(text, values);
          if (!/lock table/.test(text)) return result;
          if (denied)
            await sql(
              "insert into permission_overrides(profile_id,capability,effect,reason,granted_by) values($1,$2,'deny','Revoked while waiting',$3)",
              f.owner,
              denied,
              manager,
            );
          else
            await sql(
              "update campaign_pilot_access set expires_at=clock_timestamp()-interval '1 second' where profile_id=$1",
              f.owner,
            );
          return result;
        },
      }),
    );
    await expect(families[kind][2](f.owner, id, "save")).rejects.toThrow();
    const [review] = await sql(`select state from ${families[kind][1]} where id=$1`, id);
    expect(review.state).toBe("pending");
  });
  it("keeps a review open when its tables stay busy", async () => {
    const id = idOf(await call(await scenario("conversion")));
    const release = await busy("leads");
    await sql("savepoint refused");
    await expect(reviewConversion(f.owner, id, "save")).rejects.toMatchObject({ code: "55P03" });
    await sql("rollback to refused");
    await release();
    expect(await reviewConversion(f.owner, id, "save")).toMatchObject({ kind: "saved" });
    expect(await reviewClosure(f.owner, id, "conversion", db)).toBeNull();
  });
  it.each(["outcome", "conversion", "scope", "revision", "pricing"] as const)(
    "returns the %s deadline with its preview",
    async (kind) => {
      const s = await scenario(kind),
        id = idOf(await call(s));
      const [{ expires_at }] = await sql(`select expires_at from ${table(s)} where id=$1`, id);
      expect(await families[kind][2](f.owner, id)).toMatchObject({ expires: expires_at.getTime() });
    },
  );
  it.each(["comparison", "outcome", "scope"] as const)(
    "blocks %s retries if consent rotates after issuance",
    async (kind) => {
      const s = await scenario(kind),
        guard = await issue(s);
      const first = await call(s, guard),
        before = await rows(s);
      vi.mocked(access.leadConsent).mockResolvedValue("d".repeat(64));
      for (const extras of [{}, { ...s.change, replace_review_id: first.review_id }])
        await expectRefused(s, { ...guard, ...extras });
      expect(await rows(s)).toEqual(before);
    },
  );
  it.each(["outcome", "conversion", "scope", "pricing"] as const)(
    "does not disclose %s after the campaign grant is withdrawn",
    async (kind) => {
      const s = await scenario(kind),
        guard = await issue(s);
      const first = await call(s, guard),
        before = await rows(s);
      await sql(
        "update campaign_pilot_access set can_reconcile=false where profile_id=$1",
        f.owner,
      );
      await expect(call(s, guard)).rejects.toThrow("Preparation refused");
      await expect(
        call(s, { ...guard, ...s.change, replace_review_id: first.review_id }),
      ).rejects.toThrow("Preparation refused");
      expect(await rows(s)).toEqual(before);
    },
  );
  it("compares proposal budgets, terms and exception evidence with normalized input", async () => {
    const s = await proposal("comparison"),
      guard = await issue(s);
    const options = structuredClone(s.fields.options) as { deliverables: { pricing: object }[] }[];
    const line = options[0].deliverables[0];
    line.pricing = { mode: "discount", discount: 10, reason: "Agreed reduction" };
    const first = await call(s, { ...guard, options });
    expect(await call(s, { ...guard, options, payment_terms: "  Net 30  " })).toEqual(first);
    for (const change of [{ payment_terms: "Net 60" }, { planned_budget: 170 }]) {
      stopped(await call(s, { ...guard, options, ...change }));
    }
    line.pricing = { ...line.pricing, reason: "Changed reason" };
    stopped(await call(s, { ...guard, options }));
    expect(await rows(s)).toMatchObject([{ id: first.review_id, state: "pending" }]);
  });
  it.each(all)("%s confirms only through the browser and replays one save", async (kind) => {
    const s = await scenario(kind),
      guard = await issue(s);
    const first = await call(s, guard);
    const original = await receipts();
    const replaced = await call(s, { ...guard, ...s.change, replace_review_id: first.review_id });
    expect(await receipts()).toEqual(original);
    const review = families[kind][2];
    const saved = await review(f.owner, replaced.review_id, "save");
    expect(
      ("kind" in saved && saved.kind === "saved") ||
        ("status" in saved && saved.status === "saved"),
    ).toBe(true);
    const after = await receipts();
    expect(after.length).toBeGreaterThan(original.length);
    expect(await review(f.owner, replaced.review_id, "save")).toEqual(saved);
    expect(await receipts()).toEqual(after);
    expect((await rows(s)).find((row) => row.id === replaced.review_id)).toMatchObject({
      state: "saved",
      sealed: null,
    });
  });
  it.each(["revision", "pricing"] as const)(
    "rechecks permission on the exact %s brief",
    async (kind) => {
      const s = await scenario(kind),
        guard = await issue(s);
      const first = await call(s, guard),
        original = await rows(s);
      await sql(
        "insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by) values($1,'quotes.view','deny','sales_brief',$2,'Disposable revocation',$3)",
        f.owner,
        s.id,
        manager,
      );
      await expect(call(s, guard)).rejects.toThrow("Preparation refused");
      await expect(
        call(s, { ...guard, ...s.change, replace_review_id: first.review_id }),
      ).rejects.toThrow("Preparation refused");
      expect(await rows(s)).toEqual(original);
    },
  );
  it.each(["outcome", "conversion", "scope", "revision", "pricing"] as const)(
    "%s rejects expired predecessors and never links expiry cleanup",
    async (kind) => {
      const s = await scenario(kind),
        guard = await issue(s);
      const first = await call(s, guard),
        pin = await issue(s, first.review_id);
      await sql(
        `update ${table(s)} set expires_at=clock_timestamp()-interval '1 second' where id=$1`,
        first.review_id,
      );
      const expired = await rows(s);
      stopped(await call(s, { ...pin, ...s.change, replace_review_id: first.review_id }), "gone");
      stopped(await call(s, guard), "gone");
      expect(await rows(s)).toEqual(expired);
      if (kind === "outcome") {
        // The callback reader reports check_required until the existing worker
        // retires the stale pending row. A read-only step cannot authorize a write.
        stopped(await call(s, await issue(s)));
        await sql(
          "update callback_outcome_reviews set state='expired',sealed=null where id=$1",
          first.review_id,
        );
      }
      const fresh = await call(s, await issue(s));
      expect(fresh.status).toBe(preview(s));
      expect(fresh.review_id).not.toBe(
        replacementReviewId({ c: access.leadConfig()!, binding }, kind, first.review_id),
      );
      stopped(await call(s, { ...guard, replace_review_id: fresh.review_id }));
    },
  );
  it("preserves standalone comparison supersession without creating an authenticated replacement", async () => {
    const s = await proposal("comparison"),
      guard = await issue(s);
    const first = await call(s, guard),
      next = await call(s);
    expect(next.review_id).not.toBe(first.review_id);
    stopped(await call(s, { ...guard, ...s.change, replace_review_id: next.review_id }));
    expect((await rows(s)).filter((row) => row.state === "pending")).toMatchObject([
      { id: next.review_id },
    ]);
  });
  it("fails closed on unsupported commercial snapshot keys", async () => {
    const { key, ...actor } = identity();
    for (const parentKind of ["brief", "opportunity", "task"] as const) {
      const token = await readOnlySession(db, () =>
        sealReviewGuardForSnapshot(
          db,
          { key, ...actor },
          {
            ...actor,
            parentKind,
            parentId: randomUUID(),
            purpose: "client-session-preview",
            expectedReviewId: null,
            step: "f".repeat(24),
            purposeKey: "unsupported",
          },
        ),
      );
      expect(token).toBeNull();
    }
  });
  it("accepts the focused opportunity's callback step only while that association holds", async () => {
    const s = await callback();
    const [deal, sibling] = await sql(
      "insert into deals(owner,name) values($1,'Launch'),($1,'Other launch') returning id",
      f.owner,
    );
    await sql("update tasks set deal_id=$1 where id=$2", deal.id, s.id);
    const guard = await issue(s, null, deal.id);
    const first = await call(s, guard);
    expect(first.status).toBe("awaiting_browser");
    expect(await call(s, guard)).toEqual(first);
    const pin = await issue(s, first.review_id, deal.id);
    expect(await call(s, pin)).toEqual(first);
    await sql("update tasks set deal_id=$1 where id=$2", sibling.id, s.id);
    stopped(await call(s, { ...pin, ...s.change, replace_review_id: first.review_id }));
    expect(await rows(s)).toMatchObject([{ id: first.review_id, state: "pending" }]);
  });
  it("compares notes and rechecks task evidence before replacing a callback", async () => {
    const s = await callback(),
      guard = await issue(s);
    const first = await call(s, guard),
      original = await rows(s);
    stopped(
      await call(s, {
        ...guard,
        details: { ...(s.fields.details as object), summary: "New note" },
      }),
    );
    await sql("update tasks set due_date=due_date+1 where id=$1", s.id);
    await expect(
      call(s, { ...guard, ...s.change, replace_review_id: first.review_id }),
    ).rejects.toThrow("Preparation refused");
    expect(await rows(s)).toEqual(original);
  });
  it("keeps a revision separate from pricing and refuses a switch of source kind", async () => {
    const s = await scenario("pricing");
    const guard = await issue(s);
    const first = await call(s, guard);
    const revision: Case = {
      ...s,
      kind: "revision",
      fields: {
        scope_receipt: s.source,
        audience: "Changed",
        timeline: "Next week",
        kpi: "Attendance",
        budget: 9000,
        billable: ["WhatsApp reminder"],
      },
    };
    stopped(await call(revision, guard));
    expect(await rows(revision)).toMatchObject([
      { state: "saved", receipt_id: expect.any(String) },
    ]);
    const changed = await call(revision, await issue(revision));
    expect(await reviewConsultationPricing(f.owner, changed.review_id, "save")).toMatchObject({
      status: "saved",
      version: 3,
    });
    stopped(await call(s, { ...guard, replace_review_id: first.review_id }));
    expect(await rows(s)).toMatchObject([{ id: first.review_id, state: "pending" }]);
  });
  it.each(["terms", "exception"])(
    "guards equal-total approval after a change to %s",
    async (change) => {
      const { s, input } = await approval(),
        guard = await issue(s);
      const first = await call(s, guard),
        original = await rows(s);
      const saved = await saveSalesQuote(f.sales, {
        ...input,
        previousId: s.id,
        previousDigest: s.digest,
        receiptId: randomUUID(),
        ...(change === "terms"
          ? { paymentTerms: "60 days" }
          : { prices: [{ ...input.prices[0], reason: "Updated exception" }] }),
      });
      expect(saved.id).toBe(s.id);
      const [{ digest, total_value }] = await sql(
        "select r.digest,q.total_value from sales_quote_reviews r join quotes q on q.id=r.quote_id where r.quote_id=$1",
        s.id,
      );
      expect(Number(total_value)).toBe(1980);
      expect(digest).not.toBe(s.digest);
      stopped(await call(s, { ...guard, replace_review_id: first.review_id }));
      const updated = { ...s, digest };
      const pin = await issue(updated, first.review_id);
      stopped(await call(updated, pin));
      expect(await rows(s)).toEqual(original);
      const replacement = await call(updated, { ...pin, replace_review_id: first.review_id });
      expect(replacement.status).toBe("awaiting_browser");
      expect(replacement.review_id).not.toBe(first.review_id);
    },
  );
  // Wait for PostgreSQL to report the actual blocked backend before changing
  // any evidence. A repeatable-read default catches stale authorization reloads.
  async function blockedPreparation(
    s: Case,
    args: Record<string, unknown>,
    lock: string,
    id: string,
    change: () => Promise<void>,
  ) {
    const original = await rows(s),
      before = await receipts();
    await db.query("commit");
    const worker = await pool.connect();
    try {
      const {
        rows: [{ pid }],
      } = await worker.query("select pg_backend_pid() pid");
      vi.mocked(database.transaction).mockImplementationOnce(async (work) => {
        await worker.query("begin isolation level repeatable read");
        try {
          const result = await work(worker);
          await worker.query("commit");
          return result;
        } catch (error) {
          await worker.query("rollback");
          throw error;
        }
      });
      await db.query("begin");
      await sql(lock, id);
      const result = client.callTool({ name: name(s), arguments: { ...s.fields, ...args } });
      try {
        await vi.waitFor(
          async () => {
            const [r] = await sql("select pg_backend_pid()=any(pg_blocking_pids($1)) blocked", pid);
            expect(r.blocked).toBe(true);
          },
          { timeout: 5000, interval: 15 },
        );
        await change();
      } finally {
        await db.query("commit");
        await result;
      }
      const reply = await result;
      const text = (reply.content as { text: string }[])[0].text;
      if (s.kind === "quote") {
        expect(reply.isError).not.toBe(true);
        const result = JSON.parse(text);
        expect(result.status).toBe("conflict");
        stopped(result);
      } else {
        expect(reply.isError).toBe(true);
        expect(text).toMatch(/^(Review unavailable|Could not verify this proposal)/);
      }
      expect(await rows(s)).toEqual(original);
      expect(await receipts()).toEqual(before);
    } finally {
      worker.release();
      await db.query("rollback");
      await sql(
        `update ${table(s)} set state='cancelled'${s.kind === "quote" ? "" : ",sealed=null"} where ${s.kind === "outcome" ? "actor_id" : "owner_id"}=$1 and state='pending'`,
        f.owner,
      );
      await sql("delete from campaign_pilot_access where profile_id=$1", f.owner);
      if (s.kind === "comparison")
        await sql("update pricing_templates set active=false where service=$1", "Artwork " + s.id);
    }
  }
  it.each(["create", "reuse"])(
    "R2 I5 refuses approval %s when the manager is suspended during the reviewer lock",
    async (mode) => {
      const { s } = await approval(),
        guard = await issue(s);
      if (mode === "reuse") expect((await call(s, guard)).status).toBe("awaiting_browser");
      await blockedPreparation(
        s,
        guard,
        "select id from profiles where id=$1 for update",
        manager,
        async () => {
          await sql("update profiles set status='suspended' where id=$1", manager);
        },
      );
    },
  );

  it.each(["comparison", "promotion", "conversion", "scope", "revision", "pricing"] as const)(
    "R2 refuses %s reuse when the effective deadline passes inside the relationship read",
    async (kind) => {
      const s = await scenario(kind),
        guard = await issue(s);
      const fixture = vi.mocked(database.transaction).getMockImplementation()!;
      // The proposal deadline is immutable and capped at created_at + 60m.
      // Leave the stored expiry later so the test exercises that cap.
      vi.mocked(database.transaction).mockImplementationOnce((work) =>
        fixture((connection) =>
          work({
            query: (statement, values) =>
              connection.query(
                statement.includes("insert into " + table(s))
                  ? statement
                      .replace(
                        "created,created+interval '60 minutes'",
                        "created-interval '59 minutes 57 seconds',created+interval '60 minutes'",
                      )
                      .replace("interval '1 hour'", "interval '3 seconds'")
                  : statement,
                values,
              ),
          }),
        ),
      );
      const first = await call(s, guard),
        original = await rows(s),
        before = await receipts();
      expect(first.status).toBe(preview(s));
      const deadline =
        kind === "comparison" || kind === "promotion"
          ? "created_at+interval '60 minutes'"
          : "expires_at";
      const read = directory.reviewRelationships;
      let crossed = false;
      vi.spyOn(directory, "reviewRelationships").mockImplementationOnce(async (...args) => {
        const nodes = await read(...args);
        const [row] = await sql(
          `select ${deadline}>clock_timestamp() live from ${table(s)} where id=$1`,
          first.review_id,
        );
        if (!row.live) throw Error("Deadline already passed before the barrier");
        await sql(
          `select pg_sleep(greatest(0,extract(epoch from ${deadline}-clock_timestamp()))) from ${table(s)} where id=$1`,
          first.review_id,
        );
        const [after] = await sql(
          `select ${deadline}<=clock_timestamp() expired from ${table(s)} where id=$1`,
          first.review_id,
        );
        crossed = after.expired;
        return nodes;
      });
      const reply = await call(s, guard);
      expect(crossed).toBe(true);
      expect(reply.status).toBe("gone");
      stopped(reply, "gone");
      expect(await rows(s)).toEqual(original);
      expect(await receipts()).toEqual(before);
    },
  );

  it("R2 I2 rolls back the inserted scope and its supersession if the locked grant expires during insertion", async () => {
    const s = await scenario("scope"),
      guard = await issue(s);
    const first = await call(s, guard),
      original = await rows(s),
      before = await receipts();
    const fixture = vi.mocked(database.transaction).getMockImplementation()!;
    let inserted = false,
      expired = false,
      rolledBack = false;
    await sql(
      "update campaign_pilot_access set expires_at=clock_timestamp()+interval '3 seconds' where profile_id=$1",
      f.owner,
    );
    vi.mocked(database.transaction).mockImplementationOnce((work) =>
      fixture(async (connection) => {
        // The fixture already owns the outer transaction. Roll back the command
        // savepoint on throw, just as the normal transaction boundary does.
        await db.query("savepoint guarded_scope");
        try {
          const result = await work({
            async query<T>(statement: string, values?: readonly unknown[]) {
              const out = await connection.query<T>(statement, values);
              if (statement.includes("insert into consultation_scope_reviews")) {
                const during = await rows(s);
                const [grant] = await sql(
                  "select expires_at>clock_timestamp() live from campaign_pilot_access where profile_id=$1",
                  f.owner,
                );
                inserted =
                  grant.live &&
                  during.length === 2 &&
                  during.some((r) => r.id === first.review_id && r.state === "superseded") &&
                  during.some((r) => r.id !== first.review_id && r.state === "pending");
                await sql(
                  "select pg_sleep(greatest(0,extract(epoch from expires_at-clock_timestamp()))) from campaign_pilot_access where profile_id=$1",
                  f.owner,
                );
                const [after] = await sql(
                  "select expires_at<=clock_timestamp() expired from campaign_pilot_access where profile_id=$1",
                  f.owner,
                );
                expired = after.expired;
              }
              return out;
            },
          });
          await db.query("release savepoint guarded_scope");
          return result;
        } catch (error) {
          await db.query("rollback to savepoint guarded_scope");
          rolledBack = true;
          throw error;
        }
      }),
    );
    await expect(
      call(s, { ...guard, ...s.change, replace_review_id: first.review_id }),
    ).rejects.toThrow("Preparation refused");
    expect({ inserted, expired, rolledBack }).toEqual({
      inserted: true,
      expired: true,
      rolledBack: true,
    });
    expect(await rows(s)).toEqual(original);
    expect(await receipts()).toEqual(before);
  });
  it.each(["create", "reuse", "replace"])(
    "I2 expires campaign access during the scope lead lock before %s",
    async (mode) => {
      const s = await scenario("scope"),
        guard = await issue(s);
      const first = mode === "create" ? null : await call(s, guard);
      const args =
        mode === "replace" ? { ...guard, ...s.change, replace_review_id: first!.review_id } : guard;
      await sql(
        "update campaign_pilot_access set expires_at=clock_timestamp()+interval '2 seconds' where profile_id=$1",
        f.owner,
      );
      await blockedPreparation(
        s,
        args,
        "select id from leads where id=$1 for update",
        s.id,
        async () => {
          const [grant] = await sql(
            "select expires_at>clock_timestamp() live from campaign_pilot_access where profile_id=$1",
            f.owner,
          );
          expect(grant.live).toBe(true);
          await sql(
            "select pg_sleep(greatest(0,extract(epoch from expires_at-clock_timestamp()))) from campaign_pilot_access where profile_id=$1",
            f.owner,
          );
          const [after] = await sql(
            "select expires_at<=clock_timestamp() expired from campaign_pilot_access where profile_id=$1",
            f.owner,
          );
          expect(after.expired).toBe(true);
        },
      );
    },
  );
  it("I3 rejects a first WhatsApp fallback committed while empty callback preparation waits for the grant", async () => {
    const s = await callback();
    const phone = "test-" + randomUUID();
    await sql("update campaign_members set raw_phone=$1 where follow_up_owner=$2", phone, f.owner);
    const guard = await issue(s);
    try {
      await blockedPreparation(
        s,
        guard,
        "select profile_id from campaign_pilot_access where profile_id=$1 for update",
        f.owner,
        async () => {
          await sql(
            "insert into campaign_channel_permissions(endpoint,channel,purpose,permitted,source) values($1,'whatsapp','outreach',true,'test')",
            phone,
          );
        },
      );
    } finally {
      await sql(
        "delete from campaign_channel_permissions where endpoint=$1 and source='test'",
        phone,
      );
    }
  });
  it.each([
    ["comparison", "deals", "accounts.update", "deal", false],
    ["comparison", "deals", "accounts.update", "deal", true],
    ["outcome", "tasks", "tasks.update", "task", false],
    ["outcome", "tasks", "tasks.update", "task", true],
    ["scope", "leads", "leads.update", "lead", true],
    ["pricing", "sales_briefs", "quotes.view", "sales_brief", true],
  ] as const)(
    "I4 reloads %s access after waiting on %s when %s is denied on %s (replace %s)",
    async (kind, parent, capability, type, replace) => {
      const s = await scenario(kind),
        guard = await issue(s);
      const args = replace
        ? { ...guard, ...s.change, replace_review_id: (await call(s, guard)).review_id }
        : guard;
      await blockedPreparation(
        s,
        args,
        `select id from ${parent} where id=$1 for update`,
        s.id,
        () => denyResource(capability, type, s.id),
      );
    },
  );
  // These parents must be committed to be visible to both workers. Proposal and
  // approval rows are append-only. Close the disposable reviews after the race.
  it.each([
    ["comparison", false, "deals"],
    ["comparison", true, "deals"],
    ["outcome", false, "tasks"],
    ["outcome", true, "tasks"],
    ["scope", false, "leads"],
    ["scope", true, "leads"],
    ["quote", true, "quotes"],
  ] as const)(
    "serializes two %s requests (identical %s) under the real %s lock",
    async (kind, identical, parent) => {
      const s = kind === "quote" ? (await approval()).s : await scenario(kind);
      const left = await issue(s),
        right = await issue(s),
        before = await receipts();
      await db.query("commit");
      const pids = new Set<number>();
      vi.mocked(database.transaction).mockImplementation(async (work) => {
        const connection = await pool.connect();
        try {
          await connection.query("begin");
          pids.add((await connection.query("select pg_backend_pid() pid")).rows[0].pid);
          const result = await work(connection);
          await connection.query("commit");
          return result;
        } catch (error) {
          await connection.query("rollback");
          throw error;
        } finally {
          connection.release();
        }
      });
      try {
        await db.query("begin");
        await sql(`select id from ${parent} where id=$1 for update`, s.id);
        const pending = Promise.allSettled([
          call(s, left),
          call(s, { ...right, ...(identical ? {} : s.change) }),
        ]);
        let blocked = 0;
        try {
          for (let n = 0; n < 300 && blocked !== 2; n++) {
            await setTimeout(10);
            blocked = (
              await sql(
                "select count(*)::int count from unnest($1::int[]) pid where cardinality(pg_blocking_pids(pid))>0",
                [...pids],
              )
            )[0].count;
          }
        } finally {
          await db.query("commit");
        }
        const results = await pending;
        expect(blocked).toBe(2);
        const replies = results.map((r) => {
          if (r.status === "rejected") throw r.reason;
          return r.value;
        });
        expect(replies.map((r) => r.status).sort()).toEqual(
          [preview(s), identical ? preview(s) : "conflict"].sort(),
        );
        if (identical) expect(replies[0]).toEqual(replies[1]);
        else stopped(replies.find((r) => r.status === "conflict")!);
        const winner = replies.find((r) => r.status === preview(s))!;
        const current = await rows(s);
        expect(current).toMatchObject([{ id: winner.review_id, state: "pending" }]);
        expect(new Date(current[0].expires_at).toISOString()).toBe(
          winner.expires ?? winner.expires_at ?? winner.approval_review_expires_at,
        );
        expect(await receipts()).toEqual(before);
      } finally {
        await db.query("rollback");
        await sql(
          `update ${table(s)} set state='cancelled'${kind === "quote" ? "" : ",sealed=null"} where ${kind === "outcome" ? "actor_id" : "owner_id"}=$1 and state='pending'`,
          f.owner,
        );
        await sql("delete from campaign_pilot_access where profile_id=$1", f.owner);
        if (kind === "comparison")
          await sql(
            "update pricing_templates set active=false where service=$1",
            "Artwork " + s.id,
          );
      }
    },
  );
});
