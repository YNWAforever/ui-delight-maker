import { createHash, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Pool, types as pgTypes } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import type { AppSession } from "@/lib/auth/neon-auth.server";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import type { Profile } from "@/lib/types";
import {
  loadAuthorizationForProfile,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import {
  confirmGuidedApprovalReview,
  prepareGuidedApprovalReview,
  readGuidedApprovalReview,
  type GuidedApprovalReviewResult,
} from "@/server/commands/guided-quote-approval.server";
import { decideGuidedQuote } from "@/server/commands/guided-quote-decision.server";
import { guidedQuotationIssue } from "@/server/commands/guided-quotation-issue.server";
import { guidedQuotationPdf } from "@/server/commands/guided-quotation-pdf.server";
import { acceptQuoteCommand } from "@/server/commands/quote-lifecycle.server";
import { saveBrief } from "@/server/commands/sales-brief.server";
import { saveSalesQuote } from "@/server/commands/sales-quote.server";
import { transaction, type Queryable } from "@/server/db/neon.server";
import * as leadAccess from "../lead-draft-access.server";
import { createMcpServer } from "../protocol.server";

const local = vi.hoisted(() => ({ pool: null as Pool | null }));
const db = () => local.pool!;
vi.mock("@/server/db/neon.server", () => ({
  query: async (sql: string, params: readonly unknown[] = [], tx?: Queryable) =>
    (await (tx ?? db()).query(sql, [...params])).rows,
  queryOne: async (sql: string, params: readonly unknown[] = [], tx?: Queryable) =>
    (await (tx ?? db()).query(sql, [...params])).rows[0] ?? null,
  transaction: async <T>(run: (tx: Queryable) => Promise<T>) => {
    const tx = await db().connect();
    try {
      await tx.query("begin");
      const result = await run(tx as unknown as Queryable);
      await tx.query("commit");
      return result;
    } catch (error) {
      await tx.query("rollback");
      throw error;
    } finally {
      tx.release();
    }
  },
}));
vi.setConfig({ testTimeout: 30_000 });

const tool = "get_quotation_approval_status";
const origin = "https://clientops-uat-20260930.vercel.app";
const clientId = "task2-sales-oauth";
const ids = {
  owner: "task2-sales-" + randomUUID(),
  other: "task2-other-" + randomUUID(),
  manager: "task2-manager-" + randomUUID(),
  admin: "task2-admin-" + randomUUID(),
  accounting: "task2-accounting-" + randomUUID(),
};
let sales: RequestAuthorization;

function environment() {
  const issuer = "https://uat.neon.tech/clientops_uat/auth";
  for (const [key, value] of Object.entries({
    APP_BASE_URL: origin,
    VERCEL_PROJECT_ID: "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ",
    VERCEL_ENV: "production",
    CLIENTOPS_SALES_PILOT: "true",
    CLIENTOPS_NATIVE_OPS: "true",
    CLIENTOPS_NATIVE_CUTOVER: "true",
    CLIENTOPS_MCP_OAUTH: "true",
    CLIENTOPS_OPS_EXPLAIN: "false",
    CLIENTOPS_OPS_SIMULATE: "true",
    CLIENTOPS_QUOTATION_QUOTE_PILOT: "true",
    CLIENTOPS_GUIDED_QUOTE_DECISIONS: "true",
    CLIENTOPS_GUIDED_APPROVAL_SUBMISSION: "true",
    CLIENTOPS_OFFICIAL_QUOTATIONS: "true",
    CLIENTOPS_QUOTATION_DRAFTS: "true",
    CLIENTOPS_GUIDED_QUOTE_PDFS: "true",
    CLIENTOPS_GUIDED_QUOTE_ISSUANCE: "true",
    CLIENTOPS_DEAL_FOLLOW_UP: "true",
    CLIENTOPS_GUIDED_QUOTE_REVIEWER: ids.manager,
    CLIENTOPS_GUIDED_QUOTE_SIGNER: "ab".repeat(32),
    CLIENTOPS_LEAD_DRAFTS: "true",
    CLIENTOPS_LEAD_DRAFT_OWNER: ids.owner,
    CLIENTOPS_LEAD_DRAFT_CLIENT: createHash("sha256").update(clientId).digest("hex"),
    CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
    CLIENTOPS_CALLBACK_ISSUER_PIN: issuer,
    CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
    CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
    NEON_AUTH_URL: issuer,
  }))
    vi.stubEnv(key, value);
}

async function auth(id: string) {
  const profile = (await db().query<Profile>("select * from profiles where id=$1", [id])).rows[0];
  return loadAuthorizationForProfile(profile);
}

async function connect(overrides: Partial<McpToolContext> = {}) {
  const server = createMcpServer({
    authorization: sales,
    session: sales.session as AppSession,
    credential: { kind: "oauth", clientId },
    scopes: ["read"],
    tokenName: "Task 2 fixture",
    ...overrides,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "task2", version: "1" });
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function json(client: Client, name: string, args: Record<string, unknown>) {
  const response = await client.callTool({ name, arguments: args });
  expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
  const content = Array.isArray(response.content) ? response.content[0] : undefined;
  if (content?.type !== "text") throw new Error("Expected MCP text content");
  return JSON.parse(content.text);
}

const lookup = (client: Client, quote_number: string) => json(client, tool, { quote_number });

const scope = {
  title: "Task 2 quote",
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
      kind: "priced" as const,
    },
  ],
};

async function quote(label: string, owner = sales, clientId?: string) {
  const lead = clientId
    ? null
    : (
        await db().query<{ id: string }>(
          "insert into leads(company_name,assigned_to,source,status) values($1,$2,'email','new') returning id",
          ["Disposable Task 2 " + label, owner.actor.profileId],
        )
      ).rows[0];
  const brief = await saveBrief(owner, {
    ...(lead ? { leadId: lead.id } : { clientId }),
    version: 0,
    receiptId: randomUUID(),
    scope: scope,
  });
  const template = (
    await db().query<{ id: string }>(
      "select id from quote_templates where active and business_unit='fimmick' order by id limit 1",
    )
  ).rows[0];
  const saved = await saveSalesQuote(owner, {
    briefId: brief.id,
    version: 1,
    templateId: template.id,
    prices: [
      { rateId: null, unitPrice: 1100, discount: 10, reason: "Disposable internal exception" },
    ],
    paymentTerms: "30 days",
    validUntil: "2099-10-01",
    overBudget: false,
    receiptId: randomUUID(),
  });
  await db().query(
    "insert into sales_quote_reviewer_assignments(quote_id,owner_id,reviewer_id,reason) values($1,$2,$3,'Disposable Task 2 test')",
    [saved.id, owner.actor.profileId, ids.manager],
  );
  if (!saved.number) throw new Error("Expected a generated quotation number");
  return { id: saved.id, number: saved.number, briefId: brief.id, templateId: template.id };
}

function review(result: GuidedApprovalReviewResult) {
  if (result.state !== "review") throw new Error(result.message);
  return result.review;
}

async function submitted(id: string) {
  const pending = review(await prepareGuidedApprovalReview(ids.owner, id));
  const confirmed = review(await confirmGuidedApprovalReview(ids.owner, pending.reviewId));
  const stored = (
    await db().query(
      `select r.approval_id,r.receipt_id,c.result,a.row_version
       from guided_quote_approval_reviews r join command_receipts c on c.id=r.receipt_id
       join human_approvals a on a.id=r.approval_id where r.id=$1`,
      [confirmed.reviewId],
    )
  ).rows[0];
  return { confirmed, stored };
}

async function decide(
  submission: Awaited<ReturnType<typeof submitted>>,
  decision: "approve" | "reject",
) {
  const { stored, confirmed } = submission;
  const result = await decideGuidedQuote({
    actor: ids.manager,
    approvalId: stored.approval_id,
    decision,
    expectedVersion: stored.row_version,
    expectedDigest: confirmed.digest,
    notes: "Task 2 shared manager notes",
  });
  return (
    await db().query(
      `select c.id,a.reviewer_notes from command_receipts c
       join human_approvals a on a.id::text=c.idempotency_key where c.id=$1`,
      [result.receiptId],
    )
  ).rows[0];
}

async function issue(id: string) {
  const submission = await submitted(id);
  const decision = await decide(submission, "approve");
  const expires = Date.now() + 3600000;
  const pdf = await guidedQuotationPdf(ids.owner, id, {
    digest: submission.confirmed.digest,
    expires,
  });
  await db().query(
    `insert into guided_quotation_issue_grants(owner_id,quote_id,decision_receipt,pdf_receipt,granted_by,reason)
       values($1,$2,$3,$4,$5,'Disposable Task 2 issue')`,
    [ids.owner, id, decision.id, pdf.receipt, ids.admin],
  );
  const ready = await guidedQuotationIssue(ids.owner, id);
  if (ready.status !== "ready") throw new Error("Expected issue to be ready");
  const issued = await guidedQuotationIssue(ids.owner, id, {
    digest: ready.digest,
    expires,
  });
  if (issued.status !== "issued") throw new Error("Expected saved issue");
  const version = (
    await db().query(
      `select v.version_number from quotes q join quote_versions v on v.id=q.issued_version_id where q.id=$1`,
      [id],
    )
  ).rows[0].version_number;
  const evidence = {
    approval_id: submission.stored.approval_id,
    approval_request_receipt: submission.stored.receipt_id,
    decision_receipt: decision.id,
    issued_version: version,
  };
  return evidence;
}

async function issuedQuote(label: string) {
  const current = await quote(label);
  return { current, evidence: await issue(current.id) };
}

async function renewalQuote() {
  const [accountId, clientId, productId, engagementId, dealId, reviewId, receiptId] = Array.from(
    { length: 7 },
    () => randomUUID(),
  );
  const name = "Disposable Task 2 renewal " + accountId;
  await db().query("insert into accounts(id,name,account_owner) values($1,$2,$3)", [
    accountId,
    name,
    ids.owner,
  ]);
  await db().query(
    "insert into clients(id,company_name,account_id,account_owner) values($1,$2,$3,$4)",
    [clientId, name, accountId, ids.owner],
  );
  await db().query("insert into products(id,name,billing_type) values($1,$2,'retainer')", [
    productId,
    name,
  ]);
  await db().query(
    `insert into engagements(id,client_id,product_id,owner,value,billing_period,start_date,renewal_date,status,health_score,renewal_risk,last_touch_at)
       values($1,$2,$3,$4,1980,'monthly','2026-01-01','2099-01-10','active',60,'medium','2026-10-01')`,
    [engagementId, clientId, productId, ids.owner],
  );
  const current = await quote("renewal", sales, clientId);
  await db().query(
    "insert into command_receipts(id,scope,actor_id,idempotency_key,request_hash) values($1,'test.renewal.draft',$2,$1::uuid::text,$3)",
    [receiptId, ids.owner, "a".repeat(64)],
  );
  await db().query(
    `insert into sales_renewal_reviews(id,owner_id,engagement_id,client_digest,consent_digest,sealed,state,expires_at)
       values($1,$2,$3,$4,$4,null,'saved',now()+interval '1 day')`,
    [reviewId, ids.owner, engagementId, "b".repeat(64)],
  );
  await db().query(
    `insert into deals(id,account_id,quote_id,name,stage,status,probability,value,currency,expected_close_date,owner,renewal_engagement_id)
       values($1,$2,$3,$4,'proposal','open',0,1980,'HKD','2099-01-10',$5,$6)`,
    [dealId, accountId, current.id, name, ids.owner, engagementId],
  );
  await db().query(
    `insert into sales_renewal_drafts(id,owner_id,engagement_id,client_id,account_id,review_id,receipt_id,deal_id,brief_id,quote_id,proposal)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      randomUUID(),
      ids.owner,
      engagementId,
      clientId,
      accountId,
      reviewId,
      receiptId,
      dealId,
      current.briefId,
      current.id,
      {
        company: name,
        goal: "renew",
        title: name,
        currency: "HKD",
        lines: [],
        total: 1980,
        source_hash: "c".repeat(64),
      },
    ],
  );
  return { current, engagementId };
}

async function elapseQuoteValidity(quoteId: string) {
  await transaction(async (db) => {
    // Simulate elapsed validity for this frozen fixture without changing the database clock.
    await db.query("set local session_replication_role = replica");
    await db.query("update quotes set valid_until=current_date-2 where id=$1 and created_by=$2", [
      quoteId,
      ids.owner,
    ]);
  });
}

async function counts() {
  return (
    await db().query(
      `select (select count(*) from quotes where created_by in ($1,$2,$3)) quotes,
            (select count(*) from human_approvals where requested_by in ($1,$2,$3)) approvals,
            (select count(*) from command_receipts where actor_id in ($1,$2,$3)) receipts,
            (select count(*) from guided_quotation_sends where owner_id in ($1,$2,$3)) sends,
            (select count(*) from guided_quote_approval_reviews where owner_id in ($1,$2,$3)) reviews`,
      [ids.owner, ids.other, ids.manager],
    )
  ).rows[0];
}

function expectUnavailable(result: unknown, selector: string) {
  expect(result).toEqual({
    read_only: true,
    quote_number: selector,
    quotation_status: null,
    stage: "unavailable",
    as_of: expect.any(String),
  });
}

describe.runIf(Boolean(process.env.DATABASE_TEST_URL))(
  "exact quotation approval status MCP",
  () => {
    beforeAll(async () => {
      const url = new URL(process.env.DATABASE_TEST_URL!);
      if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
        throw new Error("Quotation status fixtures require a disposable loopback database");
      local.pool = new Pool({
        connectionString: url.href,
        types: {
          getTypeParser: ((oid: number, format?: "text" | "binary") =>
            oid === 1700
              ? Number
              : pgTypes.getTypeParser(oid, format)) as typeof pgTypes.getTypeParser,
        },
      });
      environment();
      for (const [key, id] of Object.entries(ids)) {
        const role = key === "owner" || key === "other" ? "sales" : key;
        await db().query(
          "insert into profiles(id,email,name,role,status) values($1,$2,$1,$3,'active')",
          [id, id + "@example.invalid", role],
        );
      }
      await db().query("update profiles set manager_profile_id=$1 where id=any($2::text[])", [
        ids.manager,
        [ids.owner, ids.other],
      ]);
      sales = await auth(ids.owner);
    });
    beforeEach(() => {
      environment();
      // Loopback Postgres backs the commands. Neon consent is represented by a stable binding.
      vi.spyOn(leadAccess, "leadConsent").mockResolvedValue("a".repeat(64));
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });
    afterAll(async () => {
      vi.unstubAllEnvs();
      await local.pool?.end();
    });

    it("lists the read-only tool only for the configured Sales reader", async () => {
      const registered = (await (await connect()).listTools()).tools.find(
        (item) => item.name === tool,
      );
      expect(registered?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(registered?.inputSchema).toMatchObject({
        additionalProperties: false,
        required: ["quote_number"],
      });
      for (const overrides of [
        { credential: { kind: "oauth", clientId: "ordinary" } },
        { credential: { kind: "personal", tokenId: "personal-fixture" } },
        { scopes: ["write"] },
      ] satisfies Partial<McpToolContext>[]) {
        const client = await connect(overrides);
        expect((await client.listTools()).tools.map((item) => item.name)).not.toContain(tool);
        const call = await client.callTool({
          name: tool,
          arguments: { quote_number: "Q209999999" },
        });
        expect(call.isError).toBe(true);
      }
    });

    it("reads a draft and a prepared draft without creating records or opening a browser", async () => {
      const draft = await quote("draft");
      const prepared = await quote("awaiting browser");
      const browser = review(await prepareGuidedApprovalReview(ids.owner, prepared.id));
      const client = await connect();
      const before = await counts();
      const start = Date.now();
      const result = await lookup(client, "  " + draft.number + "  ");
      expect(result).toEqual({
        read_only: true,
        quote_number: draft.number,
        quotation_status: "draft",
        stage: "draft",
        as_of: expect.any(String),
      });
      expect(Date.parse(result.as_of)).toBeGreaterThanOrEqual(start);
      expect(Date.parse(result.as_of)).toBeLessThanOrEqual(Date.now());

      const row = (
        await db().query(
          `select q.total_value,r.expires_at,r.receipt_id from quotes q
         join guided_quote_approval_reviews r on r.quote_id=q.id where r.id=$1`,
          [browser.reviewId],
        )
      ).rows[0];
      const current = await readGuidedApprovalReview(ids.owner, browser.reviewId);
      expect(row.receipt_id).toBeNull();
      expect(await lookup(client, prepared.number)).toEqual({
        read_only: true,
        quote_number: prepared.number,
        quotation_status: "draft",
        stage: "awaiting_browser",
        as_of: expect.any(String),
        approval_review_url: origin + "/api/guided-quote-submission?id=" + browser.reviewId,
        approval_review_expires_at: row.expires_at.toISOString(),
        approval_summary: expect.objectContaining({
          quoteNumber: prepared.number,
          total: row.total_value,
        }),
      });
      expect((await lookup(client, prepared.number)).approval_summary).toEqual(current?.summary);
      expect(await counts()).toEqual(before);
    });

    it("matches the stored submission receipt and the existing briefing manager link", async () => {
      const current = await quote("pending manager");
      const { stored, confirmed } = await submitted(current.id);
      const client = await connect();
      const managerUrl = origin + "/api/guided-quote-approval?id=" + stored.approval_id;
      const approval = {
        approval_id: stored.approval_id,
        approval_request_receipt: stored.receipt_id,
        reviewer_name: ids.manager,
        manager_url: managerUrl,
      };
      const briefing = await json(client, "get_daily_sales_briefing", {
        view: "deals",
        reference: (await import("@/server/native-ops/briefing-access.server")).refFor(
          ids.owner,
          "quote:" + current.briefId + ":routing",
        ),
      });
      expect(briefing.items).toContainEqual(expect.objectContaining(approval));
      expect(await lookup(client, current.number)).toMatchObject({
        quote_number: current.number,
        quotation_status: "pending_approval",
        stage: "pending_manager",
        ...approval,
        approval_summary: { total: stored.result.total, quoteNumber: current.number },
      });
      expect(confirmed.current.managerUrl).toBe(managerUrl);
    });

    it.each([
      ["approve", "approved_internally", "approved"],
      ["reject", "changes_requested", "rejected"],
    ] as const)(
      "maps a stored %s decision independently of the submission",
      async (choice, stage, status) => {
        const current = await quote(stage);
        const submission = await submitted(current.id);
        const decision = await decide(submission, choice);
        const result = await lookup(await connect(), current.number);
        expect(result).toMatchObject({
          stage,
          quotation_status: status,
          approval_id: submission.stored.approval_id,
          approval_request_receipt: submission.stored.receipt_id,
          decision_receipt: decision.id,
        });
        if (choice === "reject") expect(result.reviewer_notes).toBe(decision.reviewer_notes);
        expect(result).not.toHaveProperty("issued_version");
        expect(result).not.toHaveProperty("manager_url");
      },
    );

    it("preserves earlier receipts through actual issuance and client acceptance", async () => {
      const { current, evidence } = await issuedQuote("issued and accepted");
      const client = await connect();
      expect(await lookup(client, current.number)).toMatchObject({
        stage: "issued",
        quotation_status: "sent",
        ...evidence,
      });
      vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "false");
      await acceptQuoteCommand(await auth(ids.accounting), {
        id: current.id,
        acceptanceEvidence: { reference: "Disposable signed acceptance" },
      });
      vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "true");
      expect(await lookup(client, current.number)).toMatchObject({
        stage: "accepted",
        quotation_status: "accepted",
        ...evidence,
      });
    });

    it("reports an expired quotation with no approval evidence", async () => {
      const expired = await quote("expired");
      review(await prepareGuidedApprovalReview(ids.owner, expired.id));
      await db().query("update quotes set status='expired' where id=$1", [expired.id]);
      expect(await lookup(await connect(), expired.number)).toEqual({
        read_only: true,
        quote_number: expired.number,
        quotation_status: "expired",
        stage: "expired",
        as_of: expect.any(String),
      });
    });

    it("rejects invalid, missing, foreign and case-transformed selectors without writes", async () => {
      const own = await quote("exact case");
      const other = await auth(ids.other);
      const foreign = await quote("foreign", other);
      vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", ids.other);
      review(await prepareGuidedApprovalReview(ids.other, foreign.id));
      vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", ids.owner);
      const client = await connect();
      const before = await counts();
      for (const selector of [
        foreign.number,
        "Q9876543210123",
        own.number.toLowerCase(),
        foreign.number.toLowerCase(),
      ]) {
        expectUnavailable(await lookup(client, selector), selector);
      }
      for (const args of [
        { quote_number: "  " },
        { quote_number: "not-a-quote" },
        { quote_number: own.number, other: true },
        {},
      ]) {
        const result = await client.callTool({ name: tool, arguments: args });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).not.toContain(foreign.id);
      }
      expect(await counts()).toEqual(before);
    });

    it("withholds a superseded preparation, withdrawn approval and unauthorised reviewer", async () => {
      const replaced = await quote("superseded");
      const prepared = review(await prepareGuidedApprovalReview(ids.owner, replaced.id));
      await db().query("update guided_quote_approval_reviews set state='superseded' where id=$1", [
        prepared.reviewId,
      ]);
      const withdrawn = await quote("withdrawn");
      const old = await submitted(withdrawn.id);
      const waiting = await quote("reviewer removed");
      const replacement = await submitted(waiting.id);
      await db().query(
        "update human_approvals set status='superseded',superseded_by=$2 where id=$1",
        [old.stored.approval_id, replacement.stored.approval_id],
      );
      await db().query("delete from sales_quote_reviewer_assignments where quote_id=$1", [
        waiting.id,
      ]);
      await db().query("update profiles set status='deactivated' where id=$1", [ids.manager]);
      try {
        const orphan = await connect();
        for (const selector of [replaced.number, withdrawn.number, waiting.number]) {
          expectUnavailable(await lookup(orphan, selector), selector);
        }
      } finally {
        await db().query("update profiles set status='active' where id=$1", [ids.manager]);
      }
    });

    it("keeps withdrawn approval evidence unavailable after quotation validity elapses", async () => {
      const current = await quote("expired withdrawal");
      const { confirmed, stored } = await submitted(current.id);
      const replacement = await submitted((await quote("withdrawal replacement")).id);
      const client = await connect();
      expect(await lookup(client, current.number)).toMatchObject({
        stage: "pending_manager",
        approval_request_receipt: stored.receipt_id,
        manager_url: expect.any(String),
      });
      await db().query(
        "update human_approvals set status='superseded',superseded_by=$2 where id=$1",
        [stored.approval_id, replacement.stored.approval_id],
      );
      expectUnavailable(await lookup(client, current.number), current.number);

      await elapseQuoteValidity(current.id);

      expectUnavailable(await lookup(client, current.number), current.number);
      expect(
        (await readGuidedApprovalReview(ids.owner, confirmed.reviewId))?.receipt?.receiptId,
      ).toBe(stored.receipt_id);
    });

    it("reports elapsed validity on a stored sent quotation and retains its receipt", async () => {
      const { current, evidence } = await issuedQuote("elapsed issuance");
      await elapseQuoteValidity(current.id);
      const result = await lookup(await connect(), current.number);
      expect(result).toMatchObject({ ...evidence, stage: "expired", quotation_status: "sent" });
      expect(result).not.toHaveProperty("manager_url");
    });

    it("withholds the manager action after the signed-off brief terms change", async () => {
      const current = await quote("stale pending manager");
      const submission = await submitted(current.id);
      const client = await connect();
      expect(await lookup(client, current.number)).toHaveProperty("manager_url");
      await saveBrief(sales, {
        briefId: current.briefId,
        version: 1,
        receiptId: randomUUID(),
        scope: { ...scope, timeline: "Six weeks" },
      });
      const result = await lookup(client, current.number);
      expect(result).toMatchObject({
        stage: "unavailable",
        quotation_status: "pending_approval",
        approval_request_receipt: submission.stored.receipt_id,
      });
      expect(result).not.toHaveProperty("manager_url");
    });

    it("preserves the receipt for an earlier issued quotation after its family moves on", async () => {
      const { current, evidence } = await issuedQuote("earlier issued version");
      const replacement = await saveSalesQuote(sales, {
        briefId: current.briefId,
        version: 1,
        previousId: current.id,
        templateId: current.templateId,
        prices: [{ rateId: null, unitPrice: 1000, discount: 10, reason: "Disposable replacement" }],
        paymentTerms: "30 days",
        validUntil: "2099-10-01",
        overBudget: false,
        receiptId: randomUUID(),
      });
      const replacementEvidence = await issue(replacement.id);
      if (!replacement.number) throw new Error("Expected a replacement quotation number");
      const client = await connect();
      expect(await lookup(client, replacement.number)).toMatchObject({
        ...replacementEvidence,
        stage: "issued",
      });
      const result = await lookup(client, current.number);
      const { issued_version: earlierVersion, ...history } = evidence;
      expect(earlierVersion).toBeGreaterThan(0);
      expect(result).toMatchObject({ ...history, stage: "unavailable", quotation_status: "sent" });
      expect(result).not.toHaveProperty("issued_version");
    });

    it("retains the submission and decision after guided issuance rollback", async () => {
      const { current, evidence } = await issuedQuote("issuance rollback");
      const client = await connect();
      expect(await lookup(client, current.number)).toMatchObject({ ...evidence, stage: "issued" });
      vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_ISSUANCE", "false");
      const { approval_request_receipt, decision_receipt } = evidence;
      const result = await lookup(client, current.number);
      expect(result).toMatchObject({
        approval_request_receipt,
        decision_receipt,
        stage: "unavailable",
        quotation_status: "sent",
      });
      expect(result).not.toHaveProperty("issued_version");
    });

    it("reloads Sales authorization after the MCP context was created", async () => {
      const current = await quote("revoked Sales");
      const client = await connect();
      await db().query("update profiles set status='deactivated' where id=$1", [ids.owner]);
      try {
        expectUnavailable(await lookup(client, current.number), current.number);
      } finally {
        await db().query("update profiles set status='active' where id=$1", [ids.owner]);
      }
    });

    it("withholds a quotation with no visible subject", async () => {
      const current = await quote("missing subject");
      await db().query(
        "update leads set assigned_to=null where id=(select lead_id from quotes where id=$1)",
        [current.id],
      );
      expectUnavailable(await lookup(await connect(), current.number), current.number);
    });

    it("withholds a quotation linked to another salesperson's brief", async () => {
      const current = await quote("foreign brief");
      await db().query("update sales_briefs set created_by=$2 where id=$1", [
        current.briefId,
        ids.other,
      ]);
      expectUnavailable(await lookup(await connect(), current.number), current.number);
    });

    it("withholds a renewal quotation when the engagement owner changes", async () => {
      vi.stubEnv("CLIENTOPS_RENEWAL_FOLLOWTHROUGH", "true");
      const { current, engagementId } = await renewalQuote();
      const client = await connect();
      expect(await lookup(client, current.number)).toHaveProperty("stage", "draft");
      await db().query("update engagements set owner=$2 where id=$1", [engagementId, ids.other]);
      expectUnavailable(await lookup(client, current.number), current.number);
    });

    it.each(["revoked assignment", "inactive reviewer", "approval permission denial"] as const)(
      "withholds a completed decision after %s while retaining browser history",
      async (change) => {
        const current = await quote(change);
        const submission = await submitted(current.id);
        const decision = await decide(submission, "reject");
        const client = await connect();
        expect(await lookup(client, current.number)).toHaveProperty(
          "decision_receipt",
          decision.id,
        );
        if (change === "revoked assignment") {
          await db().query(
            "update sales_quote_reviewer_assignments set revoked_at=now() where quote_id=$1",
            [current.id],
          );
        }
        if (change === "inactive reviewer") {
          await db().query("update profiles set status='deactivated' where id=$1", [ids.manager]);
        }
        if (change === "approval permission denial") {
          await db().query(
            `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
               values($1,'approvals.decide','deny','human_approval',$2,'Disposable Task 2 reviewer denial',$3)`,
            [ids.manager, submission.stored.approval_id, ids.admin],
          );
        }
        try {
          expectUnavailable(await lookup(client, current.number), current.number);
          const history = await readGuidedApprovalReview(ids.owner, submission.confirmed.reviewId);
          expect(history?.receipt?.receiptId).toBe(submission.stored.receipt_id);
          expect(history?.current.decisionReceiptId).toBe(decision.id);
        } finally {
          if (change === "inactive reviewer")
            await db().query("update profiles set status='active' where id=$1", [ids.manager]);
        }
      },
    );

    it("withholds accepted status when the exact approval is denied to Sales", async () => {
      const { current, evidence } = await issuedQuote("denied acceptance fallback");
      await db().query("update quotes set status='accepted' where id=$1", [current.id]);
      const client = await connect();
      await db().query(
        `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
           values($1,'approvals.view','deny','human_approval',$2,'Disposable Task 2 owner denial',$3)`,
        [ids.owner, evidence.approval_id, ids.admin],
      );
      expectUnavailable(await lookup(client, current.number), current.number);
    });

    it("hides the lookup after rollback while retaining the confirmed history", async () => {
      const current = await quote("flag rollback");
      const { confirmed, stored } = await submitted(current.id);
      const before = await counts();
      vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "false");
      const client = await connect();
      expect((await client.listTools()).tools.map((item) => item.name)).not.toContain(tool);
      const response = await client.callTool({
        name: tool,
        arguments: { quote_number: current.number },
      });
      expect(response.isError).toBe(true);
      expect(
        (await readGuidedApprovalReview(ids.owner, confirmed.reviewId))?.receipt?.receiptId,
      ).toBe(stored.receipt_id);
      expect(await counts()).toEqual(before);
    });
  },
);
