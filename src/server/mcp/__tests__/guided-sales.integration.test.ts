import { calculateSalesOffer } from "@/lib/sales-scope";
import { addLocalDays } from "@/lib/renewal-draft";
import { localDay } from "@/lib/sales-briefing";
import { renewalProgress } from "@/server/commands/renewal-progress.server";
import { guidedApprovalReviewsForQuotes } from "@/server/native-ops/guided-approval-signals.server";
import { readQuotePdfSnapshot } from "@/lib/quote-pdf-source";
import { assertCopySource, salesDigest } from "@/server/commands/sales-guard.server";
import {
  decideGuidedQuote,
  guidedQuoteReview,
} from "@/server/commands/guided-quote-decision.server";
import {
  getBriefing,
  getSalesActionCentre,
  resolveBriefingSubject,
} from "@/server/native-ops/briefing.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import { assignApproval } from "@/server/repositories/approvals";
import { guidedQuotationPdf } from "@/server/commands/guided-quotation-pdf.server";
import { createInbound } from "@/server/commands/sales-brief.server";
import { availableMcpTools, executeMcpTool } from "@/lib/mcp/tools.server";
import {
  saveSalesQuote,
  getSalesReview,
  getSalesHandoff,
} from "@/server/commands/sales-quote.server";
import {
  requestQuoteApprovalCommand,
  decideQuoteSendCommand,
  issueQuoteCommand,
  acceptQuoteCommand,
} from "@/server/commands/quote-lifecycle.server";
import {
  GUIDED_APPROVAL_REQUEST_SCOPE,
  confirmGuidedApprovalReview,
  getGuidedApprovalReceiptForApproval,
  getGuidedApprovalReviewForQuote,
  prepareGuidedApprovalReview,
  readGuidedApprovalReview,
} from "@/server/commands/guided-quote-approval.server";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, types as pgTypes } from "pg";
import { transaction, type Queryable } from "@/server/db/neon.server";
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

import {
  handleMcpRequest,
  resetMcpRateLimitForTests,
  type McpToolCallRecord,
} from "../protocol.server";
const receipts: McpToolCallRecord[] = [];
async function rpc(
  auth: RequestAuthorization,
  tool?: string,
  args: Record<string, unknown> = {},
  kind: "oauth" | "personal" = "oauth",
  clientId = "grok-uat",
  scopes: ("read" | "write")[] = ["read"],
) {
  const method = tool ? "tools/call" : "tools/list";
  const token = {
    credential:
      kind === "oauth"
        ? { kind: "oauth" as const, clientId }
        : { kind: "personal" as const, tokenId: "personal-test" },
    profileId: auth.actor.profileId,
    tokenName: "test",
    scopes,
  };
  const request = new Request("https://clientops-uat-20260930.vercel.app/api/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + (kind === "oauth" ? "test-oauth" : "fmcp_" + "a".repeat(64)),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: tool ? { name: tool, arguments: args } : {},
    }),
  });
  const reply = await handleMcpRequest(request, {
    resolveToken: async () => (kind === "personal" ? { token, authorization: auth } : null),
    resolveOAuthToken: async () => (kind === "oauth" ? { token, authorization: auth } : null),
    recordToolCall: async (entry) => {
      receipts.push(entry);
    },
  });
  expect(reply.status).toBe(200);
  const payload = await reply.json();
  if (!tool) return payload.result.tools;
  if (payload.error || payload.result?.isError) return { error: true };
  return JSON.parse(payload.result.content[0].text);
}
function useNativeOAuth() {
  vi.stubEnv("VERCEL_PROJECT_ID", "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ");
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
  vi.stubEnv("CLIENTOPS_NATIVE_OPS", "true");
  vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "true");
  vi.stubEnv("CLIENTOPS_MCP_OAUTH", "true");
  vi.stubEnv("CLIENTOPS_OPS_EXPLAIN", "false");
  vi.stubEnv("CLIENTOPS_OPS_SIMULATE", "true");
}
const holder = vi.hoisted(() => ({
  verified: [] as string[],
  charge: undefined as (() => void) | undefined,
  consents: 0,
  calls: undefined as number | undefined,
  pool: null as Pool | null,
  connectionPids: new Set<number>(),
}));
vi.mock("@/server/db/neon.server", () => ({
  query: async <T>(text: string, values: readonly unknown[] = [], db?: Queryable): Promise<T[]> =>
    (await (db ?? holder.pool!).query(text, [...values])).rows as T[],
  queryOne: async <T>(
    text: string,
    values: readonly unknown[] = [],
    db?: Queryable,
  ): Promise<T | null> =>
    ((await (db ?? holder.pool!).query(text, [...values])).rows[0] as T | undefined) ?? null,
  transaction: async <T>(work: (db: Queryable) => Promise<T>): Promise<T> => {
    const client = await holder.pool!.connect();
    try {
      // Observe the connection before BEGIN so a read-only snapshot can set its isolation level.
      holder.connectionPids.add((await client.query("select pg_backend_pid() as pid")).rows[0].pid);
      holder.charge?.();
      await client.query("begin");
      const connection = client as unknown as Queryable;
      const result = await work(
        holder.calls === undefined
          ? connection
          : {
              query(sql, params) {
                holder.calls!++;
                holder.charge?.();
                if (
                  sql.includes("current_digest") &&
                  sql.includes("stored_digest") &&
                  Array.isArray(params?.[0])
                )
                  holder.verified.push(...params[0]);
                return connection.query(sql, params);
              },
            },
      );
      holder.charge?.();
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

import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
const hasDatabase = Boolean(process.env.DATABASE_TEST_URL);
const numericTypes = {
  getTypeParser: ((oid: number, format?: "text" | "binary") =>
    oid === 1700 ? Number : pgTypes.getTypeParser(oid, format)) as typeof pgTypes.getTypeParser,
};
const actorId = `lifecycle-admin-${randomUUID()}`;
const managerId = `lifecycle-manager-${randomUUID()}`;

function context(
  id: string,
  role: "admin" | "manager" | "sales" | "accounting",
): RequestAuthorization {
  return {
    session: {
      user: { id },
      session: { id: randomUUID() },
      profile: { id, role, status: "active" },
    } as AppSession,
    actor: {
      profileId: id,
      role,
      status: "active",
      managedDepartmentIds: [],
      managedTeamIds: [],
      directReportIds: role === "manager" ? [salesId] : [],
    },
    overrides: [],
    now: new Date(),
  };
}

import type { RequestAuthorization } from "@/server/auth/authorization.server";
import type { AppSession } from "@/lib/auth/neon-auth.server";
import {
  saveBrief,
  qualifyConsultation,
  getSalesWorkspace,
} from "@/server/commands/sales-brief.server";
const salesId = "sale-" + randomUUID(),
  accountingId = "accounts-" + randomUUID(),
  otherId = "other-" + randomUUID();
const sales = context(salesId, "sales");
const db = () => holder.pool!;
const sessionId = randomUUID(),
  memberId = randomUUID(),
  campaignId = randomUUID();
const scope = {
  objective: "Grow enquiries",
  title: "Launch",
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
async function makeLead() {
  const result = await db().query(
    "insert into leads(company_name,assigned_to,source,status) values('Similar Studio',$1,'email','new') returning id",
    [salesId],
  );
  return result.rows[0].id as string;
}
describe.runIf(hasDatabase)("guided sales", () => {
  // Every workflow uses the same local IP. Keep real limits within each workflow.
  beforeEach(resetMcpRateLimitForTests);
  beforeAll(async () => {
    vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
    vi.stubEnv("CLIENTOPS_SALES_PILOT", "true");
    vi.stubEnv("CLIENTOPS_CAMPAIGN_PILOT", "true");
    holder.pool = new Pool({
      connectionString: process.env.DATABASE_TEST_URL,
      types: numericTypes,
    });
    await runClientOpsMigrations(
      db(),
      await Promise.all(
        CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
          path,
          sql: await readFile(path, "utf8"),
        })),
      ),
    );
    for (const [id, role] of [
      [managerId, "manager"],
      [salesId, "sales"],
      [actorId, "admin"],
      [accountingId, "accounting"],
      [otherId, "sales"],
    ])
      await db().query(
        "insert into profiles(id,email,name,role,status) values ($1,$2,$1,$3,'active')",
        [id, id + "@example.invalid", role],
      );
    await db().query("update profiles set manager_profile_id=$1 where id=$2", [managerId, salesId]);
    await db().query("insert into campaigns(id,name,type,owner) values($1,'Launch','webinar',$2)", [
      campaignId,
      salesId,
    ]);
    await db().query(
      "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$2,'Launch',now()-interval '2 hours',now()-interval '1 hour','Asia/Hong_Kong')",
      [sessionId, campaignId],
    );
    await db().query(
      "insert into campaign_pilot_access values($1,true,true,now()+interval '1 day')",
      [salesId],
    );
    await db().query(
      "insert into campaign_members(id,campaign_id,attendee_status,follow_up_owner) values($1,$2,'unknown',$3)",
      [memberId, campaignId, salesId],
    );
    await db().query("insert into campaign_private_people values($1,$2,$3,'Pilot guest')", [
      memberId,
      campaignId,
      memberId + "@example.invalid",
    ]);
    await db().query(
      "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation) values($1,$2,$3,'registered','attended',true)",
      [sessionId, campaignId, memberId],
    );
  }, 60000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await holder.pool?.end();
  });
  it("verifies interest, ownership and provenance and does not duplicate a consultation lead", async () => {
    const input = { sessionId, memberId, company: "Similar Studio", enquiry: "Requested call" };
    await expect(qualifyConsultation(context(otherId, "sales"), input)).rejects.toThrow();
    await expect(
      qualifyConsultation(sales, { ...input, memberId: randomUUID() }),
    ).rejects.toThrow();
    const one = await qualifyConsultation(sales, input);
    expect(await qualifyConsultation(sales, input)).toMatchObject({ id: one.id });
    expect(
      (
        await db().query("select source_campaign_id,campaign_member_id from leads where id=$1", [
          one.id,
        ])
      ).rows[0],
    ).toEqual({ source_campaign_id: campaignId, campaign_member_id: memberId });
  });
  it("resumes an inbound brief across sessions, checks revisions and loses access on reassignment", async () => {
    const leadId = await makeLead(),
      other = await makeLead();
    const input = {
      leadId,
      version: 0,
      scope: { ...scope, objective: "" },
      receiptId: randomUUID(),
    };
    const b = await saveBrief(sales, input);
    expect(await saveBrief(sales, input)).toEqual(b);
    const w = await getSalesWorkspace(sales, { leadId });
    expect(w.brief?.version).toBe(1);
    expect(w.blockers).toContain("Objective");
    expect((await getSalesWorkspace(sales, { leadId: other })).brief).toBeNull();
    await expect(saveBrief(sales, { ...input, receiptId: randomUUID() })).rejects.toThrow();
    await saveBrief(sales, { ...input, scope, version: 1, briefId: b.id, receiptId: randomUUID() });
    expect((await getSalesWorkspace(sales, { briefId: b.id })).brief?.version).toBe(2);
    await db().query("update leads set assigned_to=$2 where id=$1", [leadId, otherId]);
    await expect(getSalesWorkspace(sales, { briefId: b.id })).rejects.toThrow();
    await expect(saveBrief(sales, input)).rejects.toThrow();
    expect((await getSalesWorkspace(context(otherId, "sales"), { leadId })).brief?.version).toBe(2);
  });
  const manager = context(managerId, "manager"),
    issuer = context(actorId, "admin"),
    accounting = context(accountingId, "accounting");
  async function proposal(leadId?: string) {
    const ownerLead = leadId ?? (await makeLead());
    const brief = await saveBrief(sales, {
      leadId: ownerLead,
      scope,
      version: 0,
      receiptId: randomUUID(),
    });
    const templateId = (
      await db().query(
        "select id from quote_templates where active and business_unit='fimmick' limit 1",
      )
    ).rows[0].id as string;
    return {
      briefId: brief.id,
      version: 1,
      templateId,
      prices: [{ rateId: null, unitPrice: 1100, discount: 10, reason: "Pilot package" }],
      paymentTerms: "30 days",
      validUntil: "2099-10-01",
      overBudget: false,
      receiptId: randomUUID(),
    };
  }
  async function displayed(id: string) {
    return { id, assignedTo: managerId, expectedDigest: (await getSalesReview(sales, id))!.digest };
  }
  async function route(id: string, decision: "approved" | "rejected" = "approved") {
    const review = await requestQuoteApprovalCommand(sales, await displayed(id));
    expect(review.assigned_to).toBe(managerId);
    expect((await requestQuoteApprovalCommand(sales, await displayed(id))).id).toBe(review.id);
    return decideQuoteSendCommand(manager, {
      id,
      decision,
      approvalId: review.id,
      expectedVersion: review.row_version,
      notes: "Decision on pilot",
    });
  }
  async function issue(id: string) {
    await route(id);
    return issueQuoteCommand(issuer, { id });
  }
  async function pilotPendingQuote(extended = false) {
    const soloId = "pilot-" + randomUUID(),
      solo = context(soloId, "sales");
    await db().query(
      "insert into profiles(id,email,name,role,status)values($1,$2,$1,'sales','active')",
      [soloId, soloId + "@example.invalid"],
    );
    const lead = (
      await db().query(
        "insert into leads(company_name,assigned_to,source,status)values('Fictional Pilot Studio',$1,'email','new') returning id",
        [soloId],
      )
    ).rows[0].id as string;
    const brief = await saveBrief(solo, {
      leadId: lead,
      version: 0,
      scope: extended
        ? {
            ...scope,
            deliverables: [
              ...scope.deliverables,
              {
                service: "Review",
                description: "Editorial check",
                quantity: 1,
                rights: "One review",
                kind: "included",
              },
              {
                service: "Hosting",
                description: "Video archive",
                quantity: 1,
                rights: "Excluded rights",
                kind: "excluded",
              },
            ],
          }
        : scope,
      receiptId: randomUUID(),
    });
    const templateId = (
      await db().query(
        "select id from quote_templates where active and business_unit='fimmick' limit 1",
      )
    ).rows[0].id as string;
    if (extended)
      await db().query(
        "update quote_templates set default_terms_and_conditions='Pilot conditions' where id=$1",
        [templateId],
      );
    const q = await saveSalesQuote(solo, {
      briefId: brief.id,
      version: 1,
      templateId,
      prices: [
        { rateId: null, unitPrice: 500, discount: 10, reason: "Fictional UAT rehearsal package" },
      ],
      paymentTerms: "30 days",
      validUntil: "2099-10-01",
      overBudget: false,
      receiptId: randomUUID(),
    });
    if (extended)
      await db().query("update quote_templates set default_terms_and_conditions=null where id=$1", [
        templateId,
      ]);
    await db().query(
      "insert into sales_quote_reviewer_assignments(quote_id,owner_id,reviewer_id,reason)values($1,$2,$3,'Private UAT quotation approval pilot')",
      [q.id, soloId, managerId],
    );
    const review = await getSalesReview(solo, q.id);
    if (!review?.digest || review.reviewer?.id !== managerId) throw Error("Pilot reviewer missing");
    const approval = await requestQuoteApprovalCommand(solo, {
      id: q.id,
      assignedTo: managerId,
      expectedDigest: review.digest,
    });
    return { soloId, solo, lead, brief, q, approval, digest: review.digest };
  }
  async function cleanupPilot(f: Awaited<ReturnType<typeof pilotPendingQuote>>) {
    await db().query("delete from guided_quotation_pdfs where owner_id=$1", [f.soloId]);
    await db().query("delete from activity_logs where object_type='approval' and object_id=$1", [
      f.approval.id,
    ]);
    await db()
      .query("delete from notifications where object_type='approval' and object_id=$1", [
        f.approval.id,
      ])
      .catch(() => undefined);
    await db().query(
      "delete from command_receipts where actor_id=$1 or (actor_id=$2 and scope='quote.guided_decision')",
      [f.soloId, managerId],
    );
    await db().query(
      "delete from human_approvals where context_data->>'quote_id'=any(select id::text from quotes where created_by=$1)",
      [f.soloId],
    );
    await db().query("delete from sales_quote_reviewer_assignments where owner_id=$1", [f.soloId]);
    await db().query(
      "delete from sales_quote_reviews where quote_id in (select id from quotes where created_by=$1)",
      [f.soloId],
    );
    await db().query("delete from quotes where created_by=$1", [f.soloId]);
  }
  it("computes net prices, validates currency, reasons, overages and keeps internal notes private", async () => {
    const proposalInput = await proposal();
    const rateId = (
      await db().query(
        "insert into pricing_templates(service,currency,unit_price) values('Creative','USD',500) returning id",
      )
    ).rows[0].id;
    const p = proposalInput.prices[0];
    for (const invalid of [
      { ...p, reason: " " },
      { ...p, rateId },
      { ...p, unitPrice: 2000 },
      { ...p, unitPrice: null },
    ])
      await expect(
        saveSalesQuote(sales, { ...proposalInput, prices: [invalid] } as typeof proposalInput),
      ).rejects.toThrow();
    const d = await saveSalesQuote(sales, proposalInput);
    expect(d.total).toBe(1980);
    expect(await saveSalesQuote(sales, proposalInput)).toEqual(d);
    await expect(
      requestQuoteApprovalCommand(sales, { id: d.id, assignedTo: salesId }),
    ).rejects.toThrow();
    await route(d.id);
    const details = await getSalesReview(manager, d.id);
    expect(JSON.stringify(details)).toContain("Pilot package");
    await expect(getSalesReview(context(otherId, "sales"), d.id)).rejects.toThrow();
    const issued = await issueQuoteCommand(issuer, { id: d.id });
    expect(JSON.stringify(issued.version.snapshot)).not.toContain("Pilot package");
  });
  it("blocks stale scope at review, allows rejection and creates a linked replacement", async () => {
    const input = await proposal();
    const d = await saveSalesQuote(sales, input);
    const a = await requestQuoteApprovalCommand(sales, await displayed(d.id));
    await saveBrief(sales, {
      briefId: input.briefId,
      version: 1,
      scope: { ...scope, timeline: "1 week" },
      receiptId: randomUUID(),
    });
    await expect(
      decideQuoteSendCommand(manager, {
        id: d.id,
        approvalId: a.id,
        decision: "approved",
        expectedVersion: a.row_version,
      }),
    ).rejects.toThrow();
    await route(d.id, "rejected");
    const replacement = await saveSalesQuote(sales, {
      ...input,
      version: 2,
      previousId: d.id,
      receiptId: randomUUID(),
    });
    expect(replacement.id).not.toBe(d.id);
    await route(replacement.id);
  });
  it("keeps an issued original eligible until a replacement is issued", async () => {
    const input = await proposal();
    const original = await saveSalesQuote(sales, input);
    const first = await issue(original.id);
    const revision = await saveSalesQuote(sales, {
      ...input,
      previousId: first.quote.id,
      receiptId: randomUUID(),
    });
    await issue(revision.id);
    vi.stubEnv("VERCEL_PROJECT_ID", "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
    vi.stubEnv("CLIENTOPS_NATIVE_OPS", "true");
    vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "true");
    const { checkHandoff } = await import("@/server/native-ops/workforce.server");
    expect((await checkHandoff(sales, original.id)).title).toBe("Superseded quote");
    useNativeOAuth();
    const current = await rpc(sales, "get_client_360", { quote_number: revision.number });
    expect(current.status).toBe("brief");
    expect(JSON.stringify(current.quotes)).toContain(revision.number);
    expect(JSON.stringify(current.quotes)).not.toContain(original.number);
    vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "false");
    await expect(
      acceptQuoteCommand(accounting, {
        id: original.id,
        acceptanceEvidence: { reference: "test" },
      }),
    ).rejects.toThrow(/superseded/i);
  });
  it("acceptance of v1 blocks v2 issue and yields one job for the qualified webinar lead", async () => {
    const lead = await qualifyConsultation(sales, {
      sessionId,
      memberId,
      company: "Similar Studio",
      enquiry: "Requested call",
    });
    const input = await proposal(lead.id);
    const d = await saveSalesQuote(sales, input);
    await issue(d.id);
    const revision = await saveSalesQuote(sales, {
      ...input,
      previousId: d.id,
      receiptId: randomUUID(),
    });
    await route(revision.id);
    await expect(
      acceptQuoteCommand(accounting, { id: d.id, acceptanceEvidence: { reference: " " } }),
    ).rejects.toThrow();
    const acceptance = { id: d.id, acceptanceEvidence: { reference: "UAT signed copy" } };
    const accepted = await acceptQuoteCommand(accounting, acceptance);
    expect((await acceptQuoteCommand(accounting, acceptance)).jobSheet.id).toBe(
      accepted.jobSheet.id,
    );
    await expect(issueQuoteCommand(issuer, { id: revision.id })).rejects.toThrow(/change order/i);
    const handoff = await getSalesHandoff(sales, d.id);
    expect(handoff.sheet?.id).toBe(accepted.jobSheet.id);
    expect(handoff.blockers).toContain("PO or exception reason");
    await expect(getSalesHandoff(context(otherId, "sales"), d.id)).rejects.toThrow();
    expect(
      (
        await db().query("select count(*)::int n from job_sheets where quote_id=any($1::uuid[])", [
          [d.id, revision.id],
        ])
      ).rows[0].n,
    ).toBe(1);
  });
  it("serializes racing acceptance and issue with one winning transaction", async () => {
    const input = await proposal();
    const original = await saveSalesQuote(sales, input);
    await issue(original.id);
    const revision = await saveSalesQuote(sales, {
      ...input,
      previousId: original.id,
      receiptId: randomUUID(),
    });
    await route(revision.id);
    const results = await Promise.allSettled([
      issueQuoteCommand(issuer, { id: revision.id }),
      acceptQuoteCommand(accounting, {
        id: original.id,
        acceptanceEvidence: { reference: "Signed v1" },
      }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const b = (
      await db().query("select issued_quote_id,accepted_quote_id from sales_briefs where id=$1", [
        input.briefId,
      ])
    ).rows[0];
    expect(
      b.issued_quote_id === revision.id
        ? b.accepted_quote_id === null
        : b.accepted_quote_id === original.id,
    ).toBe(true);
  });
  it("advertises only safe guided sales reads under the isolated pilot switch", async () => {
    const tools = availableMcpTools().filter((t) => t.definition.name.startsWith("get_sales_"));
    expect(tools.map((t) => t.definition.name)).toEqual([
      "get_sales_workspace",
      "get_sales_catalog",
      "get_sales_review",
      "get_sales_handoff",
    ]);
    const input = await proposal();
    const draft = await saveSalesQuote(sales, input);
    const call = (i: number, args: Record<string, unknown>, auth = sales) =>
      executeMcpTool(
        tools[i],
        {
          authorization: auth,
          session: auth.session,
          credential: { kind: "oauth", clientId: "grok" },
          tokenName: "test",
          scopes: ["read"],
        },
        args,
      );
    expect((await call(0, { brief_id: input.briefId })).result.content[0].text).toContain(draft.id);
    expect(
      (await call(0, { brief_id: input.briefId }, context(otherId, "sales"))).result.isError,
    ).toBe(true);
    expect((await call(0, { actor_id: salesId })).result.isError).toBe(true);
    expect((await call(1, {})).result.content[0].text).toContain(input.templateId);
    expect((await call(2, { quote_id: draft.id })).result.content[0].text).toContain(
      "Pilot package",
    );
    expect((await call(3, { quote_id: draft.id })).result.content[0].text).toContain(
      "Manager approval",
    );
    vi.stubEnv("CLIENTOPS_SALES_PILOT", "false");
    expect(availableMcpTools().some((t) => t.definition.name.startsWith("get_sales_"))).toBe(false);
    vi.stubEnv("CLIENTOPS_SALES_PILOT", "true");
  });
  it("rejects a stale draft edit and a rate change between preview and save", async () => {
    const input = await proposal();
    const draft = await saveSalesQuote(sales, input);
    const review = await getSalesReview(sales, draft.id);
    const edit = {
      ...input,
      previousId: draft.id,
      previousDigest: review!.digest,
      receiptId: randomUUID(),
      paymentTerms: "60 days",
    };
    await saveSalesQuote(sales, edit);
    await expect(saveSalesQuote(sales, { ...edit, receiptId: randomUUID() })).rejects.toThrow();
    const fresh = await proposal();
    const rate = (
      await db().query(
        "insert into pricing_templates(service,currency,unit_price)values('Creative','HKD',700) returning id",
      )
    ).rows[0];
    await expect(
      saveSalesQuote(sales, {
        ...fresh,
        prices: [{ rateId: rate.id, expectedRate: 600, unitPrice: null, reason: "", discount: 0 }],
      }),
    ).rejects.toThrow();
  });
  it("allows a missing budget only for an exact reviewed proposal and seals its opportunity link", async () => {
    const leadId = await makeLead();
    const draft = await proposal(leadId);
    const reviewedScope = { ...scope, budget: null };
    const brief = await saveBrief(sales, {
      briefId: draft.briefId,
      version: draft.version,
      scope: reviewedScope,
      receiptId: randomUUID(),
    });
    const { rows } = await db().query<{ id: string }>(
      "insert into deals(name,owner,lead_id) values('Options test',$1,$2) returning id",
      [salesId, leadId],
    );
    const input = { ...draft, version: brief.version };
    const offer = calculateSalesOffer(reviewedScope, input.prices, []);
    const reviewed = {
      scope: reviewedScope,
      offer,
      proposal: { dealId: rows[0].id, accountId: null },
    };
    await expect(saveSalesQuote(sales, input)).rejects.toThrow(/Complete the brief/);
    await expect(
      transaction((tx) =>
        saveSalesQuote(sales, input, tx, { ...reviewed, offer: { ...offer, total: 1 } }),
      ),
    ).rejects.toThrow(/pricing changed/);
    const saved = await transaction((tx) => saveSalesQuote(sales, input, tx, reviewed));
    const review = await getSalesReview(sales, saved.id);
    expect(review).toMatchObject({ stale: false, scope: { budget: null }, over_budget: false });
    const quote = await db().query("select deal_id, total_value from quotes where id=$1", [
      saved.id,
    ]);
    expect(quote.rows).toEqual([{ deal_id: rows[0].id, total_value: offer.total }]);
  });
  it("rejects an unreviewed budget overrun and displays the confirmed exception", async () => {
    const p = await proposal();
    const request = { ...p, prices: [{ ...p.prices[0], unitPrice: 2500 }] };
    await expect(saveSalesQuote(sales, request)).rejects.toThrow();
    const saved = await saveSalesQuote(sales, { ...request, overBudget: true });
    await requestQuoteApprovalCommand(sales, await displayed(saved.id));
    expect((await getSalesReview(manager, saved.id))?.over_budget).toBe(true);
  });
  it("requires a fresh reviewed digest and reviewer and protects pending receipts", async () => {
    const input = await proposal();
    const q = await saveSalesQuote(sales, input);
    await expect(getSalesReview(manager, q.id)).rejects.toThrow();
    const old = await displayed(q.id);
    await saveSalesQuote(sales, {
      ...input,
      receiptId: randomUUID(),
      previousId: q.id,
      previousDigest: old.expectedDigest,
      paymentTerms: "45 days",
    });
    await expect(requestQuoteApprovalCommand(sales, old)).rejects.toThrow();
    await expect(requestQuoteApprovalCommand(sales, { id: q.id })).rejects.toThrow();
    const live = await displayed(q.id);
    await requestQuoteApprovalCommand(sales, live);
    await expect(requestQuoteApprovalCommand(context(otherId, "sales"), live)).rejects.toThrow();
    await expect(getSalesReview(issuer, q.id)).rejects.toThrow();
    expect((await getSalesReview(manager, q.id))?.reviewer?.id).toBe(managerId);
  });

  it("assigns one exact UAT quotation to a manager without changing the reporting line", async () => {
    useNativeOAuth();
    const soloId = "solo-" + randomUUID(),
      solo = context(soloId, "sales"),
      quoteIds: string[] = [];
    await db().query(
      "insert into profiles(id,email,name,role,status)values($1,$2,$1,'sales','active')",
      [soloId, soloId + "@example.invalid"],
    );
    try {
      const lead = (
        await db().query(
          "insert into leads(company_name,assigned_to,source,status)values('Similar Studio',$1,'email','new') returning id",
          [soloId],
        )
      ).rows[0].id as string;
      const brief = await saveBrief(solo, {
        leadId: lead,
        version: 0,
        scope,
        receiptId: randomUUID(),
      });
      const templateId = (
        await db().query(
          "select id from quote_templates where active and business_unit='fimmick' limit 1",
        )
      ).rows[0].id as string;
      const q = await saveSalesQuote(solo, {
        briefId: brief.id,
        version: 1,
        templateId,
        prices: [{ rateId: null, unitPrice: 1100, discount: 10, reason: "Pilot package" }],
        paymentTerms: "30 days",
        validUntil: "2099-10-01",
        overBudget: false,
        receiptId: randomUUID(),
      });
      quoteIds.push(q.id);
      const { missingReviewerSql } = await import("../../native-ops/checks.server");
      const { eligibleReviewer } = await import("../../commands/sales-guard.server");
      const missing = async () =>
        (await db().query(missingReviewerSql(), [soloId])).rows.map((row) => row.id);
      expect((await getSalesReview(solo, q.id))?.reviewer).toBeNull();
      expect(await missing()).toContain(q.id);
      await db().query(
        "insert into sales_quote_reviewer_assignments(quote_id,owner_id,reviewer_id,reason)values($1,$2,$3,'Private UAT quotation approval pilot')",
        [q.id, soloId, managerId],
      );
      vi.stubEnv("CLIENTOPS_QUOTATION_QUOTE_PILOT", "false");
      expect((await getSalesReview(solo, q.id))?.reviewer).toBeNull();
      expect(await missing()).toContain(q.id);
      vi.stubEnv("CLIENTOPS_QUOTATION_QUOTE_PILOT", "true");
      const review = await getSalesReview(solo, q.id);
      expect(review?.reviewer).toEqual({ id: managerId, name: managerId });
      expect(await eligibleReviewer(db(), soloId, randomUUID())).toBeNull();
      expect(await missing()).not.toContain(q.id);
      await expect(
        requestQuoteApprovalCommand(solo, { id: q.id, assignedTo: managerId }),
      ).rejects.toThrow();
      await expect(
        requestQuoteApprovalCommand(solo, {
          id: q.id,
          assignedTo: salesId,
          expectedDigest: review!.digest,
        }),
      ).rejects.toThrow();
      await db().query(
        "update sales_quote_reviewer_assignments set revoked_at=now() where quote_id=$1",
        [q.id],
      );
      await expect(
        requestQuoteApprovalCommand(solo, {
          id: q.id,
          assignedTo: managerId,
          expectedDigest: review!.digest,
        }),
      ).rejects.toThrow();
      await db().query(
        "update sales_quote_reviewer_assignments set revoked_at=null where quote_id=$1",
        [q.id],
      );
      const confirmation = { id: q.id, assignedTo: managerId, expectedDigest: review!.digest };
      const approval = await requestQuoteApprovalCommand(solo, confirmation);
      expect(approval).toMatchObject({
        assigned_to: managerId,
        requested_by: soloId,
        status: "pending",
      });
      expect(await requestQuoteApprovalCommand(solo, confirmation)).toMatchObject({
        id: approval.id,
        status: "pending",
      });
      expect(
        (
          await db().query(
            "select count(*)::int count from human_approvals where approval_type='quote_send' and context_data->>'quote_id'=$1",
            [q.id],
          )
        ).rows[0].count,
      ).toBe(1);
      expect(
        (await db().query("select status from quotes where id=$1", [q.id])).rows[0].status,
      ).toBe("pending_approval");
      expect((await getSalesReview(solo, q.id))?.status).toBe("pending_approval");
      expect(
        (await db().query("select manager_profile_id from profiles where id=$1", [soloId])).rows[0]
          .manager_profile_id,
      ).toBeNull();
    } finally {
      vi.stubEnv("CLIENTOPS_QUOTATION_QUOTE_PILOT", "false");
      await db().query("delete from sales_quote_reviewer_assignments where owner_id=$1", [soloId]);
      await db().query(
        "delete from human_approvals where context_data->>'quote_id'=any($1::text[])",
        [quoteIds],
      );
      await db().query(
        "delete from sales_quote_reviews where quote_id in (select id from quotes where created_by=$1)",
        [soloId],
      );
      await db().query("delete from quotes where created_by=$1", [soloId]);
    }
  });
  it("guided quotation manager approves or rejects once and blocks the ordinary decision path", async () => {
    useNativeOAuth();
    vi.stubEnv("CLIENTOPS_QUOTATION_QUOTE_PILOT", "true");
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_DECISIONS", "true");
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", managerId);
    const approved = await pilotPendingQuote(),
      rejected = await pilotPendingQuote();
    try {
      await expect(
        assignApproval({ id: approved.approval.id, assignedTo: managerId }, issuer),
      ).rejects.toThrow();
      await expect(
        decideQuoteSendCommand(issuer, {
          id: approved.q.id,
          approvalId: approved.approval.id,
          decision: "approved",
          expectedVersion: approved.approval.row_version,
          notes: "Attempt through ordinary queue",
        }),
      ).rejects.toThrow();
      expect(
        (await db().query("select status from human_approvals where id=$1", [approved.approval.id]))
          .rows[0].status,
      ).toBe("pending");
      const pendingView = await guidedQuoteReview(db(), approved.approval.id);
      expect(pendingView).toMatchObject({
        approvalStatus: "pending",
        number: approved.q.number,
        total: 900,
        company: "Fictional Pilot Studio",
        pendingReady: true,
        assignmentRevoked: false,
      });
      const input = {
        approvalId: approved.approval.id,
        actor: managerId,
        decision: "approve" as const,
        notes: "Approved internally for the UAT rehearsal.",
        expectedVersion: approved.approval.row_version,
        expectedDigest: approved.digest,
      };
      const result = await decideGuidedQuote(input);
      expect(result).toMatchObject({
        approvalId: approved.approval.id,
        quoteId: approved.q.id,
        decision: "approved",
        reviewerId: managerId,
      });
      expect(await decideGuidedQuote(input)).toEqual(result);
      expect(
        (
          await db().query("select status,approved_by,issued_version_id from quotes where id=$1", [
            approved.q.id,
          ])
        ).rows[0],
      ).toEqual({ status: "approved", approved_by: managerId, issued_version_id: null });
      expect(
        (
          await db().query(
            "select status,reviewer_notes,row_version from human_approvals where id=$1",
            [approved.approval.id],
          )
        ).rows[0],
      ).toEqual({
        status: "approved",
        reviewer_notes: input.notes,
        row_version: approved.approval.row_version + 1,
      });
      expect(
        (
          await db().query(
            "select count(*)::int count from command_receipts where scope='quote.guided_decision' and actor_id=$1 and idempotency_key=$2",
            [managerId, approved.approval.id],
          )
        ).rows[0].count,
      ).toBe(1);
      expect(
        (
          await db().query(
            "select count(*)::int count from activity_logs where object_type='approval' and object_id=$1",
            [approved.approval.id],
          )
        ).rows[0].count,
      ).toBe(1);
      expect(
        (
          await db().query("select count(*)::int count from quote_versions where quote_id=$1", [
            approved.q.id,
          ])
        ).rows[0].count,
      ).toBe(0);
      await expect(decideGuidedQuote({ ...input, decision: "reject" })).rejects.toThrow();

      await expect(
        decideGuidedQuote({
          approvalId: rejected.approval.id,
          actor: salesId,
          decision: "approve",
          expectedVersion: rejected.approval.row_version,
          expectedDigest: rejected.digest,
        }),
      ).rejects.toThrow();
      await expect(
        decideGuidedQuote({
          approvalId: rejected.approval.id,
          actor: managerId,
          decision: "reject",
          notes: " ",
          expectedVersion: rejected.approval.row_version,
          expectedDigest: rejected.digest,
        }),
      ).rejects.toThrow();
      await expect(
        decideGuidedQuote({
          approvalId: rejected.approval.id,
          actor: managerId,
          decision: "approve",
          expectedVersion: rejected.approval.row_version,
          expectedDigest: "0".repeat(64),
        }),
      ).rejects.toThrow();
      await expect(
        decideGuidedQuote({
          approvalId: rejected.approval.id,
          actor: managerId,
          decision: "approve",
          expectedVersion: rejected.approval.row_version + 1,
          expectedDigest: rejected.digest,
        }),
      ).rejects.toThrow();
      await db().query(
        "update sales_quote_reviewer_assignments set revoked_at=now() where quote_id=$1",
        [rejected.q.id],
      );
      await expect(
        decideGuidedQuote({
          approvalId: rejected.approval.id,
          actor: managerId,
          decision: "approve",
          expectedVersion: rejected.approval.row_version,
          expectedDigest: rejected.digest,
        }),
      ).rejects.toThrow();
      await db().query(
        "update sales_quote_reviewer_assignments set revoked_at=null where quote_id=$1",
        [rejected.q.id],
      );
      const refusal = await decideGuidedQuote({
        approvalId: rejected.approval.id,
        actor: managerId,
        decision: "reject",
        notes: "Please add the confirmed registration link before approval.",
        expectedVersion: rejected.approval.row_version,
        expectedDigest: rejected.digest,
      });
      expect(refusal.decision).toBe("rejected");
      expect(
        (await db().query("select status,approved_by from quotes where id=$1", [rejected.q.id]))
          .rows[0],
      ).toEqual({ status: "rejected", approved_by: null });
      await db().query(
        "update sales_quote_reviewer_assignments set revoked_at=now() where quote_id=$1",
        [approved.q.id],
      );
      const receiptAfterRevoke = await guidedQuoteReview(db(), approved.approval.id);
      expect(receiptAfterRevoke).toMatchObject({
        approvalStatus: "approved",
        assignmentRevoked: true,
        notes: input.notes,
      });
      expect(receiptAfterRevoke?.decisionReceiptId).toBe(result.receiptId);
    } finally {
      vi.stubEnv("CLIENTOPS_QUOTATION_QUOTE_PILOT", "false");
      vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_DECISIONS", "false");
      vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", "");
      await cleanupPilot(approved);
      await cleanupPilot(rejected);
    }
  }, 30000);
  it("guided quotation rejection appears once to Sales and a revised quotation inherits its reviewer", async () => {
    useNativeOAuth();
    vi.stubEnv("CLIENTOPS_QUOTATION_QUOTE_PILOT", "true");
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_DECISIONS", "true");
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", managerId);
    vi.stubEnv("CLIENTOPS_DEAL_FOLLOW_UP", "true");
    const f = await pilotPendingQuote();
    const browserConfig = {
      CLIENTOPS_LEAD_DRAFTS: "true",
      CLIENTOPS_LEAD_DRAFT_OWNER: f.soloId,
      CLIENTOPS_LEAD_DRAFT_CLIENT: createHash("sha256").update("grok-uat").digest("hex"),
      CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
      NEON_AUTH_URL: "https://uat.neon.tech/clientops_uat/auth",
      CLIENTOPS_CALLBACK_ISSUER_PIN: "https://uat.neon.tech/clientops_uat/auth",
      CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
      CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
      CLIENTOPS_GUIDED_QUOTE_SIGNER: createHash("sha256")
        .update("uat-guided-quote-v1:" + managerId + ":" + managerId)
        .digest("hex"),
    };
    const previousConfig = Object.entries(browserConfig).map(([key, value]) => {
      const previous = process.env[key];
      vi.stubEnv(key, value);
      return [key, previous] as const;
    });
    const consent = vi
      .spyOn(await import("../lead-draft-access.server"), "leadConsent")
      .mockResolvedValue("a".repeat(64));
    try {
      const pending = await getBriefing(f.solo, { page: 1 });
      expect(pending.partial).toBe(false);
      const waiting = pending.items.filter(
        (item) => item.kind === "review" || item.kind === "quote",
      );
      expect(waiting).toHaveLength(1);
      expect(waiting[0]).toMatchObject({
        group: "waiting_on_others",
        owner: "Manager",
        reason: "Pending review",
      });
      expect(waiting[0].manager_url).toBe(
        "https://clientops-uat-20260930.vercel.app/api/guided-quote-approval?id=" + f.approval.id,
      );
      expect(JSON.stringify(pending)).not.toContain("Fictional UAT rehearsal package");
      const decision = await decideGuidedQuote({
        approvalId: f.approval.id,
        actor: managerId,
        decision: "reject",
        notes: "Please add the confirmed registration link before approval.",
        expectedVersion: f.approval.row_version,
        expectedDigest: f.digest,
      });
      const after = await getBriefing(f.solo, { page: 1 });
      const changed = after.items.filter((item) => item.kind === "quote" || item.kind === "review");
      expect(changed).toHaveLength(1);
      expect(changed[0]).toMatchObject({
        group: "my_actions",
        owner: "You",
        reason: "Changes requested",
        decision: "rejected",
        decision_receipt: decision.receiptId,
        reviewer_notes: "Please add the confirmed registration link before approval.",
      });
      expect(changed[0].manager_url).toBeUndefined();
      for (const [capability, resourceType, resourceId] of [
        ["approvals.view", "human_approval", f.approval.id],
        ["quotes.view", "sales_brief", f.brief.id],
      ] as const) {
        const restricted = {
          ...f.solo,
          overrides: [
            {
              profileId: f.soloId,
              capability,
              resourceType,
              resourceId,
              effect: "deny" as const,
              departmentId: null,
              teamId: null,
              revokedAt: null,
              expiresAt: null,
            },
          ],
        };
        const hidden = await getBriefing(restricted, { page: 1, view: "deals" });
        expect(JSON.stringify(hidden)).not.toContain(decision.receiptId);
      }
      const outsider = await getBriefing(context(otherId, "sales"), { page: 1 });
      expect(JSON.stringify(outsider)).not.toContain("Fictional Pilot Studio");
      expect(JSON.stringify(outsider)).not.toContain("confirmed registration link");
      const revised = await saveSalesQuote(f.solo, {
        briefId: f.brief.id,
        version: 1,
        templateId: (await db().query("select quote_template_id from quotes where id=$1", [f.q.id]))
          .rows[0].quote_template_id,
        prices: [
          {
            rateId: null,
            unitPrice: 550,
            discount: 10,
            reason: "Fictional UAT rehearsal package updated",
          },
        ],
        paymentTerms: "30 days",
        validUntil: "2099-10-01",
        overBudget: false,
        previousId: f.q.id,
        receiptId: randomUUID(),
      });
      expect(
        (
          await db().query(
            "select reviewer_id,revoked_at from sales_quote_reviewer_assignments where quote_id=$1",
            [revised.id],
          )
        ).rows[0],
      ).toEqual({ reviewer_id: managerId, revoked_at: null });
      const nextReview = await getSalesReview(f.solo, revised.id);
      expect(nextReview?.reviewer).toEqual({ id: managerId, name: managerId });
      const nextApproval = await requestQuoteApprovalCommand(f.solo, {
        id: revised.id,
        assignedTo: managerId,
        expectedDigest: nextReview!.digest,
      });
      const fresh = await getBriefing(f.solo, { page: 1 });
      const current = fresh.items.filter((item) => item.kind === "quote" || item.kind === "review");
      expect(current).toHaveLength(1);
      expect(current[0]).toMatchObject({
        group: "waiting_on_others",
        reason: "Pending review",
      });
      expect(current[0].manager_url).toContain(nextApproval.id);
      expect(current[0].decision_receipt).toBeUndefined();
      await db().query(
        "update sales_quote_reviewer_assignments set revoked_at=now() where quote_id=$1",
        [revised.id],
      );
      const revoked = await getBriefing(f.solo, { page: 1 });
      const blocked = revoked.items.find((item) => item.reason === "Reviewer needs attention");
      expect(blocked).toMatchObject({ group: "my_actions", owner: "You" });
      expect(blocked?.manager_url).toBeUndefined();
    } finally {
      vi.stubEnv("CLIENTOPS_QUOTATION_QUOTE_PILOT", "false");
      vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_DECISIONS", "false");
      vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", "");
      vi.stubEnv("CLIENTOPS_DEAL_FOLLOW_UP", "false");
      consent.mockRestore();
      for (const [key, previous] of previousConfig) vi.stubEnv(key, previous);
      await cleanupPilot(f);
    }
  }, 30000);
  it("guided quotation PDF is created only by the owner browser confirmation and stays unissued", async () => {
    useNativeOAuth();
    vi.stubEnv("CLIENTOPS_QUOTATION_QUOTE_PILOT", "true");
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_DECISIONS", "true");
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", managerId);
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_PDFS", "true");
    vi.stubEnv("CLIENTOPS_OFFICIAL_QUOTATIONS", "true");
    vi.stubEnv("CLIENTOPS_QUOTATION_DRAFTS", "true");
    vi.stubEnv("CLIENTOPS_DEAL_FOLLOW_UP", "true");
    const { createHash } = await import("node:crypto");
    const client = createHash("sha256").update("grok-uat").digest("hex");
    const f = await pilotPendingQuote();
    try {
      for (const [key, value] of Object.entries({
        CLIENTOPS_LEAD_DRAFTS: "true",
        CLIENTOPS_LEAD_DRAFT_OWNER: f.soloId,
        CLIENTOPS_LEAD_DRAFT_CLIENT: client,
        CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
        NEON_AUTH_URL: "https://uat.neon.tech/clientops_uat/auth",
        CLIENTOPS_CALLBACK_ISSUER_PIN: "https://uat.neon.tech/clientops_uat/auth",
        CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
        CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
      }))
        vi.stubEnv(key, value);
      await decideGuidedQuote({
        approvalId: f.approval.id,
        actor: managerId,
        decision: "approve",
        notes: "Approved for the UAT PDF rehearsal.",
        expectedVersion: f.approval.row_version,
        expectedDigest: f.digest,
      });
      const approved = await getBriefing(f.solo, { page: 1 });
      const approvedItem = approved.items.find((item) => item.decision === "approved");
      expect(approvedItem).toMatchObject({
        reason: "Approved internally",
        conversion_url:
          "https://clientops-uat-20260930.vercel.app/api/guided-quotation-conversion?id=" + f.q.id,
      });
      expect(approvedItem?.pdf_url).toBeUndefined();
      await expect(guidedQuotationPdf(otherId, f.q.id)).rejects.toThrow();
      const ready = await guidedQuotationPdf(f.soloId, f.q.id);
      expect(ready).toMatchObject({
        status: "ready",
        number: f.q.number,
        digest: f.digest,
        document: {
          number: f.q.number,
          company: "Fictional Pilot Studio",
          title: "Launch",
          unit: "fimmick",
          currency: "HKD",
          total: 900,
          validity: "Valid until 1 October 2099",
          payment: "30 days",
        },
      });
      expect(JSON.stringify(ready.document)).not.toMatch(
        /Fictional UAT rehearsal package|internally|notes/i,
      );
      expect(
        (
          await db().query(
            "select count(*)::int count from guided_quotation_pdfs where owner_id=$1",
            [f.soloId],
          )
        ).rows[0].count,
      ).toBe(0);
      const expires = Date.now() + 3600000;
      await expect(
        guidedQuotationPdf(f.soloId, f.q.id, { digest: "0".repeat(64), expires }),
      ).rejects.toThrow();
      await expect(
        guidedQuotationPdf(f.soloId, f.q.id, { digest: f.digest, expires: Date.now() - 1 }),
      ).rejects.toThrow();
      const saved = await guidedQuotationPdf(f.soloId, f.q.id, { digest: f.digest, expires });
      expect(saved).toMatchObject({
        status: "converted",
        number: f.q.number,
        officialStatus: "approved",
        issued: false,
      });
      expect(saved.receipt).toBeTruthy();
      expect(saved.pdf).toBeUndefined();
      const replay = await guidedQuotationPdf(f.soloId, f.q.id, { digest: f.digest, expires });
      expect(replay.receipt).toBe(saved.receipt);
      expect(replay.number).toBe(saved.number);
      const download = await guidedQuotationPdf(f.soloId, f.q.id, undefined, true);
      expect(download.pdf).toBeInstanceOf(Buffer);
      const { PDFDocument } = await import("pdf-lib");
      const parsedPdf = await PDFDocument.load(download.pdf!);
      expect(parsedPdf.getPageCount()).toBe(1);
      const secondDownload = await guidedQuotationPdf(f.soloId, f.q.id, undefined, true);
      expect(download.pdf).toEqual(secondDownload.pdf);
      const state = (
        await db().query("select status,approved_by,issued_version_id from quotes where id=$1", [
          f.q.id,
        ])
      ).rows[0];
      expect(state).toEqual({
        status: "approved",
        approved_by: managerId,
        issued_version_id: null,
      });
      expect(
        (
          await db().query("select count(*)::int count from quote_versions where quote_id=$1", [
            f.q.id,
          ])
        ).rows[0].count,
      ).toBe(0);
      expect(
        (await db().query("select count(*)::int count from leads where assigned_to=$1", [f.soloId]))
          .rows[0].count,
      ).toBe(1);
      expect(
        (
          await db().query(
            "select count(*)::int count from guided_quotation_pdfs where owner_id=$1",
            [f.soloId],
          )
        ).rows[0].count,
      ).toBe(1);
      expect(
        (
          await db().query(
            "select count(*)::int count from command_receipts where actor_id=$1 and scope='sales.guided_quotation.pdf'",
            [f.soloId],
          )
        ).rows[0].count,
      ).toBe(1);
      const pdfBrief = await getBriefing(f.solo, { page: 1 });
      const pdfItem = pdfBrief.items.find((item) => item.decision === "approved");
      expect(pdfItem).toMatchObject({
        reason: "Official quotation PDF ready",
        pdf_receipt: saved.receipt,
        conversion_receipt: saved.receipt,
        pdf_url: "https://clientops-uat-20260930.vercel.app/api/guided-quotation-pdf?id=" + f.q.id,
      });
      expect(pdfItem?.conversion_url).toBeUndefined();
      await db().query(
        "update guided_quotation_pdfs set snapshot=jsonb_set(snapshot,'{total}',to_jsonb(1)) where quote_id=$1",
        [f.q.id],
      );
      await expect(guidedQuotationPdf(f.soloId, f.q.id, undefined, true)).rejects.toThrow();
      await db().query(
        "update guided_quotation_pdfs set snapshot=jsonb_set(snapshot,'{total}',to_jsonb(900)) where quote_id=$1",
        [f.q.id],
      );
      expect((await guidedQuotationPdf(f.soloId, f.q.id, undefined, true)).pdf).toBeTruthy();
    } finally {
      vi.stubEnv("CLIENTOPS_QUOTATION_QUOTE_PILOT", "false");
      vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_DECISIONS", "false");
      vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", "");
      vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_PDFS", "false");
      vi.stubEnv("CLIENTOPS_OFFICIAL_QUOTATIONS", "false");
      vi.stubEnv("CLIENTOPS_QUOTATION_DRAFTS", "false");
      vi.stubEnv("CLIENTOPS_DEAL_FOLLOW_UP", "false");
      await cleanupPilot(f);
    }
  }, 45000);
  it.each(["owner", "ordinary", "deny"] as const)(
    "issues a guided quotation once for the exact grant (%s)",
    async (mode) => {
      useNativeOAuth();
      const { createHash } = await import("node:crypto");
      const gate = await import("../lead-draft-access.server");
      const consent = vi.spyOn(gate, "leadConsent").mockResolvedValue("a".repeat(64));
      const pdf = await import("@/server/commands/quotation-pdf.server");
      const env = {
        CLIENTOPS_QUOTATION_QUOTE_PILOT: "true",
        CLIENTOPS_GUIDED_QUOTE_DECISIONS: "true",
        CLIENTOPS_GUIDED_QUOTE_REVIEWER: managerId,
        CLIENTOPS_GUIDED_QUOTE_PDFS: "true",
        CLIENTOPS_GUIDED_QUOTE_ISSUANCE: "true",
        CLIENTOPS_OFFICIAL_QUOTATIONS: "true",
        CLIENTOPS_QUOTATION_DRAFTS: "true",
        CLIENTOPS_DEAL_FOLLOW_UP: "true",
        CLIENTOPS_LEAD_DRAFTS: "true",
        CLIENTOPS_LEAD_DRAFT_CLIENT: createHash("sha256").update("grok-uat").digest("hex"),
        CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
        NEON_AUTH_URL: "https://uat.neon.tech/clientops_uat/auth",
        CLIENTOPS_CALLBACK_ISSUER_PIN: "https://uat.neon.tech/clientops_uat/auth",
        CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
        CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
        CLIENTOPS_LEAD_DRAFT_OWNER: "",
      };
      const original = Object.keys(env).map((key) => [key, process.env[key]] as const);
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      try {
        const f = await pilotPendingQuote(mode === "ordinary");
        const owner = f.soloId,
          id = f.q.id;
        vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", owner);
        const decision = await decideGuidedQuote({
          approvalId: f.approval.id,
          actor: managerId,
          decision: "approve",
          notes: "Internal test approval",
          expectedVersion: f.approval.row_version,
          expectedDigest: f.digest,
        });
        const expires = Date.now() + 3600000;
        const saved = await guidedQuotationPdf(owner, id, { digest: f.digest, expires });
        const originalPdf = await guidedQuotationPdf(owner, id, undefined, true);
        const { guidedQuotationIssue } =
          await import("@/server/commands/guided-quotation-issue.server");
        await expect(guidedQuotationIssue(owner, id)).rejects.toThrow();
        const grant = await db().query(
          `insert into guided_quotation_issue_grants(owner_id,quote_id,decision_receipt,pdf_receipt,granted_by,reason)
         values($1,$2,$3,$4,$5,'Disposable grant test') returning id`,
          [owner, id, decision.receiptId, saved.receipt, actorId],
        );
        await expect(issueQuoteCommand(f.solo, { id })).rejects.toThrow();
        await expect(guidedQuotationIssue(otherId, id)).rejects.toThrow();
        await expect(guidedQuotationIssue(owner, randomUUID())).rejects.toThrow();
        const ready = await guidedQuotationIssue(owner, id);
        expect(ready.status).toBe("ready");
        if (ready.status !== "ready") throw Error("Unavailable review");
        const briefing = async (args: Record<string, unknown>) => {
          const result = await rpc(f.solo, "get_daily_sales_briefing", args);
          const matches = result.items.filter(
            (item: { label: string }) => item.label === ready.number,
          );
          expect(matches, JSON.stringify(result)).toHaveLength(1);
          return matches[0];
        };
        const entry = await briefing({ view: "deals" });
        expect(entry.issue_url).toBe(
          "https://clientops-uat-20260930.vercel.app/api/guided-quotation-issue?id=" + id,
        );
        expect((await briefing({})).issue_url).toBe(entry.issue_url);
        expect(entry.issue_receipt).toBeUndefined();
        expect(JSON.stringify(entry)).not.toContain("Fictional UAT rehearsal package");
        const selected = { quote_number: ready.number };
        const copy = { ...selected, include_copy: true };
        expect((await rpc(f.solo, "check_job_sheet_status", copy)).email).toBeUndefined();
        const confirm = { digest: ready.digest, expires };
        if (mode === "ordinary") {
          expect
            .soft(ready.document)
            .toMatchObject({ terms: "Pilot conditions", rights: "30 days; One review" });
          expect.soft(ready.document.exclusions).toContain("Hosting");
          const prior = await issueQuoteCommand(issuer, { id });
          const resolution = await guidedQuotationIssue(owner, id, confirm);
          expect(resolution).toMatchObject({
            status: "reconcile",
            version: prior.version.version_number,
          });
          expect((await briefing({ view: "deals" })).reason).toContain("review");
          expect((await getSalesReview(f.solo, id))?.status).toBe("reconcile");
          expect((await rpc(f.solo, "check_job_sheet_status", copy)).email).toBeUndefined();
          return;
        }
        if (mode === "deny") {
          const real = pdf.renderOfficialPdf;
          const render = vi
            .spyOn(pdf, "renderOfficialPdf")
            .mockImplementationOnce(async (d, stamp) => {
              await db().query(
                `insert into permission_overrides(profile_id,capability,effect,reason,granted_by)
             values ($1,'quotes.issue','deny','Deny during issuance',$2)`,
                [owner, actorId],
              );
              return real(d, stamp);
            });
          try {
            await expect(guidedQuotationIssue(owner, id, confirm)).rejects.toThrow();
            expect(render).toHaveBeenCalledTimes(1);
            expect(
              (await db().query("select issued_version_id from quotes where id=$1", [id])).rows[0]
                .issued_version_id,
            ).toBeNull();
          } finally {
            render.mockRestore();
          }
          return;
        }
        await db().query(
          "update guided_quotation_issue_grants set granted_at=now()-interval '8 days', expires_at=now()-interval '1 day' where id=$1",
          [grant.rows[0].id],
        );
        await expect(guidedQuotationIssue(owner, id, confirm)).rejects.toThrow();
        await db().query(
          "update guided_quotation_issue_grants set granted_at=now(),expires_at=now()+interval '7 days', revoked_at=now(), revoked_by=$2 where id=$1",
          [grant.rows[0].id, actorId],
        );
        await expect(guidedQuotationIssue(owner, id, confirm)).rejects.toThrow();
        await db().query(
          "update guided_quotation_issue_grants set revoked_at=null,revoked_by=null where id=$1",
          [grant.rows[0].id],
        );
        await expect(
          guidedQuotationIssue(owner, id, { ...confirm, expires: Date.now() - 1 }),
        ).rejects.toThrow();
        await expect(
          guidedQuotationIssue(owner, id, { ...confirm, digest: "0".repeat(64) }),
        ).rejects.toThrow();
        consent.mockResolvedValue("b".repeat(64));
        await expect(guidedQuotationIssue(owner, id, confirm)).rejects.toThrow();
        consent.mockResolvedValue("a".repeat(64));
        await db().query(
          `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
        values ($1,'quotes.issue','deny','quote',$2,'Block this test',$3)`,
          [owner, id, actorId],
        );
        await expect(guidedQuotationIssue(owner, id, confirm)).rejects.toThrow();
        expect((await briefing({ view: "deals" })).issue_url).toBeUndefined();
        await db().query("delete from permission_overrides where profile_id=$1", [owner]);
        await db().query("update sales_briefs set version=version+1 where id=$1", [f.brief.id]);
        await expect(guidedQuotationIssue(owner, id, confirm)).rejects.toThrow();
        await db().query("update sales_briefs set version=version-1 where id=$1", [f.brief.id]);
        const render = vi
          .spyOn(pdf, "renderOfficialPdf")
          .mockRejectedValueOnce(Error("Rendering failed"));
        await expect(guidedQuotationIssue(owner, id, confirm)).rejects.toThrow("Rendering failed");
        render.mockRestore();
        const evidence = async () =>
          (
            await db().query(
              `select q.status, b.issued_quote_id,
        (select count(*)::int from quote_versions where quote_id=q.id and reason='issued') versions,
        (select count(*)::int from guided_quotation_issues where quote_id=q.id) files,
        (select count(*)::int from command_receipts where scope='sales.guided_quotation.issue' and actor_id=$2) receipts,
        (select count(*)::int from activity_logs where object_id=q.id and action='quote.guided_issue') events,
        (select count(*)::int from job_sheets where quote_id=q.id) jobs
        from quotes q join sales_briefs b on b.id=q.sales_brief_id where q.id=$1`,
              [id, owner],
            )
          ).rows[0];
        expect(await evidence()).toEqual({
          status: "approved",
          issued_quote_id: null,
          versions: 0,
          files: 0,
          receipts: 0,
          events: 0,
          jobs: 0,
        });
        const [issued, repeat] = await Promise.all([
          guidedQuotationIssue(owner, id, confirm),
          guidedQuotationIssue(owner, id, confirm),
        ]);
        expect(issued.status).toBe("issued");
        if (issued.status !== "issued") throw Error("Missing receipt");
        expect(issued.receipt).toBeTruthy();
        expect(issued.receipt).not.toBe(saved.receipt);
        expect(repeat).toEqual(issued);
        expect(issued.version).toBe(1);
        const item = await briefing({ view: "deals", reference: entry.reference });
        expect(item).toMatchObject({
          reason: "Issued · Sending unconfirmed",
          issue_receipt: issued.receipt,
          issued_version: 1,
          issued_pdf_url: issued.url,
          decision_receipt: decision.receiptId,
          pdf_receipt: saved.receipt,
        });
        expect(item.issue_url).toBeUndefined();
        expect(item.pdf_url).toBeUndefined();
        expect((await briefing({})).issue_receipt).toBe(issued.receipt);
        const status = await rpc(f.solo, "check_job_sheet_status", selected);
        expect(status).toMatchObject({
          quote_status: "issued",
          status: item.reason,
          issue_receipt: issued.receipt,
        });
        expect(status.email).toBeUndefined();
        const handoff = await rpc(f.solo, "check_job_sheet_status", copy);
        expect(handoff.issued_pdf_url).toBe(issued.url);
        for (const text of [handoff.email, handoff.whatsapp]) {
          expect(text).toContain(ready.number);
          expect(text).toContain("HKD 900.00");
          expect(text).toContain("1 October 2099");
          expect(text).not.toMatch(/receipt|https|Internal test approval|rehearsal package/i);
        }
        expect(handoff.suggested_follow_up).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        const { quotationCopy } = await import("@/server/native-ops/issued-quotation.server");
        const friday = new Date("2026-12-17T17:00:00Z");
        expect(quotationCopy(issued, friday)).toMatchObject({ suggested_follow_up: "2026-12-22" });
        expect(quotationCopy({ ...issued, validUntil: "2026-12-21" }, friday)).toMatchObject({
          suggested_follow_up: "2026-12-21",
        });
        expect(quotationCopy({ ...issued, validUntil: "2026-12-17" }, friday)).toEqual({});
        const client = await rpc(f.solo, "get_client_360", selected);
        expect(JSON.stringify(client.quotes)).toContain(item.reason);
        expect((await getSalesHandoff(f.solo, id)).status).toBe("issued");
        expect.soft((await getSalesReview(f.solo, id))?.status).toBe("issued");
        await db().query("update command_receipts set result=result-'decision' where id=$1", [
          saved.receipt,
        ]);
        expect.soft((await getSalesHandoff(f.solo, id)).status).toBe("reconcile");
        expect.soft((await rpc(f.solo, "check_job_sheet_status", copy)).email).toBeUndefined();
        await db().query(
          "update command_receipts set result=jsonb_set(result,'{decision}',to_jsonb($2::text)) where id=$1",
          [saved.receipt, decision.receiptId],
        );
        expect(
          (await rpc(f.solo, "check_job_sheet_status", copy, "personal")).email,
        ).toBeUndefined();
        expect((await rpc(sales, "check_job_sheet_status", copy)).email).toBeUndefined();
        vi.stubEnv("CLIENTOPS_LEAD_DRAFT_CLIENT", "e".repeat(64));
        expect((await rpc(f.solo, "check_job_sheet_status", copy)).email).toBeUndefined();
        vi.stubEnv("CLIENTOPS_LEAD_DRAFT_CLIENT", env.CLIENTOPS_LEAD_DRAFT_CLIENT);
        await db().query("update sales_briefs set issued_quote_id=null where id=$1", [f.brief.id]);
        expect((await rpc(f.solo, "check_job_sheet_status", copy)).email).toBeUndefined();
        await db().query("update sales_briefs set issued_quote_id=$2 where id=$1", [
          f.brief.id,
          id,
        ]);
        expect(await evidence()).toEqual({
          status: "sent",
          issued_quote_id: id,
          versions: 1,
          files: 1,
          receipts: 1,
          events: 1,
          jobs: 0,
        });
        expect((await issueQuoteCommand(issuer, { id })).version.version_number).toBe(1);
        await db().query(
          "update guided_quotation_issue_grants set revoked_at=now(), revoked_by=$2 where id=$1",
          [grant.rows[0].id, actorId],
        );
        const download = await guidedQuotationIssue(owner, id, undefined, true);
        if (download.status !== "issued") throw Error("Missing issued file");
        expect(download.receipt).toEqual(issued.receipt);
        const { PDFDocument } = await import("pdf-lib");
        expect((await PDFDocument.load(download.pdf!)).getTitle()).toContain("UAT issued v1");
        expect(download.pdf).not.toEqual(originalPdf.pdf);
        expect((await guidedQuotationPdf(owner, id, undefined, true)).pdf).toEqual(originalPdf.pdf);
        await expect(
          db().query("update guided_quotation_issues set pdf=pdf where quote_id=$1", [id]),
        ).rejects.toThrow();
        await db().query("update leads set company_name='Renamed account' where id=$1", [f.lead]);
        const historical = await guidedQuotationIssue(owner, id, undefined, true);
        if (historical.status !== "issued") throw Error("Missing historical file");
        expect(historical.pdf).toEqual(download.pdf);
        expect(historical.document.company).toBe("Fictional Pilot Studio");
        expect(historical.current).toBe(false);
        await db().query("update leads set assigned_to=$2 where id=$1", [f.lead, otherId]);
        await expect(guidedQuotationIssue(owner, id, undefined, true)).rejects.toThrow();
      } finally {
        consent.mockRestore();
        for (const [key, value] of original) vi.stubEnv(key, value);
      }
    },
  );

  it("records one manual send, one follow-up and the client outcome sequence", async () => {
    useNativeOAuth();
    const { createHash } = await import("node:crypto");
    const gate = await import("../lead-draft-access.server");
    const consent = vi.spyOn(gate, "leadConsent").mockResolvedValue("a".repeat(64));
    const env = {
      CLIENTOPS_QUOTATION_QUOTE_PILOT: "true",
      CLIENTOPS_GUIDED_QUOTE_DECISIONS: "true",
      CLIENTOPS_GUIDED_QUOTE_REVIEWER: managerId,
      CLIENTOPS_GUIDED_QUOTE_PDFS: "true",
      CLIENTOPS_GUIDED_QUOTE_ISSUANCE: "true",
      CLIENTOPS_QUOTE_FOLLOWTHROUGH: "true",
      CLIENTOPS_OFFICIAL_QUOTATIONS: "true",
      CLIENTOPS_QUOTATION_DRAFTS: "true",
      CLIENTOPS_DEAL_FOLLOW_UP: "true",
      CLIENTOPS_LEAD_DRAFTS: "true",
      CLIENTOPS_LEAD_DRAFT_CLIENT: createHash("sha256").update("grok-uat").digest("hex"),
      CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
      CLIENTOPS_LEAD_DRAFT_OWNER: "",
      NEON_AUTH_URL: "https://uat.neon.tech/clientops_uat/auth",
      CLIENTOPS_CALLBACK_ISSUER_PIN: "https://uat.neon.tech/clientops_uat/auth",
      CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
      CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
    };
    const original = Object.keys(env).map((key) => [key, process.env[key]] as const);
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    try {
      const f = await pilotPendingQuote();
      const owner = f.soloId,
        id = f.q.id;
      vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", owner);
      const pendingBrief = await rpc(f.solo, "get_daily_sales_briefing", { view: "deals" });
      expect(pendingBrief.unavailable_sources).not.toContain("guidedRevisions");
      expect(pendingBrief.unavailable_sources).not.toContain("commercial");
      const decision = await decideGuidedQuote({
        approvalId: f.approval.id,
        actor: managerId,
        decision: "approve",
        notes: "Approved for follow-through",
        expectedVersion: f.approval.row_version,
        expectedDigest: f.digest,
      });
      const approvedBrief = await rpc(f.solo, "get_daily_sales_briefing", { view: "deals" });
      expect(approvedBrief.unavailable_sources).not.toContain("guidedRevisions");
      expect(approvedBrief.unavailable_sources).not.toContain("commercial");
      const expires = Date.now() + 3600000;
      const saved = await guidedQuotationPdf(owner, id, { digest: f.digest, expires });
      await db().query(
        `insert into guided_quotation_issue_grants(owner_id,quote_id,decision_receipt,pdf_receipt,granted_by,reason)
         values($1,$2,$3,$4,$5,'Disposable follow-through grant')`,
        [owner, id, decision.receiptId, saved.receipt, actorId],
      );
      const { guidedQuotationIssue } =
        await import("@/server/commands/guided-quotation-issue.server");
      const ready = await guidedQuotationIssue(owner, id);
      if (ready.status !== "ready") throw Error("Issue review unavailable");
      const issued = await guidedQuotationIssue(owner, id, { digest: ready.digest, expires });
      if (issued.status !== "issued") throw Error("Issue failed");
      const follow = await import("@/server/commands/guided-quotation-followthrough.server");
      const review = await follow.sendReview(owner, id);
      const proof = { digest: review.quote.reviewDigest, expires };
      expect(review).toMatchObject({ status: "ready", existing: null, canCorrect: false });
      const sentAt = new Date().toISOString(),
        followUpDate = "2099-09-29";
      await expect(
        follow.recordManualSend(otherId, id, {
          review: proof,
          channel: "email",
          reportedSentAt: sentAt,
          followUpDate,
          expectedSendId: "none",
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toThrow();
      await expect(
        follow.recordManualSend(owner, id, {
          review: proof,
          channel: "email",
          reportedSentAt: new Date(Date.parse(sentAt) - 86400000).toISOString(),
          followUpDate,
          expectedSendId: "none",
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toThrow();
      const input = {
        review: proof,
        channel: "email" as const,
        reportedSentAt: sentAt,
        followUpDate,
        expectedSendId: "none" as const,
        idempotencyKey: randomUUID(),
      };
      await expect(
        follow.recordManualSend(owner, id, {
          ...input,
          review: { ...proof, expires: Date.now() - 1 },
        }),
      ).rejects.toThrow();
      consent.mockResolvedValueOnce("b".repeat(64));
      await expect(follow.recordManualSend(owner, id, input)).rejects.toThrow();
      const [recorded, repeat] = await Promise.all([
        follow.recordManualSend(owner, id, input),
        follow.recordManualSend(owner, id, input),
      ]);
      expect(recorded).toEqual(repeat);
      expect(await follow.recordManualSend(owner, id, input)).toEqual(recorded);
      await expect(
        follow.recordManualSend(owner, id, { ...input, channel: "whatsapp" }),
      ).rejects.toThrow();
      await expect(
        follow.recordManualSend(owner, id, { ...input, idempotencyKey: randomUUID() }),
      ).rejects.toThrow();
      expect(recorded).toMatchObject({ status: "recorded", channel: "email", followUpDate });
      expect(
        (
          await db().query(
            `select count(*)::int sends,
          (select count(*)::int from guided_quotation_followups where owner_id=$1 and state='active') active_tasks,
          (select count(*)::int from command_receipts where scope=$2 and actor_id=$1) receipts,
          (select count(*)::int from job_sheets where quote_id=$3) jobs
          from guided_quotation_sends where owner_id=$1`,
            [owner, follow.SEND_SCOPE, id],
          )
        ).rows[0],
      ).toEqual({ sends: 1, active_tasks: 1, receipts: 1, jobs: 0 });
      const sentBrief = await rpc(f.solo, "get_daily_sales_briefing", { view: "deals" });
      const sentItem = sentBrief.items.find((item: { label: string }) => item.label === f.q.number);
      expect(sentItem).toMatchObject({
        reason: "Sent recorded by Sales · awaiting client response",
        send_receipt: recorded.receiptId,
        follow_up_task: recorded.followUpTaskId,
        follow_up_due: followUpDate,
      });
      expect(sentItem.outcome_url).toContain("/api/guided-quotation-outcome?id=" + id);
      const fullSentBrief = await rpc(f.solo, "get_daily_sales_briefing", {});
      expect(
        fullSentBrief.items.filter((item: { label: string }) => item.label === f.q.number),
      ).toHaveLength(1);
      const copied = await rpc(f.solo, "check_job_sheet_status", {
        quote_number: f.q.number,
        include_copy: true,
      });
      expect(copied).toMatchObject({
        status: "Sent recorded by Sales · awaiting client response",
        send_receipt: recorded.receiptId,
        follow_up_due: followUpDate,
      });
      expect(copied.follow_up_email).toContain(f.q.number);
      expect(copied.follow_up_whatsapp).toContain(f.q.number);
      const correction = await follow.recordManualSend(owner, id, {
        ...input,
        channel: "whatsapp",
        externalReference: "UAT thread",
        correction: true,
        expectedSendId: recorded.sendId,
        idempotencyKey: randomUUID(),
      });
      expect(correction.sendId).not.toBe(recorded.sendId);
      expect(
        (
          await db().query(
            `select
          (select count(*)::int from guided_quotation_sends where owner_id=$1 and superseded_at is null) active_sends,
          (select count(*)::int from guided_quotation_sends where owner_id=$1 and superseded_at is not null) superseded_sends,
          (select count(*)::int from tasks where assigned_to=$1 and status='done' and title like 'Follow up quotation %') done_tasks`,
            [owner],
          )
        ).rows[0],
      ).toEqual({ active_sends: 1, superseded_sends: 1, done_tasks: 1 });
      expect((await follow.outcomeReview(owner, id)).status).toBe("ready");
      await db().query("update tasks set assigned_to=$2 where id=$1", [
        correction.followUpTaskId,
        otherId,
      ]);
      await expect(
        follow.recordQuotationOutcome(owner, id, {
          review: proof,
          kind: "no_response",
          nextFollowUpDate: "2099-09-30",
          expectedSendId: correction.sendId,
          expectedOutcomeId: "none",
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toThrow();
      await db().query("update tasks set assigned_to=$2 where id=$1", [
        correction.followUpTaskId,
        owner,
      ]);
      const responseInput = {
        review: proof,
        kind: "no_response" as const,
        nextFollowUpDate: "2099-09-30",
        expectedSendId: correction.sendId,
        expectedOutcomeId: "none" as const,
        idempotencyKey: randomUUID(),
      };
      consent.mockResolvedValueOnce("b".repeat(64));
      await expect(follow.recordQuotationOutcome(owner, id, responseInput)).rejects.toThrow();
      const noResponse = await follow.recordQuotationOutcome(owner, id, responseInput);
      expect(await follow.recordQuotationOutcome(owner, id, responseInput)).toEqual(noResponse);
      await expect(
        follow.recordQuotationOutcome(owner, id, {
          ...responseInput,
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toThrow();
      expect(noResponse).toMatchObject({
        kind: "no_response",
        nextFollowUpDate: "2099-09-30",
        followUpTaskId: correction.followUpTaskId,
      });
      const interested = await follow.recordQuotationOutcome(owner, id, {
        review: proof,
        kind: "interested",
        nextFollowUpDate: "2099-10-01",
        expectedSendId: correction.sendId,
        expectedOutcomeId: noResponse.outcomeId,
        idempotencyKey: randomUUID(),
      });
      expect(interested.followUpTaskId).toBe(noResponse.followUpTaskId);
      const changed = await follow.recordQuotationOutcome(owner, id, {
        review: proof,
        kind: "changes_requested",
        summary: "Client requested a shorter schedule.",
        previousOutcomeId: interested.outcomeId,
        correction: true,
        expectedSendId: correction.sendId,
        expectedOutcomeId: interested.outcomeId,
        idempotencyKey: randomUUID(),
      });
      expect(changed).toMatchObject({ kind: "changes_requested", followUpTaskId: null });
      const changedBrief = await rpc(f.solo, "get_daily_sales_briefing", { view: "deals" });
      expect(
        changedBrief.items.find((item: { label: string }) => item.label === f.q.number),
      ).toMatchObject({ reason: "Client requested changes", client_outcome: "changes_requested" });
      const correctedAgain = await follow.recordQuotationOutcome(owner, id, {
        review: proof,
        kind: "declined",
        summary: "Client later confirmed they will not proceed.",
        previousOutcomeId: changed.outcomeId,
        correction: true,
        expectedSendId: correction.sendId,
        expectedOutcomeId: changed.outcomeId,
        idempotencyKey: randomUUID(),
      });
      expect(correctedAgain).toMatchObject({ kind: "declined", followUpTaskId: null });
      const declinedBrief = await rpc(f.solo, "get_daily_sales_briefing", { view: "deals" });
      expect(
        declinedBrief.items.filter((item: { label: string }) => item.label === f.q.number),
      ).toHaveLength(0);
      expect(
        (
          await db().query(
            `select
          (select count(*)::int from guided_quotation_outcomes where owner_id=$1 and superseded_at is null) active_outcomes,
          (select count(*)::int from guided_quotation_followups where owner_id=$1 and state='active') active_followups,
          (select status from tasks where id=$2) task_status,
          (select count(*)::int from job_sheets where quote_id=$3) jobs`,
            [owner, correction.followUpTaskId, id],
          )
        ).rows[0],
      ).toEqual({ active_outcomes: 2, active_followups: 0, task_status: "done", jobs: 0 });
      await expect(
        follow.recordManualSend(owner, id, {
          ...input,
          correction: true,
          expectedSendId: correction.sendId,
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toThrow();
      await db().query(
        `insert into permission_overrides(profile_id,capability,effect,reason,granted_by)
        values($1,'quotes.update','deny','Block follow-through',$2)`,
        [owner, actorId],
      );
      await expect(follow.outcomeReview(owner, id)).rejects.toThrow();
      await db().query("delete from permission_overrides where profile_id=$1", [owner]);
      consent.mockRejectedValueOnce(new Error("consent revoked"));
      await expect(follow.outcomeReview(owner, id)).rejects.toThrow();
    } finally {
      consent.mockRestore();
      for (const [key, value] of original) vi.stubEnv(key, value);
    }
  }, 30000);

  it("saves an atomic guided replacement, reuses its draft and blocks approval after original acceptance", async () => {
    useNativeOAuth();
    const { createHash } = await import("node:crypto");
    const gate = await import("../lead-draft-access.server");
    const consent = vi.spyOn(gate, "leadConsent").mockResolvedValue("a".repeat(64));
    const env = {
      CLIENTOPS_QUOTATION_QUOTE_PILOT: "true",
      CLIENTOPS_GUIDED_QUOTE_DECISIONS: "true",
      CLIENTOPS_GUIDED_QUOTE_REVIEWER: managerId,
      CLIENTOPS_GUIDED_QUOTE_PDFS: "true",
      CLIENTOPS_GUIDED_QUOTE_ISSUANCE: "true",
      CLIENTOPS_GUIDED_QUOTE_REVISIONS: "true",
      CLIENTOPS_QUOTE_FOLLOWTHROUGH: "true",
      CLIENTOPS_OFFICIAL_QUOTATIONS: "true",
      CLIENTOPS_QUOTATION_DRAFTS: "true",
      CLIENTOPS_DEAL_FOLLOW_UP: "true",
      CLIENTOPS_LEAD_DRAFTS: "true",
      CLIENTOPS_LEAD_DRAFT_CLIENT: createHash("sha256").update("grok-uat").digest("hex"),
      CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
      CLIENTOPS_LEAD_DRAFT_OWNER: "",
      NEON_AUTH_URL: "https://uat.neon.tech/clientops_uat/auth",
      CLIENTOPS_CALLBACK_ISSUER_PIN: "https://uat.neon.tech/clientops_uat/auth",
      CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
      CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
    };
    const original = Object.keys(env).map((key) => [key, process.env[key]] as const);
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    try {
      const f = await pilotPendingQuote();
      const owner = f.soloId,
        id = f.q.id;
      vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", owner);
      const decision = await decideGuidedQuote({
        approvalId: f.approval.id,
        actor: managerId,
        decision: "approve",
        notes: "Approved for revision testing",
        expectedVersion: f.approval.row_version,
        expectedDigest: f.digest,
      });
      const expires = Date.now() + 3600000;
      const pdf = await guidedQuotationPdf(owner, id, { digest: f.digest, expires });
      await db().query(
        `insert into guided_quotation_issue_grants(owner_id,quote_id,decision_receipt,pdf_receipt,granted_by,reason)
         values($1,$2,$3,$4,$5,'Disposable revision grant')`,
        [owner, id, decision.receiptId, pdf.receipt, actorId],
      );
      const { guidedQuotationIssue } =
        await import("@/server/commands/guided-quotation-issue.server");
      const ready = await guidedQuotationIssue(owner, id);
      if (ready.status !== "ready") throw Error("Issue review unavailable");
      const issued = await guidedQuotationIssue(owner, id, { digest: ready.digest, expires });
      if (issued.status !== "issued") throw Error("Issue failed");
      const follow = await import("@/server/commands/guided-quotation-followthrough.server");
      const sent = await follow.recordManualSend(owner, id, {
        channel: "email",
        reportedSentAt: new Date().toISOString(),
        followUpDate: "2099-09-29",
        expectedSendId: "none",
        review: { digest: issued.reviewDigest, expires },
        idempotencyKey: randomUUID(),
      });
      const changed = await follow.recordQuotationOutcome(owner, id, {
        kind: "changes_requested",
        summary: "Client requested a shorter workshop and an added follow-up clinic.",
        expectedSendId: sent.sendId,
        expectedOutcomeId: "none",
        review: { digest: issued.reviewDigest, expires },
        idempotencyKey: randomUUID(),
      });
      const rev = await import("@/server/commands/guided-quotation-revision.server");
      const initial = await rev.revisionState(owner, id);
      if (initial.status !== "editable_new" || !initial.seed)
        throw Error("Revision review missing");
      expect(initial.original).toMatchObject({ quoteId: id, total: 900 });
      expect(initial.reviewer?.id).toBe(managerId);
      const newBrief = await rpc(f.solo, "get_daily_sales_briefing", { view: "deals" });
      expect(
        newBrief.items.find((item: { label: string }) => item.label === f.q.number),
      ).toMatchObject({
        reason: "Client requested changes",
        revision_url: initial.revisionUrl,
        client_outcome_receipt: changed.receiptId,
      });
      const closed = { ...initial.seed.scope };
      closed.deliverables = [
        ...closed.deliverables,
        {
          service: "Follow-up clinic",
          description: "One online review",
          quantity: 1,
          rights: "30 days",
          kind: "priced" as const,
        },
      ];
      const draft = {
        ...initial.seed,
        scope: closed,
        prices: [
          ...initial.seed.prices,
          { rateId: null, expectedRate: null, unitPrice: 500, discount: 0, reason: "Added clinic" },
        ],
        deliverableKeys: [...initial.seed.deliverableKeys, "new-clinic"],
      };
      const review = { expectedState: initial.binding, idempotencyKey: randomUUID() };
      for (const [overrides, message] of [
        [{ scope: { ...closed, budget: 2500 } }, /original confirmed budget/],
        [
          {
            prices: [...draft.prices.slice(0, -1), { ...draft.prices.at(-1)!, reason: "" }],
          },
          /Explain each custom rate/,
        ],
        [
          {
            prices: [
              ...draft.prices.slice(0, -1),
              { ...draft.prices.at(-1)!, unitPrice: 2000, reason: "Large added scope" },
            ],
          },
          /Acknowledge the budget overrun/,
        ],
      ] as [Partial<typeof draft>, RegExp][])
        await expect(
          rev.saveGuidedRevision(
            owner,
            id,
            { ...draft, ...overrides },
            { ...review, idempotencyKey: randomUUID() },
          ),
        ).rejects.toThrow(message);
      expect(
        (
          await db().query("select count(*)::int n from quotes where sales_brief_id=$1", [
            f.brief.id,
          ])
        ).rows[0].n,
      ).toBe(1);
      const saved = await rev.saveGuidedRevision(owner, id, draft, review);
      expect(saved).toMatchObject({
        status: "saved",
        sourceQuoteId: id,
        mode: "created",
        scopeChanged: true,
        total: 1400,
      });
      expect(saved.delta).toMatchObject({
        baseline_total: 900,
        proposed_total: 1400,
        change: 500,
        percent_change: 55.56,
        over_budget: false,
      });
      expect(await rev.saveGuidedRevision(owner, id, draft, review)).toEqual(saved);
      const replacementId = saved.quoteId;
      expect(
        (
          await db().query(
            `select q.parent_quote_id,q.status,r.replaces_id,r.brief_version,b.version current_version,
             (select reviewer_id from sales_quote_reviewer_assignments a where a.quote_id=q.id and a.revoked_at is null) reviewer
             from quotes q join sales_quote_reviews r on r.quote_id=q.id join sales_briefs b on b.id=q.sales_brief_id where q.id=$1`,
            [replacementId],
          )
        ).rows[0],
      ).toMatchObject({
        parent_quote_id: id,
        status: "revised",
        replaces_id: id,
        brief_version: 2,
        current_version: 2,
        reviewer: managerId,
      });
      const editState = await rev.revisionState(owner, id);
      if (editState.status !== "editable_draft" || !editState.seed)
        throw Error("Editable replacement missing");
      expect(editState.replacement).toMatchObject({
        quoteId: replacementId,
        saveReceipt: editState.savedReceipt?.id ?? null,
      });
      const edited = {
        ...draft,
        scope: { ...draft.scope, timeline: "Three weeks" },
        prices: [
          ...draft.prices.slice(0, -1),
          { ...draft.prices.at(-1)!, unitPrice: 600, reason: "Expanded clinic" },
        ],
      };
      const editedResult = await rev.saveGuidedRevision(owner, id, edited, {
        expectedState: editState.binding,
        idempotencyKey: randomUUID(),
      });
      expect(editedResult).toMatchObject({ mode: "updated", quoteId: replacementId, total: 1500 });
      expect(editedResult.delta).toMatchObject({
        baseline_total: 900,
        proposed_total: 1500,
        change: 600,
      });
      expect(
        (
          await db().query(
            `select (select count(*)::int from quotes where sales_brief_id=$1) quotes,
             (select count(*)::int from sales_brief_versions where brief_id=$1) versions,
             (select count(*)::int from job_sheets where quote_id=$2) jobs`,
            [f.brief.id, id],
          )
        ).rows[0],
      ).toEqual({ quotes: 2, versions: 3, jobs: 0 });
      // The price-only edit updates the same replacement row. The earlier timeline edit created the third brief version.
      const readyState = await rev.revisionState(owner, id);
      if (readyState.status !== "editable_draft" || !readyState.seed)
        throw Error("Saved replacement missing");
      const draftBrief = await rpc(f.solo, "get_daily_sales_briefing", { view: "deals" });
      expect(
        draftBrief.items.find((item: { label: string }) => item.label === saved.number),
      ).toMatchObject({
        reason: "Replacement draft saved by Sales",
        replacement_reference: saved.number,
        replacement_status: "draft",
        revision_receipt: readyState.savedReceipt?.id,
        revision_url: readyState.revisionUrl,
        revision_delta: {
          currency: "HKD",
          baseline_total: 900,
          proposed_total: 1500,
          change: 600,
        },
      });
      const draftHandoff = await rpc(f.solo, "check_job_sheet_status", {
        quote_number: f.q.number,
      });
      expect(draftHandoff).toMatchObject({
        status: "Replacement draft saved by Sales",
        replacement_reference: saved.number,
        revision_receipt: readyState.savedReceipt?.id,
        revision_delta: { baseline_total: 900, proposed_total: 1500, change: 600 },
      });
      const draftClient = await rpc(f.solo, "get_client_360", { quote_number: f.q.number });
      expect(JSON.stringify(draftClient.quotes)).toContain("saved as replacement draft");
      const requestReview = { expectedState: readyState.binding, idempotencyKey: randomUUID() };
      const requested = await rev.requestGuidedRevisionApproval(owner, id, requestReview);
      expect(requested).toMatchObject({
        status: "requested",
        quoteId: replacementId,
        approvalStatus: "pending",
        reviewerId: managerId,
        total: 1500,
      });
      expect(await rev.requestGuidedRevisionApproval(owner, id, requestReview)).toEqual(requested);
      const pending = await rev.revisionState(owner, id);
      expect(pending.status).toBe("pending_review");
      expect(pending.canSave).toBe(false);
      const pendingBrief = await rpc(f.solo, "get_daily_sales_briefing", { view: "deals" });
      expect(
        pendingBrief.items.find((item: { label: string }) => item.label === saved.number),
      ).toMatchObject({
        reason: "Pending review",
        replacement_status: "pending_review",
        approval_request_receipt: pending.requestReceipt?.id,
        revision_delta: { baseline_total: 900, proposed_total: 1500, change: 600 },
      });
      await expect(
        rev.saveGuidedRevision(owner, id, edited, {
          expectedState: initial.binding,
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toThrow();
      await acceptQuoteCommand(accounting, {
        id,
        acceptanceEvidence: { reference: "UAT signed original" },
      });
      const blocked = await rev.revisionState(owner, id);
      expect(blocked).toMatchObject({
        status: "change_order_required",
        canSave: false,
        canRequestApproval: false,
      });
      const blockedBrief = await rpc(f.solo, "get_daily_sales_briefing", { view: "deals" });
      expect(
        blockedBrief.items.find(
          (item: { reason: string }) => item.reason === "Change-order review required",
        ),
      ).toMatchObject({
        replacement_reference: saved.number,
        client_outcome_receipt: changed.receiptId,
      });
      const { guidedRevisions } = await import("@/server/native-ops/briefing-deals.server");
      const { attachGuidedRevisionEvidence } =
        await import("@/server/native-ops/guided-approval-signals.server");
      const { catalogActionCandidates } =
        await import("@/server/native-ops/sales-action-catalog.server");
      const { briefingDay } = await import("@/lib/sales-briefing");
      const restricted = await transaction(async (tx) => {
        await tx.query("set transaction isolation level repeatable read, read only");
        const now = new Date().toISOString(),
          day = { now, ...briefingDay(now, "Asia/Singapore") };
        const rows = await attachGuidedRevisionEvidence(
          tx,
          owner,
          await guidedRevisions(f.solo, day, tx),
        );
        return catalogActionCandidates(f.solo, day, rows, refFor).find(
          (item) => item.family === blocked.briefId,
        );
      });
      expect(restricted).toMatchObject({ owner: "Authorized reviewer", urgency: "waiting" });
      expect(restricted).not.toHaveProperty("link");
      const blockedHandoff = await rpc(f.solo, "check_job_sheet_status", {
        quote_number: f.q.number,
      });
      expect(blockedHandoff.status).toBe("Change-order review required");
      await expect(
        rev.saveGuidedRevision(owner, id, edited, {
          expectedState: pending.binding,
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toThrow();
      await expect(
        rev.requestGuidedRevisionApproval(owner, id, {
          expectedState: pending.binding,
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toThrow();
    } finally {
      consent.mockRestore();
      for (const [key, value] of original) vi.stubEnv(key, value);
    }
  }, 90000);

  it("persists currency on a guided edit and freezes the reviewed customer", async () => {
    const p = await proposal();
    const q = await saveSalesQuote(sales, p);
    const digest = (await displayed(q.id)).expectedDigest;
    await saveBrief(sales, {
      briefId: p.briefId,
      version: 1,
      scope: { ...scope, currency: "USD" },
      receiptId: randomUUID(),
    });
    await saveSalesQuote(sales, {
      ...p,
      previousId: q.id,
      previousDigest: digest,
      receiptId: randomUUID(),
      version: 2,
    });
    const issued = await issue(q.id);
    expect(issued.quote.currency).toBe("USD");
    await db().query("update leads set company_name='New legal name' where id=$1", [
      issued.quote.lead_id,
    ]);
    expect(readQuotePdfSnapshot(issued.version.snapshot)?.quote).toMatchObject({
      customer_name: "Similar Studio",
    });
    await expect(assertCopySource(sales, q.id)).rejects.toThrow();
  });
  it("rechecks quote permissions on receipt replay", async () => {
    const input = await proposal();
    const q = await saveSalesQuote(sales, input);
    await db().query("update quotes set created_by=$2 where id=$1", [q.id, otherId]);
    await expect(saveSalesQuote(sales, input)).rejects.toThrow();
  });
  it("assigns inbound leads to the caller, deduplicates retries and rejects mismatched contacts", async () => {
    const input = {
      company_name: "Another Company",
      contact_name: "Example",
      contact_email: "example@test.invalid",
      source: "email" as const,
    };
    const key = randomUUID();
    const a = await createInbound(sales, input, key);
    expect(a.assigned_to).toBe(salesId);
    expect((await createInbound(sales, input, key)).id).toBe(a.id);
    await expect(createInbound(sales, input, randomUUID())).rejects.toThrow();
    const id = randomUUID();
    await db().query(
      "insert into campaign_members(id,campaign_id,attendee_status,follow_up_owner)values($1,$2,'unknown',$3)",
      [id, campaignId, salesId],
    );
    await db().query(
      "insert into campaign_private_people values($1,$2,'different@test.invalid','Different')",
      [id, campaignId],
    );
    await db().query(
      "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation)values($1,$2,$3,'registered','attended',true)",
      [sessionId, campaignId, id],
    );
    await expect(
      qualifyConsultation(sales, {
        sessionId,
        memberId: id,
        company: input.company_name,
        enquiry: "New",
        existingLeadId: a.id,
      }),
    ).rejects.toThrow();
  });
  it("plans separate verified audiences without exposing a roster, exporting or sending", async () => {
    vi.stubEnv("VERCEL_PROJECT_ID", "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
    vi.stubEnv("CLIENTOPS_NATIVE_OPS", "true");
    vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "true");
    const { workChoices, planCampaign } = await import("@/server/native-ops/workforce.server");
    const input = { campaignId, sessionId };
    const outsider = context(otherId, "sales");
    const choices = await workChoices(sales, "campaign");
    expect(choices.some((x) => x.id === campaignId)).toBe(true);
    const restricted = {
      ...sales,
      overrides: [
        {
          profileId: salesId,
          capability: "agents.run" as const,
          effect: "deny" as const,
          resourceType: "campaign",
          resourceId: campaignId,
        },
      ],
    };
    expect.soft(await workChoices(restricted, "campaign")).toEqual([]);
    await expect(planCampaign(restricted, input)).rejects.toThrow();
    expect((await workChoices(outsider, "campaign")).some((x) => x.id === campaignId)).toBe(false);
    await expect(planCampaign(outsider, input)).rejects.toThrow();
    await expect(planCampaign(sales, { ...input, sessionId: randomUUID() })).rejects.toThrow();
    await expect(planCampaign(sales, { campaignId })).rejects.toThrow();
    const open = await planCampaign(sales, input);
    expect(open.steps.some((s) => s.purpose === "recording")).toBe(false);
    const email = memberId + "@example.invalid";
    await db().query(
      "insert into campaign_channel_permissions(endpoint,channel,purpose,permitted,source) values($1,'email','thanks',true,'Test')",
      [email],
    );
    await db().query("update campaign_sessions set finalized_at=now() where id=$1", [sessionId]);
    try {
      const noMember = {
        ...sales,
        overrides: [
          {
            profileId: salesId,
            capability: "campaigns.view" as const,
            effect: "deny" as const,
            resourceType: "campaign_member",
            resourceId: memberId,
          },
        ],
      };
      await expect.soft(planCampaign(noMember, input)).rejects.toThrow();
      const plan = await planCampaign(sales, input);
      expect(plan.steps.map((s) => s.purpose)).toEqual(["thanks", "recording"]);
      expect(plan.steps[0].email).toBe(1);
      expect(plan.steps[0].whatsapp).toBe(0);
      expect(plan.steps[1].email).toBe(0);
      expect(plan.steps[0].subject).toContain("Launch");
      useNativeOAuth();
      const fromChat = await rpc(sales, "plan_campaign", {
        campaign_id: campaignId,
        session_id: sessionId,
      });
      expect(fromChat.steps.map((step: { purpose: string }) => step.purpose)).toEqual([
        "thanks",
        "recording",
      ]);
      expect(fromChat.steps[0].eligible.email).toBe(1);
      expect(fromChat.steps[1].eligible.email).toBe(0);
      expect(fromChat.steps[0].email_body).toBe(plan.steps[0].body);
      expect(fromChat.steps[0].whatsapp_body).toBe(plan.steps[0].message);
      expect(JSON.stringify(plan)).not.toContain(email);
      expect(JSON.stringify(plan)).not.toContain(memberId);
      await db().query(
        "update campaign_channel_permissions set permitted=false where endpoint=$1",
        [email],
      );
      expect((await planCampaign(sales, input)).steps[0].email).toBe(0);
      expect(
        (await rpc(sales, "plan_campaign", { campaign_id: campaignId, session_id: sessionId }))
          .steps[0].eligible.email,
      ).toBe(0);
      await db().query(
        "update campaign_pilot_access set expires_at=now()-interval '1 day' where profile_id=$1",
        [salesId],
      );
      await expect(planCampaign(sales, input)).rejects.toThrow();
      expect(
        (
          await db().query("select * from campaign_outreach_drafts where campaign_id=$1", [
            campaignId,
          ])
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await db().query("select * from campaign_reviewed_recipients where campaign_id=$1", [
            campaignId,
          ])
        ).rowCount,
      ).toBe(0);
    } finally {
      await db().query(
        "update campaign_pilot_access set expires_at=now()+interval '1 day' where profile_id=$1",
        [salesId],
      );
      await db().query("delete from campaign_channel_permissions where endpoint=$1", [email]);
      await db().query("update campaign_sessions set finalized_at=null where id=$1", [sessionId]);
    }
  });
  it("checks the exact issued and accepted versions, current owner, PO and billing before accounting", async () => {
    vi.stubEnv("VERCEL_PROJECT_ID", "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
    vi.stubEnv("CLIENTOPS_NATIVE_OPS", "true");
    vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "true");
    const { workChoices, checkHandoff } = await import("@/server/native-ops/workforce.server");
    const input = await proposal();
    const original = await saveSalesQuote(sales, input);
    const id = original.id;
    const get = () => checkHandoff(sales, id);
    expect((await workChoices(sales, "handoff")).some((row) => row.id === id)).toBe(true);
    const restricted = {
      ...sales,
      overrides: [
        {
          profileId: salesId,
          capability: "agents.run" as const,
          effect: "deny" as const,
          resourceType: "quote",
          resourceId: id,
        },
      ],
    };
    expect.soft((await workChoices(restricted, "handoff")).some((x) => x.id === id)).toBe(false);
    await expect(checkHandoff(restricted, id)).rejects.toThrow();
    expect((await get()).title).toBe("Manager approval needed");
    await expect(checkHandoff(context(otherId, "sales"), id)).rejects.toThrow();
    await issue(id);
    expect((await get()).title).toBe("Client acceptance needed");
    const acceptance = await acceptQuoteCommand(accounting, {
      id,
      acceptanceEvidence: { reference: "Private decision reference" },
    });
    const sheet = acceptance.jobSheet.id;
    const pending = await get();
    expect(pending.href).toBe("/job-sheets/" + sheet);
    expect(pending.checks.find((c) => c.label === "Acceptance evidence")?.ok).toBe(true);
    expect(pending.checks.find((c) => c.label === "PO or exception")?.ok).toBe(false);
    expect(JSON.stringify(pending)).not.toContain("Private decision reference");
    await db().query(
      "update job_sheets set accounting_owner=$1,po_number='PO-A',special_billing_instructions='Invoice on completion' where id=$2",
      [accountingId, sheet],
    );
    await db().query(
      "update job_sheet_portions set target_invoice_date=current_date+7 where job_sheet_id=$1",
      [sheet],
    );
    expect((await get()).title).toBe("Ready for Accounting review");
    const portion = (
      await db().query("select id from job_sheet_portions where job_sheet_id=$1 limit 1", [sheet])
    ).rows[0].id;
    await expect
      .soft(
        checkHandoff(
          {
            ...sales,
            overrides: [
              {
                profileId: salesId,
                capability: "job_sheets.view",
                effect: "deny",
                resourceType: "job_sheet_portion",
                resourceId: portion,
              },
            ],
          },
          id,
        ),
      )
      .rejects.toThrow();
    const { matchesCommercialSnapshot, sheetStage } =
      await import("@/server/native-ops/handoff.server");
    const originalQuote = (await db().query("select * from quotes where id=$1", [id])).rows[0];
    const issued = (
      await db().query("select snapshot from quote_versions where id=$1", [
        originalQuote.issued_version_id,
      ])
    ).rows[0].snapshot;
    expect(matchesCommercialSnapshot(originalQuote, issued)).toBe(true);
    for (const delta of [
      { currency: "USD" },
      { total_value: 11 },
      { lead_id: randomUUID() },
      { line_items: [] },
    ]) {
      expect(matchesCommercialSnapshot(originalQuote, { ...issued, ...delta })).toBe(false);
    }
    expect(sheetStage(originalQuote, { ...acceptance.jobSheet, status: "draft" })).toBe("draft");
    expect(
      sheetStage(originalQuote, { ...acceptance.jobSheet, locked_at: new Date().toISOString() }),
    ).toBe("locked");
    expect(sheetStage(originalQuote, { ...acceptance.jobSheet, client_id: randomUUID() })).toBe(
      "mismatch",
    );
    await db().query("update job_sheet_portions set amount=amount+1 where job_sheet_id=$1", [
      sheet,
    ]);
    expect((await get()).checks.find((c) => c.label === "Billing allocation")?.ok).toBe(false);
    const { commercial } = await import("../../native-ops/briefing-sales.server");
    const items = await commercial(
      sales,
      {
        date: "2026-12-13",
        since: "2026-12-11",
        zone: "Asia/Hong_Kong",
        now: new Date().toISOString(),
      },
      db(),
    );
    const check = items.find((row) => row.kind === "handoff" && row.key.includes(input.briefId));
    expect.soft(check).toBeDefined();
    expect.soft(check?.next).not.toMatch(/HKD|USD|\d+\.\d+/);
    const account = randomUUID(),
      person = randomUUID(),
      otherQuote = randomUUID();
    await db().query("insert into accounts(id,name,account_owner)values($1,'Hidden customer',$2)", [
      account,
      otherId,
    ]);
    await db().query(
      "insert into account_contacts(id,account_id,name)values($1,$2,'Hidden person')",
      [person, account],
    );
    try {
      await db().query(
        "insert into quotes(id,contact_id,created_by,lead_id,status,currency) values($1,$2,$3,$4,'draft','HKD')",
        [otherQuote, person, salesId, originalQuote.lead_id],
      );
      expect
        .soft((await workChoices(sales, "handoff")).some((row) => row.id === otherQuote))
        .toBe(false);
    } finally {
      await db().query("delete from quotes where id=$1", [otherQuote]);
      await db().query("delete from account_contacts where id=$1", [person]);
      await db().query("delete from accounts where id=$1", [account]);
    }
    await db().query("update job_sheets set sales_owner=$1 where id=$2", [otherId, sheet]);
    expect(JSON.stringify(await get())).not.toContain(sheet);
    const lead = (await db().query("select lead_id from quotes where id=$1", [id])).rows[0].lead_id;
    await db().query("update leads set assigned_to=$1 where id=$2", [otherId, lead]);
    await expect(get()).rejects.toThrow();
    expect((await workChoices(sales, "handoff")).some((row) => row.id === id)).toBe(false);
    expect((await db().query("select id from job_sheets where quote_id=$1", [id])).rowCount).toBe(
      1,
    );
  }, 30000);
  it("offers only the two read-only native actions on the existing UAT OAuth path and fails closed", async () => {
    useNativeOAuth();
    const names = ["plan_campaign", "check_job_sheet_status"];
    for (const [capability, remaining] of [
      ["agents.run", []],
      ["agents.view", []],
      ["contacts.view", ["check_job_sheet_status"]],
      ["quotes.view", ["plan_campaign"]],
    ] as const) {
      const restricted = {
        ...sales,
        overrides: [{ profileId: salesId, capability, effect: "deny" as const }],
      };
      const advertised = (await rpc(restricted))
        .map((t: { name: string }) => t.name)
        .filter((name: string) => names.includes(name));
      expect.soft(advertised).toEqual(remaining);
    }
    const listed = (await rpc(sales)).filter((t: { name: string }) => names.includes(t.name));
    expect(listed.map((t: { name: string }) => t.name)).toEqual(names);
    for (const tool of listed) {
      expect(tool.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      });
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(await rpc(sales, tool.name, { actor_id: salesId, send: true })).toEqual({
        error: true,
      });
      expect(await rpc(sales, tool.name, {}, "personal")).toEqual({ error: true });
    }
    expect(
      (await rpc(sales, undefined, {}, "personal")).some((x: { name: string }) =>
        names.includes(x.name),
      ),
    ).toBe(false);
    const cached = availableMcpTools().find((t) => t.definition.name === "plan_campaign")!;
    vi.stubEnv("VERCEL_ENV", "preview");
    expect((await rpc(sales)).some((x: { name: string }) => names.includes(x.name))).toBe(false);
    const ctx = {
      authorization: sales,
      session: sales.session,
      credential: { kind: "oauth" as const, clientId: "grok-uat" },
      scopes: ["read" as const],
      tokenName: "test",
    };
    expect((await executeMcpTool(cached, ctx, { campaign_id: campaignId })).result.isError).toBe(
      true,
    );
    useNativeOAuth();
    expect(
      (await executeMcpTool(cached, { ...ctx, scopes: ["write"] }, { campaign_id: campaignId }))
        .result.isError,
    ).toBe(true);
    expect(
      (
        await executeMcpTool(
          cached,
          { ...ctx, credential: { kind: "personal", tokenId: "personal-test" } },
          {},
        )
      ).result.isError,
    ).toBe(true);
  });
  it("asks for the right webinar, scopes choices, and returns only copy and eligible totals in Grok", async () => {
    useNativeOAuth();
    const extra = randomUUID();
    const outsider = context(otherId, "sales");
    await db().query(
      "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone)values($1,$2,'Second session','2099-06-10T17:00:00Z','2099-06-10T18:00:00Z','Asia/Singapore')",
      [extra, campaignId],
    );
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No external calls"));
    try {
      const options = await rpc(sales, "plan_campaign", { campaign_name: "Launch" });
      expect(options.status).toBe("choose_session");
      expect(options.choices).toHaveLength(2);
      const wrongDate = await rpc(sales, "plan_campaign", {
        campaign_name: "Launch",
        session: "1 Jun 2099",
      });
      expect.soft(wrongDate.status).toBe("unavailable");
      const exact = await rpc(sales, "plan_campaign", {
        campaign_name: "Launch",
        session: "2099-06-11",
      });
      expect.soft(exact.session).toBe("Second session");
      expect(options.steps).toBeUndefined();
      const hidden = await rpc(outsider, "plan_campaign", { campaign_name: "Launch" });
      expect(JSON.stringify(hidden)).not.toMatch(/Launch|Second session/);
      const plan = await rpc(sales, "plan_campaign", {
        campaign_name: "launch",
        session: "Second session",
      });
      expect(plan.status).toBe("preview");
      expect(plan.steps.map((s: { purpose: string }) => s.purpose)).toEqual([
        "invitation",
        "logistics",
      ]);
      expect(plan.steps[0].email_body).toContain("[registration link]");
      expect(plan.steps[1].whatsapp_body).toContain("[joining link]");
      expect(plan.steps[1].eligible).toEqual({ email: 0, whatsapp: 0 });
      expect(plan).toMatchObject({ read_only: true, sent: false, saved: false, scheduled: false });
      expect(JSON.stringify(plan)).not.toMatch(
        /@example|href|member_id|Private decision reference/,
      );
      expect(
        (await rpc(sales, "plan_campaign", { campaign_id: campaignId, session_id: sessionId }))
          .status,
      ).toBe("blocked");
      expect(
        (await rpc(sales, "plan_campaign", { campaign_id: campaignId, session_id: randomUUID() }))
          .status,
      ).toBe("unavailable");
      expect(await rpc(sales, "plan_campaign", { session_id: extra })).toEqual({ error: true });
      expect(
        await rpc(sales, "plan_campaign", {
          session_id: extra,
          campaign_id: campaignId,
          channels: ["email"],
          send: true,
        }),
      ).toEqual({ error: true });
      expect(network).not.toHaveBeenCalled();
      expect(JSON.stringify(receipts)).not.toMatch(/Second session|registration link|test-oauth/);
      try {
        await db().query(
          "update campaign_pilot_access set expires_at=now()-interval '1 hour' where profile_id=$1",
          [salesId],
        );
        expect(
          (await rpc(sales, "plan_campaign", { campaign_id: campaignId, session_id: extra }))
            .status,
        ).toBe("unavailable");
      } finally {
        await db().query(
          "update campaign_pilot_access set expires_at=now()+interval '1 day' where profile_id=$1",
          [salesId],
        );
      }
    } finally {
      network.mockRestore();
      await db().query("delete from campaign_sessions where id=$1", [extra]);
    }
  });
  it("reads a fresh handoff by reference in chat without revealing private evidence or creating another sheet", async () => {
    useNativeOAuth();
    const d = await saveSalesQuote(sales, await proposal());
    const id = d.id;
    const number = (await db().query("select number from quotes where id=$1", [id])).rows[0].number;
    const draft = await rpc(sales, "check_job_sheet_status", { quote_number: number });
    expect(draft).toMatchObject({
      quote_number: number,
      quote_status: "draft",
      status: "Manager approval needed",
      job_sheet: null,
      read_only: true,
    });
    expect(draft.next_action).toBeTruthy();
    expect(
      (await rpc(context(otherId, "sales"), "check_job_sheet_status", { quote_id: id })).status,
    ).toBe("unavailable");
    expect(
      await rpc(sales, "check_job_sheet_status", { quote_number: number, quote_id: id }),
    ).toEqual({ error: true });
    await issue(id);
    expect((await rpc(sales, "check_job_sheet_status", { quote_id: id })).status).toBe(
      "Client acceptance needed",
    );
    const accepted = await acceptQuoteCommand(accounting, {
      id,
      acceptanceEvidence: { reference: "Private decision reference" },
    });
    const sheet = accepted.jobSheet;
    const status = await rpc(sales, "check_job_sheet_status", { job_number: sheet.number });
    expect(status).toMatchObject({
      quote_status: "accepted",
      job_sheet: { number: sheet.number, status: "accounting_review" },
    });
    expect(status.checks.find((c: { label: string }) => c.label === "PO or exception").ok).toBe(
      false,
    );
    expect(JSON.stringify(status)).not.toMatch(
      /Private decision reference|href|accounting_owner|snapshot|billing_instructions|accepted_by/,
    );
    const portion = (
      await db().query("select id from job_sheet_portions where job_sheet_id=$1 limit 1", [
        sheet.id,
      ])
    ).rows[0].id;
    const denyBilling = (resourceType: string, resourceId: string) => ({
      ...sales,
      overrides: [
        {
          profileId: salesId,
          capability: "job_sheets.view" as const,
          effect: "deny" as const,
          resourceType,
          resourceId,
        },
      ],
    });
    const noPortion = denyBilling("job_sheet_portion", portion);
    const noSheet = denyBilling("job_sheet", sheet.id);
    const handoffBrief = await rpc(sales, "get_client_360", { quote_number: number });
    expect(handoffBrief.job_sheets).toHaveLength(1);
    const deniedBrief = await rpc(noPortion, "get_client_360", { quote_number: number });
    expect(deniedBrief.job_sheets).toEqual([]);
    expect(JSON.stringify(deniedBrief)).not.toContain(sheet.number);
    expect(JSON.stringify(deniedBrief)).not.toMatch(
      /Private decision reference|Invoice dates|Billing allocation|PO or exception|private billing/i,
    );
    const hiddenNumber = await rpc(noSheet, "check_job_sheet_status", { job_number: sheet.number });
    const absentNumber = await rpc(noSheet, "check_job_sheet_status", {
      job_number: "JS-UNAVAILABLE",
    });
    expect.soft(hiddenNumber).toEqual(absentNumber);
    for (const name of ["get_sales_handoff", "check_job_sheet_status"]) {
      const restricted = await rpc(noPortion, name, { quote_id: id });
      expect.soft(restricted).toEqual({ error: true });
    }
    expect.soft(await rpc(noPortion, "get_job_sheet", { id: sheet.id })).toEqual({ error: true });
    await db().query(
      "update job_sheets set status='accepted',accounting_owner=$2,po_number='demo',special_billing_instructions='Private billing text',locked_at=now(),accepted_at=now(),accepted_by=$2 where id=$1",
      [sheet.id, accountingId],
    );
    await db().query(
      "update job_sheet_portions set target_invoice_date=null where job_sheet_id=$1",
      [sheet.id],
    );
    const incomplete = await rpc(sales, "check_job_sheet_status", { quote_id: id });
    expect.soft(incomplete.status).toBe("Accounting accepted · reconciliation needed");
    expect.soft(incomplete.next_action).toMatch(/invoice date/i);
    expect(incomplete.job_sheet?.status).toBe("accepted");
    const unassignedQuote = await saveSalesQuote(sales, await proposal());
    await issue(unassignedQuote.id);
    const unassignedAccepted = await acceptQuoteCommand(accounting, {
      id: unassignedQuote.id,
      acceptanceEvidence: { reference: "Private decision reference" },
    });
    await db().query("update job_sheets set accounting_owner=null where id=$1", [
      unassignedAccepted.jobSheet.id,
    ]);
    await db().query(
      "update job_sheets set status='accepted',po_number='demo',special_billing_instructions='Private billing text',locked_at=now(),accepted_at=now(),accepted_by=$2 where id=$1",
      [unassignedAccepted.jobSheet.id, accountingId],
    );
    const unassigned = await rpc(sales, "check_job_sheet_status", {
      job_number: unassignedAccepted.jobSheet.number,
    });
    expect(unassigned.status).toBe("Accounting accepted · reconciliation needed");
    expect(unassigned.next_action).toMatch(/accounting owner/i);
    expect(JSON.stringify(unassigned)).not.toContain("Private billing text");
    expect(JSON.stringify(incomplete)).not.toContain("Private billing text");
    const currentLead = (await db().query("select lead_id from quotes where id=$1", [id])).rows[0]
      .lead_id;
    await db().query("update leads set assigned_to=$1 where id=$2", [otherId, currentLead]);
    expect((await rpc(sales, "check_job_sheet_status", { quote_number: number })).status).toBe(
      "unavailable",
    );
    const outside = await rpc(context(otherId, "sales"), "check_job_sheet_status", {
      job_number: sheet.number,
    });
    expect(outside.status).toBe("unavailable");
    expect((await db().query("select id from job_sheets where quote_id=$1", [id])).rowCount).toBe(
      1,
    );
    expect(
      receipts.some(
        (r) =>
          r.credential.kind === "oauth" && r.tool === "check_job_sheet_status" && r.status === "ok",
      ),
    ).toBe(true);
    expect(JSON.stringify(receipts)).not.toContain("Private decision reference");
  });
  it("briefs only the current OAuth owner, ranks the full queue, and refreshes each reference", async () => {
    useNativeOAuth();
    const actor = "brief-" + randomUUID(),
      allowed = context(actor, "sales"),
      lead = randomUUID(),
      urgent = randomUUID();
    const tool = "get_daily_sales_briefing";
    const invoke = (args: Record<string, unknown> = {}) => rpc(allowed, tool, args);
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    await db().query(
      "insert into profiles(id,email,name,role,status,timezone)values($1,$2,'Test briefing','sales','active','Asia/Hong_Kong')",
      [actor, actor + "@example.invalid"],
    );
    try {
      expect(
        (await rpc(allowed)).find((t: { name: string }) => t.name === tool)?.annotations
          ?.readOnlyHint,
      ).toBe(true);
      expect(
        (await rpc(allowed, undefined, {}, "personal")).some(
          (t: { name: string }) => t.name === tool,
        ),
      ).toBe(false);
      expect(await invoke({ actor_id: salesId })).toEqual({ error: true });
      expect(await invoke({ page: 0 })).toEqual({ error: true });
      await db().query(
        "insert into leads(id,company_name,status,assigned_to)values($1,'Scoped enquiry','new',$2)",
        [lead, actor],
      );
      await db().query(
        "insert into tasks(title,assigned_to,lead_id,due_date) select 'Due today '||n,$1,$2,(now() at time zone 'Asia/Hong_Kong')::date from generate_series(1,52)n",
        [actor, lead],
      );
      await db().query(
        "insert into tasks(id,title,description,assigned_to,lead_id,due_date) values($1,'Private discount rationale HKD 4,500','NEVER RETURN THIS',$2,$3,current_date-6)",
        [urgent, actor, lead],
      );
      const first = await invoke();
      expect(first).toMatchObject({
        read_only: true,
        timezone: "Asia/Hong_Kong",
        partial: false,
        total: 53,
        next_page: 2,
        page: 1,
      });
      expect(first.items).toHaveLength(5);
      expect(
        (
          await rpc(
            {
              ...allowed,
              overrides: [
                {
                  profileId: actor,
                  capability: "tasks.view",
                  resourceType: "task",
                  resourceId: urgent,
                  effect: "deny",
                },
              ],
            },
            tool,
          )
        ).total,
      ).toBe(52);
      expect(first.items[0]).toMatchObject({
        kind: "task",
        group: "my_actions",
        reason: "Overdue task",
      });
      expect(JSON.stringify(first)).not.toContain("NEVER RETURN THIS");
      expect.soft(JSON.stringify(first)).not.toMatch(/discount rationale|4,500/i);
      const ref = first.items[0].reference;
      const leadSummary = await rpc(allowed, "get_client_360", { briefing_reference: ref });
      expect(leadSummary).toMatchObject({ name: "Scoped enquiry", scope: "lead_only" });
      expect(JSON.stringify(leadSummary)).not.toMatch(/discount rationale|NEVER RETURN/i);
      const { getBriefing } = await import("../../native-ops/briefing.server");
      const unverified = await getBriefing(
        allowed,
        { reference: ref },
        {
          tasks: async () => {
            throw Error("read failed");
          },
        },
      );
      expect.soft(unverified.notice).toMatch(/could not verify/i);
      expect.soft(unverified.partial).toBe(true);
      expect((await invoke({ reference: ref })).items[0].reference).toBe(ref);
      expect((await rpc(sales, tool, { reference: ref })).items).toEqual([]);
      const next = await invoke({ page: 2 });
      expect(next.items).toHaveLength(5);
      expect(next.items.some((item: { reference: string }) => item.reference === ref)).toBe(false);
      await db().query("update tasks set status='done' where id=$1", [urgent]);
      expect((await invoke({ reference: ref })).items).toEqual([]);
      expect((await rpc(allowed, "get_client_360", { briefing_reference: ref })).status).toBe(
        "unavailable",
      );
      await db().query("update leads set assigned_to=$1 where id=$2", [otherId, lead]);
      expect((await invoke()).total).toBe(0);
      expect(network).not.toHaveBeenCalled();
      expect(JSON.stringify(receipts)).not.toContain("Oldest callback");
      expect(
        receipts.some((r) => r.tool === tool && r.status === "ok" && r.credential.kind === "oauth"),
      ).toBe(true);
    } finally {
      network.mockRestore();
      await db().query("delete from tasks where assigned_to=$1", [actor]);
      await db().query("delete from leads where id=$1", [lead]);
      await db().query("delete from profiles where id=$1", [actor]);
    }
  }, 30000);
  it("separates a missing manager, an overdue decision, changes and a failed source", async () => {
    useNativeOAuth();
    const { getBriefing } = await import("../../native-ops/briefing.server");
    const actor = "brief-" + randomUUID(),
      allowed = context(actor, "sales"),
      lead = randomUUID(),
      brief = randomUUID(),
      quote = randomUUID(),
      approval = randomUUID();

    const get = () => getBriefing(allowed, { page: 1 });
    await db().query(
      "insert into profiles(id,email,name,role,status,timezone)values($1,$2,'Test briefing','sales','active','America/New_York')",
      [actor, actor + "@example.invalid"],
    );
    try {
      await db().query(
        "insert into leads(id,company_name,status,assigned_to)values($1,'Scoped quote','new',$2)",
        [lead, actor],
      );
      const first = await get();
      expect(first.items[0].reason).toBe("No recorded next step");
      expect.soft(JSON.stringify(first)).not.toContain("Scoped quote");
      const peer = randomUUID();
      await db().query(
        "insert into human_approvals(id,approval_type,requested_by,requested_by_profile_id,assigned_to,status,context_data)values($1,'agent_action',$2,$2,$3,'pending',$4)",
        [peer, otherId, managerId, { action: "propose_agent_dispatch", lead_id: lead }],
      );
      try {
        expect.soft((await get()).items.map((r) => r.kind)).toEqual(["lead"]);
        await db().query("update human_approvals set status='escalated' where id=$1", [peer]);
        expect.soft((await get()).items.map((r) => r.kind)).toEqual(["lead"]);
      } finally {
        await db().query("delete from human_approvals where id=$1", [peer]);
      }
      await db().query("insert into sales_briefs(id,lead_id,created_by) values($1,$2,$3)", [
        brief,
        lead,
        actor,
      ]);
      await db().query(
        "insert into quotes(id,sales_brief_id,lead_id,created_by,status,currency)values($1,$2,$3,$4,'draft','HKD')",
        [quote, brief, lead, actor],
      );
      await db().query("update quotes set number=$1 where id=$2", [
        "Q202699999-" + quote.slice(0, 6),
        quote,
      ]);
      const deal = randomUUID();
      await db().query("insert into deals(id,name,owner,lead_id)values($1,'Lead only',$2,$3)", [
        deal,
        actor,
        lead,
      ]);
      try {
        await db().query("update quotes set deal_id=$1 where id=$2", [deal, quote]);
        const linked = (await get()).items[0];
        expect.soft(linked?.label).toContain("Q202699999");
        const result = await rpc(allowed, "get_client_360", { query: "Scoped quote" });
        expect.soft(result.quotes).toHaveLength(1);
        await db().query("update deals set lead_id=null where id=$1", [deal]);
        const orphan = await rpc(allowed, "get_client_360", { query: "Scoped quote" });
        expect.soft(orphan.quotes).toEqual([]);
      } finally {
        await db().query("update quotes set deal_id=null where id=$1", [quote]);
        await db().query("delete from deals where id=$1", [deal]);
      }
      expect.soft((await get()).items[0].label).toContain("Q202699999");
      expect((await get()).items).toMatchObject([
        { kind: "quote", group: "my_actions", reason: "No eligible manager assigned" },
      ]);
      await db().query(
        "insert into human_approvals(id,approval_type,requested_by,assigned_to,status,context_data,created_at,reviewer_notes) values($1,'quote_send',$2,$3,'pending',jsonb_build_object('quote_id',$4::text),now()-interval '4 hours','private review')",
        [approval, actor, managerId, quote],
      );
      const pending = await get();
      expect(pending.items).toMatchObject([
        { kind: "review", priority: 1, group: "waiting_on_others", owner: "Manager" },
      ]);
      expect(JSON.stringify(pending)).not.toContain("private review");
      await db().query("update human_approvals set status='escalated' where id=$1", [approval]);
      expect((await get()).items).toMatchObject([
        { group: "my_actions", reason: "Changes requested" },
      ]);
      const broken = await getBriefing(
        allowed,
        { page: 1 },
        {
          tasks: async (_ctx, _day, connection) => {
            await connection.query("select 1/0");
            return [];
          },
        },
      );
      expect(broken.partial).toBe(true);
      expect(broken.unavailable_sources).toContain("tasks");
      expect(broken.items).toHaveLength(1);
      expect(JSON.stringify(broken)).not.toMatch(/division|select 1/i);
      await db().query("update profiles set status='suspended' where id=$1", [actor]);
      await expect(get()).rejects.toThrow();
    } finally {
      await db().query("delete from human_approvals where id=$1", [approval]);
      await db().query("delete from quotes where id=$1", [quote]);
      await db().query("delete from sales_briefs where id=$1", [brief]);
      await db().query("delete from leads where id=$1", [lead]);
      await db().query("delete from profiles where id=$1", [actor]);
    }
  }, 30000);
  it("counts each explicit request once, skips cancelled and unresolved people, and drops a linked callback", async () => {
    useNativeOAuth();
    const { consultations } = await import("../../native-ops/briefing-inbox.server");
    const { renewals } = await import("../../native-ops/briefing-sales.server");
    const day = {
      date: "2026-12-13",
      since: "2026-12-11",
      zone: "Asia/Hong_Kong",
      now: "2026-12-13T06:00:00Z",
    };
    const conn = await db().connect();
    try {
      await conn.query("begin");
      const get = () => consultations(sales, day, conn);
      await conn.query(
        "update campaign_participation set consultation=false where campaign_id=$1",
        [campaignId],
      );
      await conn.query(
        "update campaign_participation set consultation=true,registration='registered',unresolved=false where member_id=$1 and session_id=$2",
        [memberId, sessionId],
      );
      await conn.query(
        "update campaign_members set follow_up_status='not_started',follow_up_owner=$1 where id=$2",
        [salesId, memberId],
      );
      const another = randomUUID();
      await conn.query(
        "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone)values($1,$2,'Repeat',now(),now()+interval '1 hour','Asia/Hong_Kong')",
        [another, campaignId],
      );
      await conn.query(
        "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation) values($1,$2,$3,'registered','attended',true)",
        [another, campaignId, memberId],
      );
      expect(await get()).toMatchObject([{ reason: "1 consultation request awaiting follow-up" }]);
      expect((await get())[0].next).toBe(
        "Ask Sasha to list the request codes for this consultation group. Choose one code and a due date, then confirm one task in your signed-in browser.",
      );
      expect.soft(JSON.stringify(await get())).not.toMatch(/Pilot guest|@example|Launch/);
      await conn.query("update campaign_participation set consultation=false where session_id=$1", [
        another,
      ]);
      expect.soft(await get(), "newer withdrawal").toEqual([]);
      await conn.query(
        "update campaign_participation set consultation=true,registration='cancelled' where session_id=$1",
        [another],
      );
      expect.soft(await get(), "newer cancellation").toEqual([]);
      await conn.query(
        "update campaign_participation set registration='registered',unresolved=true where session_id=$1",
        [another],
      );
      expect.soft(await get(), "newer unresolved").toEqual([]);
      await conn.query("update campaign_participation set unresolved=false where session_id=$1", [
        another,
      ]);
      const linked = randomUUID();
      await conn.query(
        "insert into leads(id,company_name,assigned_to,status) values($1,'Moved',$2,'new')",
        [linked, otherId],
      );
      await conn.query("delete from sales_consultation_leads where member_id=$1", [memberId]);
      await conn.query(
        "insert into sales_consultation_leads(member_id,session_id,lead_id,created_by) values($1,$2,$3,$4)",
        [memberId, sessionId, linked, salesId],
      );
      expect.soft(await get()).toEqual([]);
      await conn.query("delete from sales_consultation_leads where member_id=$1", [memberId]);
      await conn.query(
        "update campaign_participation set registration='unknown',attendance='unknown' where member_id=$1",
        [memberId],
      );
      expect.soft(await get()).toEqual([]);
      await conn.query(
        "update campaign_participation set registration='registered',attendance='attended' where member_id=$1",
        [memberId],
      );
      await conn.query(
        "update campaign_participation set registration='cancelled' where session_id=$1",
        [another],
      );
      await conn.query("update campaign_participation set unresolved=true where session_id=$1", [
        sessionId,
      ]);
      expect(await get()).toEqual([]);
      await conn.query("update campaign_participation set unresolved=false where session_id=$1", [
        sessionId,
      ]);
      await conn.query("update campaign_members set follow_up_status='task_created' where id=$1", [
        memberId,
      ]);
      expect(await get()).toEqual([]);
      const client = randomUUID(),
        product = randomUUID();
      await conn.query(
        "insert into clients(id,company_name,account_owner)values($1,'Renewal client',$2)",
        [client, salesId],
      );
      await conn.query("insert into products(id,name,billing_type)values($1,'Annual','retainer')", [
        product,
      ]);
      await conn.query(
        "insert into engagements(client_id,product_id,owner,billing_period,start_date,renewal_date,status)values($1,$2,$3,'monthly','2025-12-01','2026-12-12','active')",
        [client, product, salesId],
      );
      const flags = await renewals(sales, day, conn);
      expect(flags.some((x) => x.kind === "renewal" && x.priority === 1)).toBe(true);
      expect(flags.some((x) => x.kind === "inactivity" && x.priority === 4)).toBe(true);
      const parent = randomUUID();
      await conn.query("insert into accounts(id,name,account_owner) values($1,'Account',$2)", [
        parent,
        otherId,
      ]);
      await conn.query("update clients set account_id=$1 where id=$2", [parent, client]);
      expect.soft(await renewals(sales, day, conn)).toEqual([]);
      await conn.query("update clients set account_owner=$1 where id=$2", [otherId, client]);
      expect(JSON.stringify(await renewals(sales, day, conn))).not.toContain("Renewal client");
    } finally {
      await conn.query("rollback");
      conn.release();
    }
  });
  it("allows a slow verified briefing without extending the normal dispatch timeout", async () => {
    useNativeOAuth();
    const briefing = await import("../../native-ops/briefing.server");
    const original = briefing.getBriefing;
    const delayed = vi.spyOn(briefing, "getBriefing").mockImplementationOnce(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 5150));
      return original(...args);
    });
    try {
      expect((await rpc(sales, "get_daily_sales_briefing")).read_only).toBe(true);
      expect(delayed).toHaveBeenCalledOnce();
      const clock = vi.spyOn(globalThis, "setTimeout");
      try {
        await rpc(sales, "whoami");
        expect(clock.mock.calls.some(([, ms]) => ms === 5000)).toBe(true);
        expect(clock.mock.calls.some(([, ms]) => ms === 20000)).toBe(false);
      } finally {
        clock.mockRestore();
      }
    } finally {
      delayed.mockRestore();
    }
  }, 30000);
  it("Client 360 discovers via OAuth, separates similar leads and revalidates a selection after reassignment", async () => {
    useNativeOAuth();
    const name = "get_client_360";
    const tool = (await rpc(sales)).find((t: { name: string }) => t.name === name);
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(await rpc(sales, name, { query: "Lantern" }, "personal")).toEqual({ error: true });
    expect(await rpc(sales, name, { query: "Lantern", owner: otherId })).toEqual({ error: true });
    expect(await rpc(sales, name, { query: "Lantern", reference: "f".repeat(24) })).toEqual({
      error: true,
    });
    const l1 = randomUUID(),
      l2 = randomUUID(),
      hidden = randomUUID();
    const prefix = "Beacon " + randomUUID().slice(0, 8);
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    try {
      await db().query(
        "insert into leads(id,company_name,assigned_to,status,enquiry_text)values($1,$4,$6,'new','PRIVATE NOTE'),($2,$5,$6,'qualified','PRIVATE NOTE'),($3,$7,$8,'new','SECRET NAME')",
        [l1, l2, hidden, prefix + " East", prefix + " West", salesId, prefix + " Hidden", otherId],
      );
      const choices = await rpc(sales, name, { query: prefix });
      expect(choices.status).toBe("choose");
      expect(choices.choices).toHaveLength(2);
      expect(JSON.stringify(choices)).not.toMatch(
        /Hidden|PRIVATE NOTE|interactions|suggested_question/,
      );
      const first = choices.choices.find((x: { name: string }) => x.name.endsWith(" East"));
      const selected = await rpc(sales, name, { reference: first.reference });
      expect(selected).toMatchObject({
        status: "brief",
        read_only: true,
        scope: "lead_only",
        name: prefix + " East",
      });
      expect(JSON.stringify(selected)).not.toMatch(/West|Hidden|PRIVATE NOTE|SECRET NAME/);
      expect(
        await rpc(context(otherId, "sales"), name, { reference: first.reference }),
      ).toMatchObject({ status: "unavailable" });
      await db().query("update leads set assigned_to=$1 where id=$2", [otherId, l1]);
      const after = await rpc(sales, name, { reference: first.reference });
      expect(after.status).toBe("unavailable");
      expect(JSON.stringify(after)).not.toContain(prefix);
      expect(network).not.toHaveBeenCalled();
      expect(JSON.stringify(receipts)).not.toContain(prefix);
    } finally {
      network.mockRestore();
      await db().query("delete from leads where id=any($1::uuid[])", [[l1, l2, hidden]]);
    }
  }, 30000);
  it("Client 360 gives three dated interactions and separate opportunities with no hidden counts or task text", async () => {
    useNativeOAuth();
    const owner = "360-" + randomUUID(),
      auth = context(owner, "sales"),
      acct = randomUUID(),
      client = randomUUID(),
      product = randomUUID(),
      eng = randomUUID(),
      task = randomUUID(),
      deal = randomUUID(),
      lead = randomUUID();
    const title = "Studio " + randomUUID().slice(0, 8);
    const get = async (c = auth) => rpc(c, "get_client_360", { query: title });
    const deny = (
      capability: "tasks.view" | "accounts.view" | "engagements.view" | "campaigns.view",
      resourceType: string,
      resourceId: string,
    ) => ({
      ...auth,
      overrides: [
        { profileId: owner, capability, effect: "deny" as const, resourceType, resourceId },
      ],
    });
    await db().query(
      "insert into profiles(id,email,name,role,status)values($1,$2,'Sales','sales','active')",
      [owner, owner + "@example.invalid"],
    );
    try {
      await db().query(
        "insert into accounts(id,name,account_owner,notes)values($1,$2,$3,'SECRET ACCOUNT NOTE')",
        [acct, title, owner],
      );
      await db().query(
        "insert into clients(id,company_name,account_id,account_owner)values($1,$2,$3,$4)",
        [client, title, acct, owner],
      );
      await db().query(
        "insert into leads(id,company_name,account_id,assigned_to,status)values($1,$2,$3,$4,'new')",
        [lead, title, acct, owner],
      );
      await db().query("insert into products(id,name,billing_type) values($1,'Plan','retainer')", [
        product,
      ]);
      await db().query(
        "insert into engagements(id,client_id,product_id,owner,billing_period,start_date,renewal_date,status)values($1,$2,$3,$4,'monthly',current_date-90,current_date+29,'active')",
        [eng, client, product, owner],
      );
      await db().query(
        "insert into deals(id,account_id,owner,name,stage)values($1,$2,$3,'First','discovery'),(gen_random_uuid(),$2,$3,'Second','negotiation')",
        [deal, acct, owner],
      );
      await db().query(
        "insert into tasks(id,account_id,assigned_to,title,due_date)values($1,$2,$3,'PRIVATE TASK',current_date-1)",
        [task, acct, owner],
      );
      await db().query(
        "insert into touchpoints(client_id,type,notes,occurred_at)select $1,'note','PRIVATE TOUCHPOINT',now()-i*interval '1 day' from generate_series(1,4)i",
        [client],
      );
      const before = await get();
      expect(before).toMatchObject({ scope: "account", status: "brief", name: title });
      expect(before.interactions).toHaveLength(3);
      expect(
        before.interactions.every((r: { date: string; source: string }) => !!r.date && !!r.source),
      ).toBe(true);
      expect(before.opportunities.map((r: { stage: string }) => r.stage).sort()).toEqual([
        "discovery",
        "negotiation",
      ]);
      expect(before.commitments).toHaveLength(1);
      expect(before.renewals).toHaveLength(1);
      expect(before.suggested_question).toBeTruthy();
      expect(JSON.stringify(before)).not.toMatch(
        /PRIVATE|SECRET|@example|actor_id|[0-9a-f]{8}-[0-9a-f]{4}-/,
      );
      const hidden = await get(deny("tasks.view", "task", task));
      expect(hidden.commitments).toEqual([]);
      expect(hidden.suggested_question).not.toEqual(before.suggested_question);
      expect((await get(deny("accounts.view", "deal", deal))).opportunities).toHaveLength(1);
      expect((await get(deny("engagements.view", "engagement", eng))).renewals).toEqual([]);
      expect((await get(deny("accounts.view", "account", acct))).status).toBe("unavailable");
      const alternate = randomUUID(),
        member = randomUUID(),
        campaign = randomUUID(),
        project = randomUUID(),
        quote = randomUUID();
      await db().query(
        "insert into accounts(id,name,account_owner)values($1,'Another account',$2)",
        [alternate, owner],
      );
      try {
        await db().query(
          "insert into campaigns(id,name,type,owner)values($1,'Workshop','webinar',$2)",
          [campaign, owner],
        );
        await db().query(
          "insert into campaign_members(id,campaign_id,account_id,follow_up_owner)values($1,$2,$3,$4)",
          [member, campaign, acct, owner],
        );
        await db().query("update tasks set description=$1 where id=$2", [
          "Campaign member: " + member,
          task,
        ]);
        const restricted = await get(deny("campaigns.view", "campaign_member", member));
        expect.soft(restricted.commitments).toEqual([]);
        expect.soft(restricted.suggested_question).toBe(hidden.suggested_question);
        await db().query("update tasks set account_id=$1,lead_id=$2,description=null where id=$3", [
          alternate,
          lead,
          task,
        ]);
        const briefing = await rpc(auth, "get_daily_sales_briefing");
        const item = briefing.items.find((i: { kind: string }) => i.kind === "task");
        expect.soft(item.has_client).toBe(false);
        expect
          .soft((await rpc(auth, "get_client_360", { briefing_reference: item.reference })).status)
          .toBe("unavailable");
        await db().query(
          "insert into quotes(id,account_id,deal_id,created_by,status,currency,lead_id)values($1,$2,$3,$4,'draft','HKD',$5)",
          [quote, acct, deal, owner, lead],
        );
        expect.soft((await get()).quotes).toHaveLength(1);
        expect.soft((await get(deny("accounts.view", "deal", deal))).quotes).toEqual([]);
        await db().query("update deals set status='won',stage='won' where id=$1", [deal]);
        await db().query(
          "insert into projects(id,account_id,deal_id,name,owner)values($1,$2,$3,'Delivery',$4)",
          [project, acct, deal, owner],
        );
        await db().query("update tasks set account_id=$1,project_id=$2 where id=$3", [
          acct,
          project,
          task,
        ]);
        const delivery = await get();
        expect.soft(delivery.opportunities).toHaveLength(1);
        expect.soft(delivery.commitments).toHaveLength(1);
        expect.soft((await get(deny("accounts.view", "deal", deal))).commitments).toEqual([]);
      } finally {
        await db().query("delete from tasks where id=$1", [task]);
        await db().query("delete from projects where id=$1", [project]);
        await db().query("delete from quotes where id=$1", [quote]);
        await db().query("delete from campaign_members where id=$1", [member]);
        await db().query("delete from campaigns where id=$1", [campaign]);
        await db().query("delete from accounts where id=$1", [alternate]);
      }
      await db().query("update accounts set account_owner=$1 where id=$2", [otherId, acct]);
      expect((await get()).status).toBe("unavailable");
    } finally {
      await db().query("delete from touchpoints where client_id=$1", [client]);
      await db().query("delete from tasks where id=$1", [task]);
      await db().query("delete from deals where account_id=$1", [acct]);
      await db().query("delete from engagements where id=$1", [eng]);
      await db().query("delete from products where id=$1", [product]);
      await db().query("delete from clients where id=$1", [client]);
      await db().query("delete from leads where id=$1", [lead]);
      await db().query("delete from accounts where id=$1", [acct]);
      await db().query("delete from profiles where id=$1", [owner]);
    }
  }, 30000);
  it("Client 360 resolves an existing consultation lead and distinguishes a no-show from earlier registration", async () => {
    useNativeOAuth();
    const mid = randomUUID(),
      lead = randomUUID(),
      title = "Link " + randomUUID().slice(0, 8);
    try {
      await db().query(
        "insert into leads(id,company_name,assigned_to,status)values($1,$2,$3,'new')",
        [lead, title, salesId],
      );
      await db().query(
        "insert into campaign_members(id,campaign_id,attendee_status,follow_up_owner)values($1,$2,'unknown',$3)",
        [mid, campaignId, salesId],
      );
      await db().query(
        "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation,registration_at,attendance_at) values($1,$2,$3,'registered','no_show',true,'2026-10-05T03:00Z','2026-10-09T03:00Z')",
        [sessionId, campaignId, mid],
      );
      await db().query(
        "insert into sales_consultation_leads(member_id,session_id,lead_id,created_by)values($1,$2,$3,$4)",
        [mid, sessionId, lead, salesId],
      );
      const first = await rpc(sales, "get_client_360", { query: title });
      expect
        .soft(first.campaigns)
        .toMatchObject([{ source: "Launch", date: "2026-10-09", detail: "No-show recorded" }]);
      await db().query("update leads set campaign_member_id=$1,source_campaign_id=$2 where id=$3", [
        mid,
        campaignId,
        lead,
      ]);
      const again = await rpc(sales, "get_client_360", { query: title });
      expect
        .soft(again.interactions)
        .toEqual([{ source: "Launch", date: "2026-10-05", detail: "Registration confirmed" }]);
      expect.soft(again.campaigns).toEqual(first.campaigns);
    } finally {
      await db().query("delete from sales_consultation_leads where member_id=$1", [mid]);
      await db().query("delete from campaign_participation where member_id=$1", [mid]);
      await db().query("delete from leads where id=$1", [lead]);
      await db().query("delete from campaign_members where id=$1", [mid]);
    }
  }, 30000);
  it("callback preview is a switchable, strictly read-only Sales OAuth tool", async () => {
    useNativeOAuth();
    const key = "preview_consultation_callback";
    vi.stubEnv("CLIENTOPS_CALLBACK_PREVIEW", "false");
    const offered = async (ctx = sales) =>
      (await rpc(ctx)).find((t: { name: string }) => t.name === key);
    expect(await offered()).toBeUndefined();
    vi.stubEnv("CLIENTOPS_CALLBACK_PREVIEW", "true");
    const entry = await offered();
    expect(entry?.annotations.readOnlyHint).toBe(true);
    expect(await offered(context(managerId, "manager"))).toBeUndefined();
    expect(await rpc(sales, key, {}, "personal")).toEqual({ error: true });
    expect(await rpc(sales, key, { confirm: true })).toEqual({ error: true });
    expect(await rpc(sales, key, { owner: otherId })).toEqual({ error: true });
    expect(await rpc(sales, key, { due_date: "2026-12-14" })).toEqual({ error: true });
    expect(
      await rpc(sales, key, { campaign_name: "Launch", client_reference: "b".repeat(24) }),
    ).toEqual({ error: true });
    vi.stubEnv("CLIENTOPS_CALLBACK_PREVIEW", "false");
    expect(await rpc(sales, key)).toEqual({ error: true });
    expect((await rpc(sales)).map((x: { name: string }) => x.name)).toEqual(
      expect.arrayContaining(["get_daily_sales_briefing", "get_client_360"]),
    );
  });
  it("preview_consultation_callback rechecks the consultation, keeps one request per member and never creates a task or receipt", async () => {
    useNativeOAuth();
    vi.stubEnv("CLIENTOPS_CALLBACK_PREVIEW", "true");
    const owner = "callback-" + randomUUID(),
      auth = context(owner, "sales"),
      c = randomUUID(),
      m = randomUUID(),
      session = randomUUID(),
      earlier = randomUUID(),
      lead = randomUUID(),
      task = randomUUID();
    const key = "preview_consultation_callback";
    const run = (data: Record<string, unknown> = {}, ctx = auth) => rpc(ctx, key, data);
    const sql = (s: string, params: unknown[] = []) => db().query(s, params);
    const counts = async () =>
      (
        await sql(
          "select (select count(*) from tasks where assigned_to=$1) tasks, (select count(*) from command_receipts where actor_id=$1) receipts,(select follow_up_status from campaign_members where id=$2) state",
          [owner, m],
        )
      ).rows[0];
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    try {
      await sql(
        "insert into profiles(id,name,email,status,role,timezone) values($1,'Caller',$2,'active','sales','Asia/Hong_Kong')",
        [owner, owner + "@example.invalid"],
      );
      await sql("insert into campaign_pilot_access values($1,true,true,now()+interval '1 day')", [
        owner,
      ]);
      await sql("insert into campaigns(id,name,type,owner)values($1,'Summit','webinar',$2)", [
        c,
        owner,
      ]);
      await sql(
        "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$3,'New session',now()-interval '3 hours',now()-interval '1 hour','Asia/Hong_Kong'),($2,$3,'Earlier session',now()-interval '3 days',now()-interval '2 days','Asia/Hong_Kong')",
        [session, earlier, c],
      );
      await sql(
        "insert into campaign_members(id,campaign_id,attendee_status,follow_up_owner)values($1,$2,'unknown',$3)",
        [m, c, owner],
      );
      await sql(
        "insert into campaign_private_people(member_id,campaign_id,email,display_name) values($1,$2,'guest@example.invalid','PRIVATE PERSON')",
        [m, c],
      );
      await sql(
        "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation) values($1,$3,$4,'registered','attended',true),($2,$3,$4,'registered','attended',true)",
        [session, earlier, c, m],
      );
      await sql(
        "insert into leads(id,company_name,status,assigned_to,campaign_member_id,source_campaign_id)values($1,'Sample 360','new',$2,$3,$4)",
        [lead, owner, m, c],
      );
      await sql(
        "insert into sales_consultation_leads(member_id,session_id,lead_id,created_by)values($1,$2,$3,$4)",
        [m, earlier, lead, owner],
      );
      const before = await counts();
      const list = await run({ campaign_name: "Summit" });
      expect(list).toMatchObject({ status: "choose", read_only: true, saved: false, more: false });
      expect(list.choices).toHaveLength(1);
      expect.soft(list.next_action).not.toMatch(/due|date/i);
      const choice = list.choices[0];
      expect(choice).toMatchObject({
        campaign: "Summit",
        session: "New session",
        code: expect.stringMatching(/^CB-[0-9A-F]{10}$/),
      });
      const { listConsultations } = await import("../../commands/campaign-callbacks.server");
      expect((await listConsultations(auth, session)).items[0]).toMatchObject({
        code: choice.code,
      });
      const item = (await rpc(auth, "get_daily_sales_briefing")).items.find(
        (r: { kind: string }) => r.kind === "consultation",
      );
      expect((await run({ briefing_reference: item.reference })).choices).toEqual(list.choices);
      const client = await rpc(auth, "get_client_360", { query: "Sample 360" });
      expect((await run({ client_reference: client.reference })).choices).toEqual(list.choices);
      expect((await run({ client_reference: "a".repeat(24) })).status).toBe("unavailable");
      const ref = { reference: choice.reference };
      const selected = await run(ref);
      expect(selected).toMatchObject({
        status: "needs_date",
        saved: false,
        owner: "You",
        request: choice,
      });
      const preview = { ...ref, due_date: "2099-02-28" };
      expect(await run({ ...ref, due_date: "2000-01-01" })).toEqual({ error: true });
      expect(await run({ ...ref, due_date: "2099-02-29" })).toEqual({ error: true });
      const ready = await run(preview);
      expect.soft(selected.next_action).toMatch(/ask .*due date/i);
      expect.soft(ready.next_action).not.toMatch(/\bask\b/i);
      expect.soft(ready.next_action).toContain("review_consultation_callback");
      expect.soft(ready.next_action).toContain(preview.due_date);
      expect.soft(ready.next_action).toContain("exact review URL");
      expect.soft(JSON.stringify(ready)).not.toMatch(/open Campaigns|display_name|@example|\+852/i);
      expect(ready).toMatchObject({
        status: "preview",
        read_only: true,
        owner: "You",
        due_date: "2099-02-28",
        timezone: "Asia/Hong_Kong",
        saved: false,
        sent: false,
        scheduled: false,
        request: choice,
      });
      expect((await run({ ...preview, due_date: "2099-03-01" })).due_date).toBe("2099-03-01");
      expect(JSON.stringify([list, ready])).not.toMatch(
        /PRIVATE|@example|[0-9a-f]{8}-[0-9a-f]{4}-/,
      );
      expect((await run(preview, sales)).status).toBe("unavailable");
      for (const [resourceType, resourceId, capability] of [
        ["campaign_member", m, "campaigns.view"],
        ["campaign", c, "tasks.create"],
        ["lead", lead, "leads.view"],
        ["campaign_session", session, "campaigns.view"],
      ] as const) {
        const blocked = {
          ...auth,
          overrides: [
            { profileId: owner, resourceType, resourceId, capability, effect: "deny" as const },
          ],
        };
        expect((await run(preview, blocked)).status).toBe("unavailable");
      }
      for (const capability of ["tasks.create", "contacts.view"] as const) {
        const blocked = {
          ...auth,
          overrides: [
            {
              profileId: owner,
              capability,
              effect: "deny" as const,
              resourceType: "campaign_session",
              resourceId: session,
            },
          ],
        };
        expect.soft((await run({}, blocked)).status, "session " + capability).toBe("unavailable");
        expect
          .soft((await run(preview, blocked)).status, "date edit " + capability)
          .toBe("unavailable");
      }
      const noChoice = async (reason: string) => {
        expect.soft((await run()).status, reason + " discovery").toBe("unavailable");
        expect.soft((await run(preview)).status, reason + " date edit").toBe("unavailable");
      };
      const duplicate = randomUUID(),
        importId = randomUUID(),
        a = randomUUID(),
        b = randomUUID(),
        contact = randomUUID();
      try {
        await sql(
          "insert into campaign_report_issues(import_id,session_id,mode)values($1,$2,'registration')",
          [importId, session],
        );
        await noChoice("conflicting import");
        await sql("delete from campaign_report_issues where import_id=$1", [importId]);
        await sql(
          "insert into import_sessions(id,actor_profile_id,kind,source_namespace,campaign_id,preview_hash,state,total,preview_expires_at,retain_until) values($1,$2,'event',$3,$4,'test','paused',1,now()+interval '1 day',now()+interval '7 days')",
          [importId, owner, "webinar:" + session + ":attendance", c],
        );
        await noChoice("partial report");
        await sql("delete from import_sessions where id=$1", [importId]);
        await sql(
          "insert into campaign_members(id,campaign_id,attendee_status,follow_up_owner)values($1,$2,'unknown',$3)",
          [duplicate, c, owner],
        );
        await sql(
          "insert into campaign_private_people(member_id,campaign_id,email,display_name)values($1,$2,'another@example.invalid','  Private  Person ')",
          [duplicate, c],
        );
        await sql(
          "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation)values($1,$2,$3,'registered','attended',true)",
          [session, c, duplicate],
        );
        await noChoice("indistinguishable participants");
        await sql("delete from campaign_members where id=$1", [duplicate]);
        for (const title of [
          "Example 61234567",
          "Example ６１２３ ４５６７",
          "Private Person consultation",
        ]) {
          await sql("update campaign_sessions set title=$1 where id=$2", [title, session]);
          await noChoice("unsafe title " + title);
        }
        await sql("update campaign_sessions set title='New session' where id=$1", [session]);
        await sql(
          "insert into accounts(id,name,account_owner)values($1,'Company A',$3),($2,'Company B',$3)",
          [a, b, owner],
        );
        await sql("insert into account_contacts(id,account_id,name)values($1,$2,'Example')", [
          contact,
          b,
        ]);
        await sql("update leads set account_id=$1,contact_id=$2 where id=$3", [a, contact, lead]);
        await noChoice("conflicting client links");
        const account = await rpc(auth, "get_client_360", { query: "Company A" });
        expect
          .soft(
            (await run({ client_reference: account.reference })).status,
            "wrong client selection",
          )
          .toBe("unavailable");
      } finally {
        await sql("update leads set account_id=null,contact_id=null where id=$1", [lead]);
        await sql("delete from account_contacts where id=$1", [contact]);
        await sql("delete from accounts where account_owner=$1", [owner]);
        await sql("delete from import_sessions where id=$1", [importId]);
        await sql("delete from campaign_members where id=$1", [duplicate]);
      }
      expect(await counts()).toEqual(before);
      await sql("update campaign_sessions set report_version=report_version+1 where id=$1", [
        session,
      ]);
      expect((await run(preview)).status).toBe("unavailable");
      const newRef = { reference: (await run()).choices[0].reference };
      await sql("update campaign_members set follow_up_owner=$1 where id=$2", [otherId, m]);
      expect((await run(newRef)).status).toBe("unavailable");
      await sql(
        "update campaign_members set follow_up_owner=$1,follow_up_status='task_created' where id=$2",
        [owner, m],
      );
      expect((await run()).status).toBe("unavailable");
      await sql("update campaign_members set follow_up_status='not_started' where id=$1", [m]);
      await sql(
        "insert into tasks(id,title,description,assigned_to,status) values($1,'Past','Campaign member: '||$2::text,$3,'done')",
        [task, m, owner],
      );
      expect((await run()).status).toBe("unavailable");
      await sql("delete from tasks where id=$1", [task]);
      await sql("update campaign_participation set registration='cancelled' where member_id=$1", [
        m,
      ]);
      expect((await run()).status).toBe("unavailable");
      await sql(
        "update campaign_participation set registration='registered',unresolved=true where member_id=$1",
        [m],
      );
      expect((await run()).status).toBe("unavailable");
      await sql(
        "update campaign_participation set unresolved=false,consultation=false where member_id=$1",
        [m],
      );
      expect((await run()).status).toBe("unavailable");
      await sql("update campaign_participation set consultation=true where member_id=$1", [m]);
      await sql("update leads set assigned_to=$1 where id=$2", [otherId, lead]);
      expect((await run()).status).toBe("unavailable");
      await sql("update leads set assigned_to=$1 where id=$2", [owner, lead]);
      const identityRef = { reference: (await run()).choices[0].reference };
      await sql("update campaign_private_people set display_name=null where member_id=$1", [m]);
      expect((await run()).status).toBe("unavailable");
      await sql(
        "update campaign_private_people set display_name='Another person' where member_id=$1",
        [m],
      );
      expect((await run(identityRef)).status).toBe("unavailable");
      const current = (await run()).choices[0].reference;
      await sql(
        "update campaign_pilot_access set expires_at=now()-interval '1 second' where profile_id=$1",
        [owner],
      );
      expect((await run({ reference: current })).status).toBe("unavailable");
      expect(await counts()).toEqual(before);
      expect(network).not.toHaveBeenCalled();
    } finally {
      network.mockRestore();
      await sql("delete from tasks where assigned_to=$1", [owner]);
      await sql("delete from sales_consultation_leads where member_id=$1", [m]);
      await sql("delete from leads where id=$1", [lead]);
      await sql("delete from campaign_members where id=$1", [m]);
      await sql("delete from campaigns where id=$1", [c]);
      await sql("delete from profiles where id=$1", [owner]);
      vi.stubEnv("CLIENTOPS_CALLBACK_PREVIEW", "false");
    }
  }, 45000);
  it("callback review lifetime follows its channel", async () => {
    useNativeOAuth();
    const client = "callback-client-uat";
    const settings = {
      CLIENTOPS_CALLBACK_CARD: "true",
      CLIENTOPS_CALLBACK_PREVIEW: "true",
      CLIENTOPS_CALLBACK_PILOT_OWNER: salesId,
      CLIENTOPS_CALLBACK_SAVES: "true",
      CLIENTOPS_CALLBACK_WRITE_CLIENT: client,
      CLIENTOPS_CALLBACK_REHEARSAL_CLIENT: "ab".repeat(32),
      CLIENTOPS_CALLBACK_CONNECT: "true",
      CLIENTOPS_CALLBACK_REHEARSAL_KEY: "bc".repeat(32),
      CLIENTOPS_CALLBACK_SAVE_KEY: "dd".repeat(32),
      CLIENTOPS_CALLBACK_CLICK_VERIFIED: "card",
    };
    const previous = Object.keys(settings).map((key) => [key, process.env[key]] as const);
    for (const [key, value] of Object.entries(settings)) vi.stubEnv(key, value);
    onTestFinished(() => {
      for (const [key, value] of previous) vi.stubEnv(key, value);
    });

    const { issueReview } = await import("@/server/commands/callback-review.server");
    const { readCallback } = await import("../../native-ops/callback-preview.server");
    const { callbackCode } = await import("../../native-ops/callback-code.server");
    const preview = await readCallback(
      sales,
      { briefing_reference: refFor(salesId, "consultation:" + campaignId) },
      db() as unknown as Queryable,
    );
    expect(preview.status).toBe("choose");
    if (preview.status !== "choose") throw new Error("Callback selection unavailable");
    const choice = preview.choices.find(
      (item) => item.code === callbackCode(salesId, sessionId, memberId),
    );
    expect(choice).toBeDefined();
    const selection = { reference: choice!.reference, due_date: "2099-04-20" };
    const grant = {
      clientId: client,
      owner: salesId,
      resource: "https://clientops-uat-20260930.vercel.app/api/mcp-callbacks",
      expiresAt: Math.floor(Date.now() / 1000) + 2 * 60 * 60,
      binding: "c".repeat(64),
      check: async () => true,
    };
    const ctx: import("@/lib/mcp/tools.server").McpToolContext = {
      authorization: sales,
      session: sales.session,
      credential: { kind: "oauth", clientId: client },
      tokenName: "callback",
      scopes: ["read"],
      callbackGrant: grant,
      callbackUiVerified: true,
    };
    const checkLifetime = async (
      channel: "card" | "form",
      mode: "save" | "test",
      minSeconds: number,
      maxSeconds: number,
    ) => {
      const review = await issueReview(ctx, selection, channel);
      const { rows } = await db().query(
        "select state, mode, channel, extract(epoch from expires_at-clock_timestamp())::float8 as remaining from callback_reviews where id=$1",
        [review.id],
      );
      expect(rows[0]).toMatchObject({ state: "pending", mode, channel });
      expect.soft(rows[0].remaining).toBeGreaterThanOrEqual(minSeconds);
      expect.soft(rows[0].remaining).toBeLessThanOrEqual(maxSeconds);
    };

    await checkLifetime("card", "save", 59 * 60, 61 * 60);
    vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "false");
    await checkLifetime("card", "test", 4 * 60, 6 * 60);
    vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "true");
    vi.stubEnv("CLIENTOPS_CALLBACK_CLICK_VERIFIED", "form");
    await checkLifetime("form", "save", 40, 50);
    vi.stubEnv("CLIENTOPS_CALLBACK_CLICK_VERIFIED", "card");
    grant.expiresAt = Math.floor(Date.now() / 1000) + 10 * 60;
    await checkLifetime("card", "save", 9 * 60, 11 * 60);
  });

  async function callbackConnectionFixture() {
    const owner = randomUUID();
    const other = randomUUID();
    const auth = context(owner, "sales");
    const salesClient = "grok-uat";
    const grant = {
      clientId: "callback-client-uat",
      owner,
      resource: "https://clientops-uat-20260930.vercel.app/api/mcp-callbacks",
      expiresAt: Math.floor(Date.now() / 1000) + 7200,
      binding: "c".repeat(64),
      check: async () => true,
    };
    const settings = {
      CLIENTOPS_CALLBACK_CARD: "true",
      CLIENTOPS_CALLBACK_PREVIEW: "true",
      CLIENTOPS_CALLBACK_PILOT_OWNER: owner,
      CLIENTOPS_CALLBACK_SAVES: "true",
      CLIENTOPS_CALLBACK_WRITE_CLIENT: grant.clientId,
      CLIENTOPS_CALLBACK_REHEARSAL_CLIENT: createHash("sha256").update(salesClient).digest("hex"),
      CLIENTOPS_CALLBACK_CONNECT: "true",
      CLIENTOPS_CALLBACK_REHEARSAL_KEY: "bc".repeat(32),
      CLIENTOPS_CALLBACK_SAVE_KEY: "dd".repeat(32),
      CLIENTOPS_CALLBACK_CLICK_VERIFIED: "browser",
      CLIENTOPS_CALLBACK_HOST_PROMPT: "true",
      CLIENTOPS_CALLBACK_OUTCOMES: "true",
    };
    const previous = Object.keys(settings).map((key) => [key, process.env[key]] as const);
    for (const [key, value] of Object.entries(settings)) vi.stubEnv(key, value);
    const grants = await import("../callback-oauth.server");
    const consent = vi.spyOn(grants, "browserConsent").mockResolvedValue(grant.binding);
    const { browserReview } = await import("@/server/commands/callback-review.server");
    const { callbackCode } = await import("../../native-ops/callback-code.server");
    const sql = (s: string, values: unknown[]) => db().query(s, values);
    const actors = [owner, other];
    onTestFinished(async () => {
      consent.mockRestore();
      for (const [key, value] of previous) vi.stubEnv(key, value);
      await sql("delete from callback_task_links where actor_id=any($1)", [actors]);
      await sql("delete from callback_reviews where actor_id=any($1)", [actors]);
      await sql("delete from command_receipts where actor_id=any($1)", [actors]);
      await sql("delete from tasks where assigned_to=any($1)", [actors]);
      await sql("delete from campaign_members where follow_up_owner=any($1)", [actors]);
      await sql("delete from campaigns where owner=any($1)", [actors]);
      await sql("delete from profiles where id=any($1)", [actors]);
    });
    const seed = async (actor: string, names: string[]) => {
      const campaign = randomUUID();
      const session = randomUUID();
      await sql(
        "insert into profiles(id,name,email,status,role,timezone) values($1,'Callback Sales',$2,'active','sales','Asia/Hong_Kong')",
        [actor, actor + "@example.invalid"],
      );
      await sql("insert into campaign_pilot_access values($1,true,true,now()+interval '1 day')", [
        actor,
      ]);
      await sql("insert into campaigns(id,name,type,owner) values($1,'Call test','webinar',$2)", [
        campaign,
        actor,
      ]);
      await sql(
        "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$2,'June session',now()-interval '3 hours',now()-interval '2 hours','Asia/Hong_Kong')",
        [session, campaign],
      );
      const members = names.map(() => randomUUID());
      for (const [i, member] of members.entries()) {
        await sql(
          "insert into campaign_members(id,campaign_id,attendee_status,follow_up_owner,raw_phone) values($1,$2,'unknown',$3,'+85290000000')",
          [member, campaign, actor],
        );
        await sql(
          "insert into campaign_private_people(member_id,campaign_id,email,display_name) values($1,$2,$3,$4)",
          [member, campaign, member + "@example.invalid", names[i]],
        );
        await sql(
          "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation) values($1,$2,$3,'registered','attended',true)",
          [session, campaign, member],
        );
      }
      return { session, members };
    };
    const { session, members } = await seed(owner, ["Ada Guest", "Bea Guest"]);
    await seed(other, ["Cara Guest"]);
    const preview = (ctx: RequestAuthorization) =>
      rpc(
        ctx,
        "preview_consultation_callback",
        { campaign_name: "Call test" },
        "oauth",
        salesClient,
      );
    const choices = (await preview(auth)).choices;
    expect(choices).toHaveLength(2);
    const code = callbackCode(owner, session, members[0]);
    const choice = choices.find((item: { code: string }) => item.code === code);
    expect(choice).toMatchObject({ code: expect.stringMatching(/^CB-[0-9A-F]{10}$/) });
    const foreign = (await preview(context(other, "sales"))).choices;
    expect(foreign).toHaveLength(1);
    expect(foreign[0].reference).toMatch(/^[a-f0-9]{24}$/);

    const due_date = "2099-12-22";
    const requestMcp = async (
      connection: "callback" | "sales",
      method: string,
      params: unknown,
      sessionId?: string,
      actor = owner,
    ) => {
      const callback = connection === "callback";
      const clientId = callback ? grant.clientId : salesClient;
      const url = callback ? grant.resource : "https://clientops-uat-20260930.vercel.app/api/mcp";
      const request = new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-" + connection,
          accept: "application/json, text/event-stream",
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const response = await handleMcpRequest(request, {
        resolveToken: async () => null,
        resolveOAuthToken: async () => ({
          token: {
            profileId: actor,
            tokenName: connection,
            credential: { kind: "oauth", clientId },
            scopes: ["read"],
          },
          authorization: context(actor, "sales"),
          ...(callback ? { callbackGrant: { ...grant, owner: actor } } : {}),
        }),
        recordToolCall: async (row) => {
          receipts.push(row);
        },
      });
      expect(response.status).toBe(200);
      return response;
    };
    const review = async (reference: string, connection: "callback" | "sales") => {
      const response = await requestMcp(connection, "tools/call", {
        name: "review_consultation_callback",
        arguments: { reference, due_date },
      });
      const { result } = await response.json();
      return result;
    };
    const reviews = async () =>
      (
        await sql(
          "select id,actor_id,member_id,mode,state,expires_at from callback_reviews where actor_id=any($1)",
          [actors],
        )
      ).rows;
    const effects = async () =>
      (
        await sql(
          `select (select count(*)::int from tasks where assigned_to=any($1)) tasks,
                  (select count(*)::int from command_receipts where actor_id=any($1) and scope='campaign.selected.callbacks') receipts,
                  (select count(*)::int from callback_task_links where actor_id=any($1)) links`,
          [actors],
        )
      ).rows[0];

    return {
      owner,
      other,
      members,
      sql,
      choice,
      foreign,
      code,
      due_date,
      requestMcp,
      review,
      reviews,
      effects,
      browserReview,
    };
  }

  it("callback connection reads one saved receipt", async () => {
    useNativeOAuth();
    const {
      owner,
      other,
      sql,
      choice,
      code,
      due_date,
      requestMcp,
      review,
      reviews,
      effects,
      browserReview,
    } = await callbackConnectionFixture();
    const opened = await review(choice.reference, "callback");
    const review_id = new URL(opened.structuredContent.review_url).searchParams.get("id")!;
    const { receipt } = await browserReview(owner, review_id, "create");
    expect(receipt).toEqual(expect.any(String));
    const saved = await reviews();
    expect(saved).toHaveLength(1);
    expect(await effects()).toEqual({ tasks: 1, receipts: 1, links: 1 });

    const name = "get_callback_task_receipt";
    const read = async (actor = owner, args: Record<string, unknown> = { review_id }) => {
      const response = await requestMcp(
        "callback",
        "tools/call",
        { name, arguments: args },
        undefined,
        actor,
      );
      return (await response.json()).result;
    };
    const expected = { receipt, code, campaign: "Call test", session: "June session" };
    const first = await read();
    expect(first.isError, first.content[0].text).not.toBe(true);
    expect(JSON.parse(first.content[0].text)).toEqual({
      ...expected,
      due_date,
      task_status: "open",
    });
    for (const value of ["Ada Guest", "Bea Guest", "@example.invalid", "+85290000000"])
      expect(JSON.stringify(first)).not.toContain(value);

    await sql(
      "update tasks set due_date='2099-12-23',status='done' where id=(select task_id from callback_task_links where callback_review_id=$1)",
      [review_id],
    );
    await sql("update callback_reviews set consent_digest=$1 where id=$2", [
      "d".repeat(64),
      review_id,
    ]);
    const second = await read();
    expect(JSON.parse(second.content[0].text)).toEqual({
      ...expected,
      due_date: "2099-12-23",
      task_status: "done",
    });

    const sales = context(owner, "sales");
    expect((await rpc(sales)).map((tool: { name: string }) => tool.name)).not.toContain(name);
    expect(await rpc(sales, name, { review_id })).toEqual({ error: true });
    expect((await read(owner, { review_id: receipt })).isError).toBe(true);
    expect((await read(owner, { review_id, receipt_id: receipt })).isError).toBe(true);

    // Give the other salesperson a valid callback connection so ownership is checked at read time.
    vi.stubEnv("CLIENTOPS_CALLBACK_PILOT_OWNER", other);
    const denied = await read(other);
    expect(denied.isError).toBe(true);
    expect(JSON.parse(denied.content[0].text)).toMatchObject({
      status: "unavailable",
      saved: false,
    });
    expect(await reviews()).toEqual(saved);
    expect(await effects()).toEqual({ tasks: 1, receipts: 1, links: 1 });
  }, 60000);

  it("callback connection rechecks one salesperson reference", async () => {
    useNativeOAuth();
    const {
      owner,
      members,
      sql,
      choice,
      foreign,
      code,
      due_date,
      requestMcp,
      review,
      reviews,
      effects,
      browserReview,
    } = await callbackConnectionFixture();
    const result = await review(choice.reference, "callback");
    expect(result.isError, result.content[0].text).not.toBe(true);
    const message = JSON.parse(result.content[0].text);
    expect(message).toMatchObject({
      status: "awaiting_browser",
      saved: false,
      code,
      campaign: "Call test",
      session: "June session",
      session_date: choice.session_date,
      due_date,
      review_url: expect.stringMatching(
        /^https:\/\/clientops-uat-20260930\.vercel\.app\/api\/callback-review\?id=[0-9a-f-]{36}$/,
      ),
    });
    expect(result.structuredContent).toEqual(message);
    for (const value of ["Ada Guest", "Bea Guest", "@example.invalid", "+85290000000"])
      expect(JSON.stringify(result)).not.toContain(value);
    const id = new URL(message.review_url).searchParams.get("id")!;
    const pending = await reviews();
    expect(pending).toMatchObject([
      { id, actor_id: owner, member_id: members[0], mode: "save", state: "pending" },
    ]);
    expect(message.expires).toBe(new Date(pending[0].expires_at).getTime());
    expect(message.expires - Date.now()).toBeGreaterThan(59 * 60_000);
    expect(message.expires - Date.now()).toBeLessThanOrEqual(61 * 60_000);

    const refused = await review(foreign[0].reference, "callback");
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content[0].text)).toMatchObject({
      status: "unavailable",
      saved: false,
    });
    expect(await reviews()).toEqual(pending);
    const salesReview = await review(choice.reference, "sales");
    expect(JSON.parse(salesReview.content[0].text)).toEqual({
      status: "use_callback_connection",
      saved: false,
      message:
        "Use the ClientOps callback connection at https://clientops-uat-20260930.vercel.app/api/mcp-callbacks. Nothing was created.",
    });
    expect(salesReview._meta).toBeUndefined();
    expect(await reviews()).toEqual(pending);

    // A Sales host can retain a negotiated form session across a flag change.
    const formCapabilities = {
      protocolVersion: "2025-06-18",
      capabilities: { elicitation: { form: {} } },
    };
    vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "false");
    const init = await requestMcp("sales", "initialize", formCapabilities);
    const sessionId = init.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "true");
    const blocked = await requestMcp("sales", "initialize", formCapabilities);
    expect.soft(blocked.headers.has("mcp-session-id")).toBe(false);
    const form = await requestMcp(
      "sales",
      "tools/call",
      {
        name: "request_callback_confirmation",
        arguments: { reference: choice.reference, due_date },
      },
      sessionId!,
    );
    if (form.headers.get("content-type")?.includes("text/event-stream")) await form.body?.cancel();
    expect(await reviews()).toEqual(pending);
    expect(form.headers.get("content-type")).toContain("application/json");
    const denied = await form.json();
    expect(denied.error ?? denied.result?.isError).toBeTruthy();
    expect(await effects()).toEqual({ tasks: 0, receipts: 0, links: 0 });

    const saved = await browserReview(owner, id, "create");
    expect(saved.receipt).toEqual(expect.any(String));
    expect((await browserReview(owner, id, "create")).receipt).toBe(saved.receipt);
    expect(await effects()).toEqual({ tasks: 1, receipts: 1, links: 1 });
    expect(
      (
        await sql(
          "select member_id,creation_receipt_id from callback_task_links where actor_id=$1 and callback_review_id=$2",
          [owner, id],
        )
      ).rows,
    ).toEqual([{ member_id: members[0], creation_receipt_id: saved.receipt }]);
  }, 60000);

  it.each([
    "browser callback review shows one person and replays one task",
    "saved callback receipt survives a callback reconnect",
  ])(
    "%s",
    async (name) => {
      const previousEnv = new Map([
        ["CLIENTOPS_CALLBACK_CARD", process.env.CLIENTOPS_CALLBACK_CARD],
        ["CLIENTOPS_CALLBACK_PREVIEW", process.env.CLIENTOPS_CALLBACK_PREVIEW],
        ["CLIENTOPS_CALLBACK_PILOT_OWNER", process.env.CLIENTOPS_CALLBACK_PILOT_OWNER],
        ["CLIENTOPS_CALLBACK_SAVES", process.env.CLIENTOPS_CALLBACK_SAVES],
        ["CLIENTOPS_CALLBACK_WRITE_CLIENT", process.env.CLIENTOPS_CALLBACK_WRITE_CLIENT],
        ["CLIENTOPS_CALLBACK_REHEARSAL_CLIENT", process.env.CLIENTOPS_CALLBACK_REHEARSAL_CLIENT],
        ["CLIENTOPS_CALLBACK_CONNECT", process.env.CLIENTOPS_CALLBACK_CONNECT],
        ["CLIENTOPS_CALLBACK_REHEARSAL_KEY", process.env.CLIENTOPS_CALLBACK_REHEARSAL_KEY],
        ["CLIENTOPS_CALLBACK_SAVE_KEY", process.env.CLIENTOPS_CALLBACK_SAVE_KEY],
        ["CLIENTOPS_CALLBACK_CLICK_VERIFIED", process.env.CLIENTOPS_CALLBACK_CLICK_VERIFIED],
        ["CLIENTOPS_CALLBACK_HOST_PROMPT", process.env.CLIENTOPS_CALLBACK_HOST_PROMPT],
        ["CLIENTOPS_CALLBACK_OUTCOMES", process.env.CLIENTOPS_CALLBACK_OUTCOMES],
        ["CLIENTOPS_SALES_ACTIONS", process.env.CLIENTOPS_SALES_ACTIONS],
        ["CLIENTOPS_LEAD_DRAFTS", process.env.CLIENTOPS_LEAD_DRAFTS],
        ["CLIENTOPS_LEAD_DRAFT_OWNER", process.env.CLIENTOPS_LEAD_DRAFT_OWNER],
        ["CLIENTOPS_LEAD_DRAFT_CLIENT", process.env.CLIENTOPS_LEAD_DRAFT_CLIENT],
        ["CLIENTOPS_LEAD_DRAFT_KEY", process.env.CLIENTOPS_LEAD_DRAFT_KEY],
        ["NEON_AUTH_URL", process.env.NEON_AUTH_URL],
        ["CLIENTOPS_CALLBACK_ISSUER_PIN", process.env.CLIENTOPS_CALLBACK_ISSUER_PIN],
        ["CLIENTOPS_CALLBACK_BRANCH_PIN", process.env.CLIENTOPS_CALLBACK_BRANCH_PIN],
        ["CLIENTOPS_CALLBACK_ENDPOINT_PIN", process.env.CLIENTOPS_CALLBACK_ENDPOINT_PIN],
      ] as const);
      useNativeOAuth();
      const actor = randomUUID(),
        second = randomUUID(),
        duplicate = randomUUID(),
        campaign = randomUUID(),
        member = randomUUID(),
        session = randomUUID();
      const auth = context(actor, "sales");
      const client = "callback-client-uat";
      vi.stubEnv("CLIENTOPS_CALLBACK_CARD", "true");
      vi.stubEnv("CLIENTOPS_CALLBACK_PREVIEW", "true");
      vi.stubEnv("CLIENTOPS_CALLBACK_PILOT_OWNER", actor);
      vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "true");
      vi.stubEnv("CLIENTOPS_CALLBACK_WRITE_CLIENT", client);
      vi.stubEnv("CLIENTOPS_CALLBACK_REHEARSAL_CLIENT", "ab".repeat(32));
      vi.stubEnv("CLIENTOPS_CALLBACK_CONNECT", "true");
      vi.stubEnv("CLIENTOPS_CALLBACK_REHEARSAL_KEY", "bc".repeat(32));
      vi.stubEnv("CLIENTOPS_CALLBACK_SAVE_KEY", "dd".repeat(32));
      vi.stubEnv("CLIENTOPS_CALLBACK_CLICK_VERIFIED", "browser");
      const resource = "https://clientops-uat-20260930.vercel.app/api/mcp-callbacks";
      const grant = {
        clientId: client,
        owner: actor,
        resource,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        binding: "c".repeat(64),
        check: async () => true,
      };
      const { McpRateLimiter } = await import("../protocol.server");
      const rateLimiter = new McpRateLimiter({ max: 100 });
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const req = new Request(resource, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer test-grant",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: name ? "tools/call" : "tools/list",
            params: name ? { name, arguments: args } : {},
          }),
        });
        const res = await handleMcpRequest(req, {
          rateLimiter,
          resolveToken: async () => null,
          resolveOAuthToken: async () => ({
            token: {
              profileId: actor,
              tokenName: "callback",
              credential: { kind: "oauth", clientId: client },
              scopes: ["read"],
            },
            authorization: auth,
            callbackGrant: grant,
          }),
          recordToolCall: async (row) => {
            receipts.push(row);
          },
        });
        expect(res.status).not.toBe(429);
        const data = await res.json();
        return data.result ?? { isError: true };
      };
      vi.stubEnv("CLIENTOPS_CALLBACK_HOST_PROMPT", "true");
      vi.stubEnv("CLIENTOPS_CALLBACK_OUTCOMES", "true");
      vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
      vi.stubEnv("CLIENTOPS_LEAD_DRAFTS", "true");
      vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", actor);
      vi.stubEnv(
        "CLIENTOPS_LEAD_DRAFT_CLIENT",
        createHash("sha256").update("grok-uat").digest("hex"),
      );
      vi.stubEnv("CLIENTOPS_LEAD_DRAFT_KEY", "cd".repeat(32));
      vi.stubEnv("NEON_AUTH_URL", "https://uat.neon.tech/clientops_uat/auth");
      vi.stubEnv("CLIENTOPS_CALLBACK_ISSUER_PIN", "https://uat.neon.tech/clientops_uat/auth");
      vi.stubEnv("CLIENTOPS_CALLBACK_BRANCH_PIN", "br-local");
      vi.stubEnv("CLIENTOPS_CALLBACK_ENDPOINT_PIN", "ep-local");
      const sql = (s: string, values: unknown[] = []) => db().query(s, values);
      const { browserReview } = await import("@/server/commands/callback-review.server");
      const grants = await import("../callback-oauth.server");
      const consent = vi.spyOn(grants, "browserConsent").mockResolvedValue(grant.binding);
      const leadAccess = await import("../lead-draft-access.server");
      const salesConsent = vi.spyOn(leadAccess, "leadConsent").mockResolvedValue("a".repeat(64));
      const { callbackCode } = await import("../../native-ops/callback-code.server");
      const { consultations } = await import("../../native-ops/briefing-inbox.server");
      const day = {
        date: "2026-12-18",
        since: "2026-12-17",
        zone: "Asia/Hong_Kong",
        now: "2026-12-18T06:00:00Z",
      };
      const effects = async () =>
        (
          await sql(
            "select (select count(*)::int from tasks where assigned_to=$1) tasks, (select count(*)::int from command_receipts where actor_id=$1 and scope='campaign.selected.callbacks') receipts, (select count(*)::int from callback_task_links where actor_id=$1) links, (select count(*)::int from callback_outcomes) outcomes, (select count(*)::int from leads) leads, (select count(*)::int from quotes) quotes, (select count(*)::int from human_approvals) approvals, (select count(*)::int from native_ops_jobs) jobs",
            [actor],
          )
        ).rows[0];
      const addMember = async (id: string, name: string, email: string, eligible = true) => {
        await sql(
          "insert into campaign_members(id,campaign_id,attendee_status,follow_up_owner,raw_phone) values($1,$2,'unknown',$3,'+85290000000')",
          [id, campaign, actor],
        );
        await sql(
          "insert into campaign_private_people(member_id,campaign_id,email,display_name) values($1,$2,$3,$4)",
          [id, campaign, email, name],
        );
        if (eligible)
          await sql(
            "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation) values($1,$2,$3,'registered','attended',true)",
            [session, campaign, id],
          );
      };
      const today = localDay(new Date(), "Asia/Hong_Kong");
      const future = addLocalDays(today, 7);
      const open = async (id: string, name: string, email: string, due = today) => {
        const briefing = await rpc(auth, "get_daily_sales_briefing", { view: "actions" });
        const action = briefing.items.find(
          (item: { reference: string }) =>
            item.reference === refFor(actor, "consultation:" + campaign),
        );
        expect(action).toBeDefined();
        const preview = await call("preview_consultation_callback", {
          briefing_reference: action.reference,
        });
        const choices = JSON.parse(preview.content[0].text).choices;
        const choice = choices.find(
          (item: { code: string }) => item.code === callbackCode(actor, session, id),
        );
        expect(choice).toBeDefined();
        const review = await call("review_consultation_callback", {
          reference: choice.reference,
          due_date: due,
        });
        const message = JSON.parse(review.content[0].text);
        expect(message).toMatchObject({ status: "awaiting_browser", saved: false });
        for (const response of [preview, review]) {
          expect(JSON.stringify(response)).not.toContain(name);
          expect(JSON.stringify(response)).not.toContain(email);
          expect(JSON.stringify(response)).not.toContain("+85290000000");
        }
        const reviewId = new URL(message.review_url).searchParams.get("id")!;
        const { rows } = await sql("select expires_at from callback_reviews where id=$1", [
          reviewId,
        ]);
        const expires = new Date(rows[0].expires_at).getTime();
        const remaining = expires - Date.now();
        if (grant.expiresAt * 1000 > Date.now() + 60 * 60_000) {
          expect(remaining).toBeGreaterThan(59 * 60_000);
          expect(remaining).toBeLessThanOrEqual(61 * 60_000);
        } else {
          expect(expires).toBe(grant.expiresAt * 1000);
        }
        expect.soft(message.expires).toBe(expires);
        expect.soft(review.structuredContent.expires).toBe(expires);
        expect.soft(message.message).toContain(new Date(expires).toISOString());
        expect.soft(message.message).not.toMatch(/five minutes/i);
        return reviewId;
      };
      const runBrowserReview = (id: string, action?: "create") => browserReview(actor, id, action);
      try {
        await sql(
          "insert into profiles(id,name,email,status,role,timezone) values($1,'Callback Sales',$2,'active','sales','Asia/Hong_Kong')",
          [actor, actor + "@example.invalid"],
        );
        await sql(
          "insert into campaign_pilot_access values($1,true,true,now()+interval '2 days')",
          [actor],
        );
        await sql("insert into campaigns(id,name,type,owner) values($1,'Call test','webinar',$2)", [
          campaign,
          actor,
        ]);
        await sql(
          "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$2,'June session',now()-interval '3 hours',now()-interval '2 hours','Asia/Hong_Kong')",
          [session, campaign],
        );
        await addMember(member, "  Ada <Guest>  ", "ada@example.com");
        await addMember(second, "Bea Guest", "bea@example.com");
        expect(await consultations(auth, day, db() as unknown as Queryable)).toMatchObject([
          { reason: "2 consultation requests awaiting follow-up" },
        ]);
        const before = await effects();
        grant.expiresAt = Math.floor(Date.now() / 1000) + 2 * 60 * 60;
        const first = await open(member, "Ada <Guest>", "ada@example.com", future);
        grant.expiresAt = Math.floor(Date.now() / 1000) + 10 * 60;
        expect
          .soft((await runBrowserReview(first)).fields)
          .toMatchObject({ person: "Ada <Guest>" });
        const saved = await runBrowserReview(first, "create");
        expect(saved.receipt).toEqual(expect.any(String));
        expect((await runBrowserReview(first, "create")).receipt).toBe(saved.receipt);
        const after = { ...before, tasks: 1, receipts: 1, links: 1 };
        expect(await effects()).toEqual(after);
        expect(
          (await sql("select member_id from callback_task_links where actor_id=$1", [actor])).rows,
        ).toEqual([{ member_id: member }]);
        if (name === "saved callback receipt survives a callback reconnect") {
          const changedBinding = "b".repeat(64);
          await sql("update callback_reviews set consent_digest=$1 where id=$2", [
            changedBinding,
            first,
          ]);
          expect((await runBrowserReview(first)).receipt).toBe(saved.receipt);
          expect(await effects()).toEqual(after);
          expect((await runBrowserReview(first)).receipt).toBe(saved.receipt);
          expect(await effects()).toEqual(after);
          expect(
            (await sql("select consent_digest from callback_reviews where id=$1", [first])).rows,
          ).toEqual([{ consent_digest: changedBinding }]);

          const pending = await open(second, "Bea Guest", "bea@example.com");
          await sql("update callback_reviews set consent_digest=$1 where id=$2", [
            changedBinding,
            pending,
          ]);
          await expect(runBrowserReview(pending, "create")).rejects.toThrow();
          expect(await effects()).toEqual(after);
          return;
        }
        expect(await consultations(auth, day, db() as unknown as Queryable)).toMatchObject([
          { reason: "1 consultation request awaiting follow-up" },
        ]);
        const actions = async () =>
          (await rpc(auth, "get_daily_sales_briefing", { view: "actions" })).items;
        const futureAction = {
          kind: "task",
          title: expect.stringMatching(/^Consultation callback/),
          due: future,
          urgency: "upcoming",
          why_now: "Upcoming on " + future,
          reason: expect.not.stringMatching(/today|overdue/i),
        };
        expect
          .soft(await actions())
          .toEqual(expect.arrayContaining([expect.objectContaining(futureAction)]));
        const refused = async (id: string) => {
          await expect(runBrowserReview(id)).rejects.toThrow();
          await expect(runBrowserReview(id, "create")).rejects.toThrow();
          expect(await effects()).toEqual(after);
        };
        const { reviewDisplayName } = await import("@/server/commands/callback-review.server");
        const privateReview = await open(second, "Bea Guest", "bea@example.com");
        for (const name of [
          " ",
          "Bea bea@example.com",
          "Bea 91234567",
          "Bea +852 9123-4567",
          "Bea +852 ٩١٢٣-٤٥٦٧",
          "Bea +1 (415) 555.0123",
          "Bea ９１２３－４５６７",
        ]) {
          await sql("update campaign_private_people set display_name=$1 where member_id=$2", [
            name,
            second,
          ]);
          const fresh = await call("preview_consultation_callback", { campaign_name: "Call test" });
          expect.soft(JSON.parse(fresh.content[0].text).status, name).toBe("unavailable");
          expect
            .soft(await reviewDisplayName(db() as unknown as Queryable, actor, campaign, second))
            .toBeNull();
          await refused(privateReview);
        }
        await sql(
          "update campaign_private_people set display_name='Bea Guest' where member_id=$1",
          [second],
        );
        const ambiguous = await open(second, "Bea Guest", "bea@example.com");
        await addMember(duplicate, "  BEA   GUEST ", "duplicate@example.com", false);
        await refused(ambiguous);
        await sql("delete from campaign_members where id=$1", [duplicate]);
        const unresolved = await open(second, "Bea Guest", "bea@example.com");
        expect
          .soft((await runBrowserReview(unresolved)).fields)
          .toMatchObject({ person: "Bea Guest" });
        await sql("update campaign_participation set unresolved=true where member_id=$1", [second]);
        await expect(runBrowserReview(unresolved, "create")).rejects.toThrow();
        expect(await effects()).toEqual(after);

        await sql("update campaign_participation set unresolved=false where member_id=$1", [
          second,
        ]);
        const current = await open(second, "Bea Guest", "bea@example.com");
        await runBrowserReview(current, "create");
        expect(await effects()).toEqual({ ...after, tasks: 2, receipts: 2, links: 2 });
        await sql(
          "insert into tasks(title,assigned_to,due_date,status) values('Other task',$1,$2,'open')",
          [actor, future],
        );
        expect(await actions()).toMatchObject([
          {
            kind: "task",
            title: expect.stringMatching(/^Consultation callback/),
            due: today,
            urgency: "due_now",
            why_now: "Due today",
          },
          futureAction,
        ]);
      } finally {
        salesConsent.mockRestore();
        consent.mockRestore();
        await sql("delete from callback_task_links where actor_id=$1", [actor]);
        await sql("delete from callback_reviews where actor_id=$1", [actor]);
        await sql("delete from command_receipts where actor_id=$1", [actor]);
        await sql("delete from tasks where assigned_to=$1", [actor]);
        await sql("delete from campaign_members where campaign_id=$1", [campaign]);
        await sql("delete from campaigns where id=$1", [campaign]);
        await sql("delete from profiles where id=$1", [actor]);
        for (const [key, value] of previousEnv) vi.stubEnv(key, value);
      }
    },
    60000,
  );
  it("confirmed callback requires the separate grant, one current card and one transaction receipt", async () => {
    useNativeOAuth();
    const actor = randomUUID(),
      other = randomUUID(),
      campaign = randomUUID(),
      member = randomUUID(),
      session = randomUUID();
    const auth = context(actor, "sales");
    const client = "callback-client-uat";
    vi.stubEnv("CLIENTOPS_CALLBACK_CARD", "true");
    vi.stubEnv("CLIENTOPS_CALLBACK_PREVIEW", "true");
    vi.stubEnv("CLIENTOPS_CALLBACK_PILOT_OWNER", actor);
    vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "true");
    vi.stubEnv("CLIENTOPS_CALLBACK_WRITE_CLIENT", client);
    vi.stubEnv("CLIENTOPS_CALLBACK_REHEARSAL_CLIENT", "ab".repeat(32));
    vi.stubEnv("CLIENTOPS_CALLBACK_CONNECT", "true");
    vi.stubEnv("CLIENTOPS_CALLBACK_REHEARSAL_KEY", "bc".repeat(32));
    vi.stubEnv("CLIENTOPS_CALLBACK_SAVE_KEY", "dd".repeat(32));
    vi.stubEnv("CLIENTOPS_CALLBACK_CLICK_VERIFIED", "card");
    const resource = "https://clientops-uat-20260930.vercel.app/api/mcp-callbacks";
    let active = true;
    const grant = {
      clientId: client,
      owner: actor,
      resource,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      binding: "c".repeat(64),
      check: async () => active,
    };
    // This combined integration matrix exercises more than 60 separate requests in a
    // few seconds. Give it a test-only limiter. Production quotas are tested in protocol.test.
    const { McpRateLimiter } = await import("../protocol.server");
    const rateLimiter = new McpRateLimiter({ max: 100 });
    let appSession = "";
    const call = async (name: string, args: Record<string, unknown> = {}, granted = true) => {
      const req = new Request(resource, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-grant",
          ...(appSession ? { "mcp-session-id": appSession } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: name ? "tools/call" : "tools/list",
          params: name ? { name, arguments: args } : {},
        }),
      });
      const res = await handleMcpRequest(req, {
        rateLimiter,
        resolveToken: async () => null,
        resolveOAuthToken: async () => ({
          token: {
            profileId: actor,
            tokenName: "callback",
            credential: { kind: "oauth", clientId: client },
            scopes: ["read"],
          },
          authorization: auth,
          ...(granted ? { callbackGrant: grant } : {}),
        }),
        recordToolCall: async (row) => {
          receipts.push(row);
        },
      });
      expect(res.status).not.toBe(429);
      const data = await res.json();
      return data.result ?? { isError: true };
    };
    const select = async () =>
      JSON.parse(
        (await call("preview_consultation_callback", { campaign_name: "Call test" })).content[0]
          .text,
      );
    const open = async () => {
      const selection = await select();
      const data = { reference: selection.choices[0].reference, due_date: "2099-04-20" };
      const review = await call("review_consultation_callback", data);
      expect(review._meta?.callback?.mode).toBe("save");
      const handle = review._meta.callback.handle as string;
      expect(JSON.stringify(review.content)).not.toContain(handle);
      return handle;
    };
    const click = (handle: string, action = "confirm", granted = true) =>
      call("callback_card_action", { handle, action }, granted);
    const sql = (s: string, values: unknown[] = []) => db().query(s, values);
    const effects = async () =>
      (
        await sql(
          "select (select count(*)::int from tasks where assigned_to=$1) tasks,(select count(*)::int from command_receipts where actor_id=$1) receipts",
          [actor],
        )
      ).rows[0];
    try {
      for (const who of [actor, other])
        await sql(
          "insert into profiles(id,name,email,status,role,timezone)values($1,'Callback Sales',$2,'active','sales','Asia/Hong_Kong')",
          [who, who + "@example.invalid"],
        );
      await sql("insert into campaign_pilot_access values($1,true,true,now()+interval '2 days')", [
        actor,
      ]);
      await sql("insert into campaigns(id,name,type,owner)values($1,'Call test','webinar',$2)", [
        campaign,
        actor,
      ]);
      await sql(
        "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone)values($1,$2,'June session',now()-interval '3 hours',now()-interval '2 hours','Asia/Hong_Kong')",
        [session, campaign],
      );
      await sql(
        "insert into campaign_members(id,campaign_id,attendee_status,follow_up_owner)values($1,$2,'unknown',$3)",
        [member, campaign, actor],
      );
      await sql(
        "insert into campaign_private_people(member_id,campaign_id,email,display_name)values($1,$2,'call@example.invalid','Private participant')",
        [member, campaign],
      );
      await sql(
        "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation)values($1,$2,$3,'registered','attended',true)",
        [session, campaign, member],
      );
      vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "false");
      vi.stubEnv("CLIENTOPS_CALLBACK_CLICK_VERIFIED", "false");
      vi.stubEnv("CLIENTOPS_CALLBACK_HOST_PROMPT", "true");
      const host = async (body: unknown, sessionId?: string) => {
        const req = new Request(resource, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: "Bearer test-grant",
            ...(sessionId ? { "mcp-session-id": sessionId } : {}),
          },
          body: JSON.stringify(body),
        });
        return handleMcpRequest(req, {
          rateLimiter,
          resolveToken: async () => null,
          resolveOAuthToken: async () => ({
            token: {
              credential: { kind: "oauth", clientId: client },
              profileId: actor,
              tokenName: "callback",
              scopes: ["read"],
            },
            authorization: auth,
            callbackGrant: grant,
          }),
          recordToolCall: async (r) => {
            receipts.push(r);
          },
        });
      };
      expect
        .soft(
          (await call("")).tools.map((t: { name: string }) => t.name),
          "unnegotiated host",
        )
        .not.toContain("callback_card_action");
      const uiInit = await host({
        id: 12,
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {
            extensions: {
              "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
            },
          },
        },
      });
      appSession = uiInit.headers.get("mcp-session-id") ?? "";
      const advertised = (await call("")).tools;
      const reviewUri = advertised.find(
        (t: { name: string }) => t.name === "review_consultation_callback",
      )._meta.ui.resourceUri;
      const visible = advertised.map((t: { name: string }) => t.name);
      expect(visible.sort()).toEqual(
        [
          "whoami",
          "preview_consultation_callback",
          "review_consultation_callback",
          "request_callback_confirmation",
          "callback_card_action",
        ].sort(),
      );
      // A Grok card and its private click can reach different serverless workers.
      const rehearsal = (
        await call("review_consultation_callback", {
          reference: (await select()).choices[0].reference,
          due_date: "2099-04-20",
        })
      )._meta.callback;
      expect(rehearsal.mode).toBe("test");
      const reviews = async () =>
        (
          await sql(
            "select state,receipt_id from callback_reviews where actor_id=$1 and mode='test' and channel='card'",
            [actor],
          )
        ).rows;
      expect(await reviews()).toEqual([{ state: "pending", receipt_id: null }]);
      const previousSession = appSession;
      appSession = "";
      expect((await click(rehearsal.handle)).isError).toBe(true);
      expect(await reviews()).toEqual([{ state: "pending", receipt_id: null }]);
      const receiveFrame = async (expectProof = true) => {
        const data = await host({
          id: 20,
          jsonrpc: "2.0",
          method: "resources/read",
          params: { uri: reviewUri },
        });
        const page = (await data.json()).result.contents[0].text as string;
        const marker = page.match(/<meta name="callback-frame" content="([a-f0-9.]+)">/)?.[1];
        if (expectProof) expect(marker).toBeTruthy();
        else expect.soft(marker).toBeUndefined();
        return marker!;
      };
      const pressViaFrame = (handle: string, frame: string) =>
        call("callback_card_action", { handle, action: "confirm", frame });
      const testProof = await receiveFrame();
      expect(JSON.stringify(rehearsal)).not.toContain(testProof);
      expect((await pressViaFrame(rehearsal.handle, testProof + "a")).isError).toBe(true);
      const priorGrant = grant.binding;
      grant.binding = "d".repeat(64);
      expect((await pressViaFrame(rehearsal.handle, testProof)).isError).toBe(true);
      grant.binding = priorGrant;
      expect(await reviews()).toEqual([{ state: "pending", receipt_id: null }]);
      vi.stubEnv("CLIENTOPS_CALLBACK_HOST_PROMPT", "false");
      await receiveFrame(false);
      expect.soft((await pressViaFrame(rehearsal.handle, testProof)).isError).toBe(true);
      vi.stubEnv("CLIENTOPS_CALLBACK_HOST_PROMPT", "true");
      const confirmedViaFrame = await pressViaFrame(rehearsal.handle, testProof);
      expect(confirmedViaFrame.isError).not.toBe(true);
      expect(JSON.parse(confirmedViaFrame.content[0].text)).toMatchObject({
        saved: false,
        status: "tested",
      });
      expect((await pressViaFrame(rehearsal.handle, testProof)).isError).toBe(true);
      expect(JSON.stringify(receipts)).not.toContain(testProof);
      expect(await effects()).toEqual({ tasks: 0, receipts: 0 });
      const followUp = (
        await call("review_consultation_callback", {
          reference: (await select()).choices[0].reference,
          due_date: "2099-04-20",
        })
      )._meta.callback;
      const nextUi = await host({
        id: 13,
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {
            extensions: {
              "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
            },
          },
        },
      });
      appSession = nextUi.headers.get("mcp-session-id") ?? "";
      expect(appSession).not.toEqual(previousSession);
      const tested = await click(followUp.handle);
      expect(JSON.parse(tested.content[0].text)).toMatchObject({ status: "tested", saved: false });
      expect(await reviews()).toEqual([
        { state: "tested", receipt_id: null },
        { state: "tested", receipt_id: null },
      ]);
      expect((await click(followUp.handle)).isError).toBe(true);
      expect(await effects()).toEqual({ tasks: 0, receipts: 0 });
      const webReview = await call("review_consultation_callback", {
        reference: (await select()).choices[0].reference,
        due_date: "2099-04-21",
      });
      const webLink = JSON.parse(webReview.content[0].text).review_url;
      expect(webLink).toMatch(
        /^https:\/\/clientops-uat-20260930\.vercel\.app\/api\/callback-review\?id=[a-f0-9-]{36}$/,
      );
      expect(webLink).not.toContain(webReview._meta.callback.handle);
      const { browserReview } = await import("@/server/commands/callback-review.server");
      const id = new URL(webLink).searchParams.get("id")!;
      const linkReview = (owner = actor, decision?: "confirm" | "cancel") =>
        browserReview(owner, id, decision);
      const grants = await import("../callback-oauth.server");
      const grantCheck = vi.spyOn(grants, "browserConsent").mockResolvedValue(grant.binding);
      try {
        expect((await linkReview()).fields?.due_date).toEqual("2099-04-21");
        await expect(linkReview(other)).rejects.toThrow();
        const permissions = await import("@/server/native-ops/workforce.server");
        const disabled = vi.spyOn(permissions, "canUseWorkforce").mockReturnValue(false);
        try {
          await expect(linkReview(actor, "confirm")).rejects.toThrow();
        } finally {
          disabled.mockRestore();
        }
        grantCheck.mockResolvedValueOnce(null);
        await expect(linkReview(actor, "confirm")).rejects.toThrow();
        vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "true");
        await expect(linkReview(actor, "confirm")).rejects.toThrow();
        vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "false");
        const pair = await Promise.allSettled([
          linkReview(actor, "confirm"),
          linkReview(actor, "confirm"),
        ]);
        expect(pair.filter((v) => v.status === "fulfilled")).toHaveLength(1);
        await expect(linkReview()).rejects.toThrow();
        expect((await click(webReview._meta.callback.handle)).isError).toBe(true);
        expect(await effects()).toEqual({ tasks: 0, receipts: 0 });
      } finally {
        grantCheck.mockRestore();
      }
      const init = await host({
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: { elicitation: { form: {} } } },
      });
      const sessionId = init.headers.get("mcp-session-id");
      expect(sessionId).toBeTruthy();
      const runForm = async (cancel = false, requestId = cancel ? 3 : 2) => {
        const reference = (await select()).choices[0].reference;
        const req = await host(
          {
            id: requestId,
            jsonrpc: "2.0",
            method: "tools/call",
            params: {
              name: "request_callback_confirmation",
              arguments: { reference, due_date: "2099-04-20" },
            },
          },
          sessionId!,
        );
        expect(req.headers.get("content-type")).toContain("text/event-stream");
        const stream = req.body!.getReader();
        const read = async () => {
          for (;;) {
            const r = await stream.read();
            if (r.done) throw Error("no result");
            const line = new TextDecoder()
              .decode(r.value)
              .split("\n")
              .find((l) => l.startsWith("data:"));
            if (line) return JSON.parse(line.slice(5));
          }
        };
        const event = await read();
        expect(event.method).toBe("elicitation/create");
        expect(event.params.message).toContain("2099-04-20");
        expect(JSON.stringify(event.params)).not.toContain("Private participant");
        const reply = {
          jsonrpc: "2.0",
          id: event.id,
          result: { action: "accept", content: { choice: "Confirm" } },
        };
        expect((await host(reply, sessionId + "bad")).status).not.toBe(202);
        if (cancel) {
          expect(
            (
              await host(
                { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } },
                sessionId!,
              )
            ).status,
          ).toBe(202);
          expect.soft((await host(reply, sessionId!)).status, "late approval").not.toBe(202);
        } else expect((await host(reply, sessionId!)).status).toBe(202);
        const final = await read();
        expect(final.id).toBe(requestId);
        expect(JSON.stringify(receipts)).not.toContain(event.id);
        return JSON.parse(final.result.content[0].text);
      };
      expect(await runForm()).toMatchObject({ status: "tested", saved: false });
      expect
        .soft(await runForm(true), "cancelled stream")
        .toMatchObject({ status: "cancelled", saved: false });
      expect(await effects()).toEqual({ tasks: 0, receipts: 0 });
      vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "true");
      vi.stubEnv("CLIENTOPS_CALLBACK_CLICK_VERIFIED", "card");
      const cancelled = await open();
      expect(JSON.parse((await click(cancelled, "cancel")).content[0].text)).toMatchObject({
        status: "cancelled",
        saved: false,
      });
      expect((await click(cancelled)).isError).toBe(true);
      const edited = await open();
      await click(edited, "edit");
      expect((await click(edited)).isError).toBe(true);
      const old = await open(),
        newer = await open();
      expect((await click(old)).isError).toBe(true);
      expect((await click(newer, "confirm", false)).isError).toBe(true);
      await sql(
        "update callback_reviews set expires_at=now()-interval '1 second' where actor_id=$1",
        [actor],
      );
      expect((await click(newer)).isError).toBe(true);
      const changed = await open();
      await sql(
        "update campaign_participation set evidence_version=evidence_version+1 where member_id=$1",
        [member],
      );
      expect((await click(changed)).isError).toBe(true);
      const moved = await open();
      await sql("update campaign_members set follow_up_owner=$1 where id=$2", [other, member]);
      expect((await click(moved)).isError).toBe(true);
      await sql("update campaign_members set follow_up_owner=$1 where id=$2", [actor, member]);
      const revoked = await open();
      active = false;
      expect((await click(revoked)).isError).toBe(true);
      active = true;
      expect
        .soft((await click(revoked)).isError, "restored grant must require a fresh preview")
        .toBe(true);
      expect(await effects()).toEqual({ tasks: 0, receipts: 0 });
      const paused = await open();
      vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "false");
      expect((await click(paused)).isError).toBe(true);
      vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "true");
      const valid = await open();
      const verifiedAppSession = appSession;
      appSession = "";
      expect((await click(valid)).isError).toBe(true);
      expect((await pressViaFrame(valid, testProof)).isError).toBe(true);
      await receiveFrame(false);
      const unsupported = await call("review_consultation_callback", {
        reference: (await select()).choices[0].reference,
        due_date: "2099-04-22",
      });
      expect(unsupported._meta?.callback?.mode).not.toBe("save");
      expect(await effects()).toEqual({ tasks: 0, receipts: 0 });
      appSession = verifiedAppSession;
      const result = await Promise.all([click(valid), click(valid)]);
      for (const r of result) expect(r.isError).not.toBe(true);
      const [first, retry] = result.map((r) => JSON.parse(r.content[0].text));
      expect(first).toMatchObject({ status: "saved", saved: true, receipt: expect.any(String) });
      expect(first).toEqual(retry);
      expect(await effects()).toEqual({ tasks: 1, receipts: 1 });
      expect(
        (
          await sql("select title,due_date::text as due,priority from tasks where assigned_to=$1", [
            actor,
          ])
        ).rows,
      ).toEqual([{ title: "Consultation · June session", due: "2099-04-20", priority: "medium" }]);
      expect(JSON.stringify(receipts)).not.toContain(valid);
      expect((await select()).status).toBe("unavailable");
      active = false;
      expect((await click(valid)).isError).toBe(true);
      active = true;
      // A second isolated member proves the negotiated form can save via its own channel.
      const second = randomUUID();
      try {
        await sql(
          "insert into campaign_members(id,campaign_id,attendee_status,follow_up_owner)values($1,$2,'unknown',$3)",
          [second, campaign, actor],
        );
        await sql(
          "insert into campaign_private_people(member_id,campaign_id,email,display_name)values($1,$2,'form@example.invalid','Form participant')",
          [second, campaign],
        );
        await sql(
          "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation)values($1,$2,$3,'registered','attended',true)",
          [session, campaign, second],
        );
        vi.stubEnv("CLIENTOPS_CALLBACK_CLICK_VERIFIED", "form");
        expect(await runForm(false, 4)).toMatchObject({
          status: "saved",
          saved: true,
          receipt: expect.any(String),
        });
        expect(await effects()).toEqual({ tasks: 2, receipts: 2 });
      } finally {
        await sql("delete from campaign_members where id=$1", [second]);
      }
      // Browser signing is separate from both the rehearsal and in-chat channels.
      const third = randomUUID();
      const consentMock = vi.spyOn(grants, "browserConsent").mockResolvedValue(grant.binding);
      try {
        await sql(
          "insert into campaign_members(id,campaign_id,attendee_status,follow_up_owner)values($1,$2,'unknown',$3)",
          [third, campaign, actor],
        );
        await sql(
          "insert into campaign_private_people(member_id,campaign_id,email,display_name)values($1,$2,'browser@example.invalid','Browser participant')",
          [third, campaign],
        );
        await sql(
          "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation)values($1,$2,$3,'registered','attended',true)",
          [session, campaign, third],
        );
        vi.stubEnv("CLIENTOPS_CALLBACK_CLICK_VERIFIED", "browser");
        const newLink = async () => {
          const data = await call("review_consultation_callback", {
            reference: (await select()).choices[0].reference,
            due_date: "2099-04-21",
          });
          const message = JSON.parse(data.content[0].text);
          expect(message).toMatchObject({
            status: "awaiting_browser",
            saved: false,
            review_url: expect.stringMatching(
              /^https:\/\/clientops-uat-20260930\.vercel\.app\/api\/callback-review\?id=/,
            ),
          });
          expect(data._meta?.callback).toBeUndefined();
          expect(JSON.stringify(data)).not.toContain("Browser participant");
          return new URL(message.review_url).searchParams.get("id")!;
        };
        const browser = await import("@/server/commands/callback-review.server");
        const use = (id: string, action?: "create" | "cancel") =>
          browser.browserReview(actor, id, action);
        const revoked = await newLink();
        await expect(use(id, "create")).rejects.toThrow();
        await expect(browser.browserReview(other, revoked, "create")).rejects.toThrow();
        consentMock.mockResolvedValueOnce(null);
        await expect(use(revoked, "create")).rejects.toThrow();
        expect((await click(revoked)).isError).toBe(true);
        const cancelled = await newLink();
        await expect(use(revoked, "create")).rejects.toThrow();
        await use(cancelled, "cancel");
        await expect(use(cancelled, "create")).rejects.toThrow();
        const expired = await newLink();
        await sql("update callback_reviews set expires_at=now()-interval '1 second' where id=$1", [
          expired,
        ]);
        await expect(use(expired, "create")).rejects.toThrow();
        appSession = "";
        const target = await newLink();
        await expect(browser.browserReview(actor, target, "receipt")).rejects.toThrow();
        expect((await use(target)).fields?.due_date).toBe("2099-04-21");
        vi.stubEnv("CLIENTOPS_CALLBACK_SAVE_KEY", "ce".repeat(32));
        await expect(use(target, "create")).rejects.toThrow();
        vi.stubEnv("CLIENTOPS_CALLBACK_SAVE_KEY", "dd".repeat(32));
        await expect(browser.browserReview(actor, target, "confirm")).rejects.toThrow();
        expect(await effects()).toEqual({ tasks: 2, receipts: 2 });
        const [created, duplicate] = await Promise.all([
          use(target, "create"),
          use(target, "create"),
        ]);
        expect(created.receipt).toEqual(expect.any(String));
        expect(duplicate.receipt).toEqual(created.receipt);
        expect((await use(target)).receipt).toBe(created.receipt);
        expect(await effects()).toEqual({ tasks: 3, receipts: 3 });
        const evidence = await sql(
          `select r.state,c.result->>'created' as created from callback_reviews r join command_receipts c on c.id=r.receipt_id and c.idempotency_key=r.id::text and c.actor_id=r.actor_id where r.id=$1 and c.scope='campaign.selected.callbacks'`,
          [target],
        );
        expect(evidence.rows).toEqual([{ state: "saved", created: "1" }]);
        // Once committed, the actor can still read the same receipt after the
        // pending approval deadline and deployment key have both changed.
        await sql("update callback_reviews set expires_at=now()-interval '1 second' where id=$1", [
          target,
        ]);
        expect((await use(target)).receipt).toBe(created.receipt);
        expect((await use(target, "create")).receipt).toBe(created.receipt);
        vi.stubEnv("CLIENTOPS_CALLBACK_SAVE_KEY", "ce".repeat(32));
        expect((await use(target)).receipt).toBe(created.receipt);
        expect((await use(target, "create")).receipt).toBe(created.receipt);
        expect((await browser.browserReview(actor, target, "receipt")).receipt).toBe(
          created.receipt,
        );
        await expect(browser.browserReview(other, target, "receipt")).rejects.toThrow();
        consentMock.mockResolvedValueOnce("b".repeat(64));
        expect((await use(target, "create")).receipt).toBe(created.receipt);
        expect(await effects()).toEqual({ tasks: 3, receipts: 3 });
        consentMock.mockResolvedValueOnce(null);
        await expect(use(target)).rejects.toThrow();
        await sql("update campaign_members set follow_up_owner=$2 where id=$1", [third, other]);
        await expect(use(target)).rejects.toThrow();
        await sql("update campaign_members set follow_up_owner=$2 where id=$1", [third, actor]);
        await sql("update command_receipts set idempotency_key='mismatch' where id=$1", [
          created.receipt,
        ]);
        await expect(use(target)).rejects.toThrow();
        expect(await effects()).toEqual({ tasks: 3, receipts: 3 });
      } finally {
        consentMock.mockRestore();
        await sql("delete from campaign_members where id=$1", [third]);
      }
    } finally {
      if ((await sql("select to_regclass('callback_reviews') as exists")).rows[0].exists)
        await sql("delete from callback_reviews where actor_id=$1", [actor]);
      await sql("delete from command_receipts where actor_id=$1", [actor]);
      await sql("delete from tasks where assigned_to=$1", [actor]);
      await sql("delete from campaign_members where id=$1", [member]);
      await sql("delete from campaigns where id=$1", [campaign]);
      await sql("delete from profiles where id=$1 or id=$2", [actor, other]);
      for (const key of [
        "CALLBACK_CARD",
        "CALLBACK_PREVIEW",
        "CALLBACK_SAVES",
        "CALLBACK_CLICK_VERIFIED",
      ])
        vi.stubEnv("CLIENTOPS_" + key, "false");
    }
  }, 60000);
  it("keeps lead drafts behind the signed-in browser, with one receipt and no active lead", async () => {
    useNativeOAuth();
    vi.stubEnv("CLIENTOPS_SALES_PILOT", "true");
    const actor = randomUUID(),
      other = randomUUID();
    const person = context(actor, "sales");
    const { createHash } = await import("node:crypto");
    const salesClient = createHash("sha256").update("grok-uat").digest("hex");
    const input = {
      company: "Example Studio",
      source: "email",
      enquiry: "Plan a private webinar",
      next_step: "Review the brief",
      contact_email: "pilot@example.invalid",
    };
    const request = "prepare_lead_draft",
      list = "list_my_lead_drafts";
    const query = (sql: string, values: unknown[] = [actor]) => db().query(sql, values);
    const counts = async () =>
      (
        await query(
          `select (select count(*)::int from leads where assigned_to=$1) live,(select count(*)::int from sales_lead_drafts where owner_id=$1) drafts,(select count(*)::int from command_receipts where actor_id=$1) receipts`,
        )
      ).rows[0];
    expect((await rpc(person)).map((t: { name: string }) => t.name)).not.toContain(request);
    const gate = await import("../lead-draft-access.server");
    const command = await import("@/server/commands/lead-draft.server");
    const consent = vi.spyOn(gate, "leadConsent").mockResolvedValue("a".repeat(64));
    const prepare = async (data: Record<string, unknown> = input) => {
      const r = await rpc(person, request, data);
      expect(r).toMatchObject({ status: "awaiting_browser", saved: false });
      expect(r.review_url).toMatch(
        /^https:\/\/clientops-uat-20260930\.vercel\.app\/api\/lead-draft-review\?id=[a-f0-9-]{36}$/,
      );
      expect(JSON.stringify(r)).not.toContain(input.contact_email);
      return new URL(r.review_url).searchParams.get("id")!;
    };
    try {
      await query(
        "insert into profiles(id,name,email,status,role,timezone)values($1,'Draft Pilot',$2,'active','sales','Asia/Hong_Kong')",
        [actor, actor + "@example.invalid"],
      );
      vi.stubEnv("CLIENTOPS_LEAD_DRAFTS", "true");
      vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", actor);
      vi.stubEnv("CLIENTOPS_LEAD_DRAFT_CLIENT", salesClient);
      vi.stubEnv("CLIENTOPS_LEAD_DRAFT_KEY", "cd".repeat(32));
      vi.stubEnv("NEON_AUTH_URL", "https://uat.neon.tech/clientops_uat/auth");
      vi.stubEnv("CLIENTOPS_CALLBACK_ISSUER_PIN", "https://uat.neon.tech/clientops_uat/auth");
      vi.stubEnv("CLIENTOPS_CALLBACK_BRANCH_PIN", "br-local");
      vi.stubEnv("CLIENTOPS_CALLBACK_ENDPOINT_PIN", "ep-local");
      const names = async (auth = person, kind: "personal" | "oauth" = "oauth") =>
        (await rpc(auth, undefined, undefined, kind)).map((t: { name: string }) => t.name);
      expect(await names()).toEqual(expect.arrayContaining([request, list]));
      expect(await names(context(other, "sales"))).not.toContain(request);
      expect(await names(person, "personal")).not.toContain(request);
      expect(await names(context(actor, "manager"))).not.toContain(request);
      vi.stubEnv("CLIENTOPS_LEAD_DRAFT_CLIENT", "e".repeat(64));
      expect(await names()).not.toContain(request);
      vi.stubEnv("CLIENTOPS_LEAD_DRAFT_CLIENT", salesClient);
      expect(await rpc(person, request, { ...input, assigned_to: other, confirm: true })).toEqual({
        error: true,
      });
      const abandoned = await prepare();
      expect((await command.reviewLeadDraft(actor, abandoned)).fields?.company).toBe(input.company);
      await command.reviewLeadDraft(actor, abandoned, "cancel");
      await expect(command.reviewLeadDraft(actor, abandoned, "save")).rejects.toThrow();
      const expired = await prepare();
      await query(
        "update sales_lead_reviews set expires_at=now()-interval '1 second' where id=$1",
        [expired],
      );
      await expect(command.reviewLeadDraft(actor, expired, "save")).rejects.toThrow();
      const old = await prepare(),
        id = await prepare();
      await expect(command.reviewLeadDraft(actor, old, "save")).rejects.toThrow();
      await expect(command.reviewLeadDraft(other, id, "save")).rejects.toThrow();
      consent.mockResolvedValueOnce("b".repeat(64));
      await expect(command.reviewLeadDraft(actor, id, "save")).rejects.toThrow();
      await expect(command.reviewLeadDraft(actor, id, "receipt")).rejects.toThrow();
      expect(await counts()).toEqual({ live: 0, drafts: 0, receipts: 0 });
      const preview = await command.reviewLeadDraft(actor, id);
      expect(preview.fields).toMatchObject(input);
      const [first, replay] = await Promise.all([
        command.reviewLeadDraft(actor, id, "save"),
        command.reviewLeadDraft(actor, id, "save"),
      ]);
      expect(first.receipt).toBeTruthy();
      expect(replay.receipt).toBe(first.receipt);
      expect(await counts()).toEqual({ live: 0, drafts: 1, receipts: 1 });
      expect(await rpc(person, request, { ...input, company: " EXAMPLE studio " })).toEqual({
        error: true,
      });
      expect(await rpc(person, request, { ...input, company: "Other Studio" })).toEqual({
        error: true,
      });
      const drafts = await rpc(person, list, {});
      expect(drafts.items).toEqual([
        expect.objectContaining({
          company: input.company,
          status: "draft",
          receipt: first.receipt,
        }),
      ]);
      expect(JSON.stringify(drafts)).not.toContain(input.contact_email);
      await query(
        "update sales_lead_reviews set expires_at=now()-interval '1 second' where id=$1",
        [id],
      );
      vi.stubEnv("CLIENTOPS_LEAD_DRAFT_KEY", "ef".repeat(32));
      expect((await command.reviewLeadDraft(actor, id, "receipt")).receipt).toBe(first.receipt);
      await query("update profiles set status='suspended' where id=$1");
      await expect(command.reviewLeadDraft(actor, id)).rejects.toThrow();
      expect(JSON.stringify(receipts)).not.toContain(input.contact_email);
    } finally {
      consent.mockRestore();
      await query("delete from sales_lead_drafts where owner_id=$1");
      await query("delete from sales_lead_reviews where owner_id=$1");
      await query("delete from command_receipts where actor_id=$1");
      await query("delete from profiles where id=$1");
      vi.unstubAllEnvs();
    }
  }, 60000);
  it("campaign brief requires the owned lead receipt and a separate one-use browser decision", async () => {
    useNativeOAuth();
    const actor = randomUUID(),
      other = randomUUID(),
      person = context(actor, "sales");
    const gate = await import("../lead-draft-access.server");
    const consent = vi.spyOn(gate, "leadConsent").mockResolvedValue("a".repeat(64));
    const { createHash } = await import("node:crypto");
    const client = createHash("sha256").update("grok-uat").digest("hex");
    const prep = "prepare_campaign_brief",
      list = "list_my_campaign_briefs";
    const names = async (auth = person, kind: "oauth" | "personal" = "oauth") =>
      (await rpc(auth, undefined, undefined, kind)).map((t: { name: string }) => t.name);
    const sql = (s: string, args: unknown[] = [actor]) => db().query(s, args);
    const counts = async () =>
      (
        await sql(`select (select count(*)::int from sales_campaign_briefs where owner_id=$1) briefs,
    (select count(*)::int from command_receipts where actor_id=$1 and scope='sales.campaign.brief') receipts,
    (select count(*)::int from leads where assigned_to=$1) live,
    (select count(*)::int from campaigns where owner=$1) campaigns,
    (select count(*)::int from sales_lead_drafts where owner_id=$1) drafts`)
      ).rows[0];
    try {
      await sql(
        "insert into profiles(id,name,email,status,role,timezone)values($1,'Brief Pilot',$2,'active','sales','Asia/Hong_Kong')",
        [actor, actor + "@example.invalid"],
      );
      for (const [k, v] of Object.entries({
        CLIENTOPS_SALES_PILOT: "true",
        CLIENTOPS_LEAD_DRAFTS: "true",
        CLIENTOPS_LEAD_DRAFT_OWNER: actor,
        CLIENTOPS_LEAD_DRAFT_CLIENT: client,
        CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
        NEON_AUTH_URL: "https://uat.neon.tech/clientops_uat/auth",
        CLIENTOPS_CALLBACK_ISSUER_PIN: "https://uat.neon.tech/clientops_uat/auth",
        CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
        CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
      }))
        vi.stubEnv(k, v);
      expect(await names()).not.toContain(prep);
      vi.stubEnv("CLIENTOPS_CAMPAIGN_BRIEFS", "true");
      expect(await names()).toEqual(expect.arrayContaining([prep, list]));
      expect(await names(context(other, "sales"))).not.toContain(prep);
      expect(await names(person, "personal")).not.toContain(prep);
      expect(await names(context(actor, "manager"))).not.toContain(prep);
      const lead = await import("@/server/commands/lead-draft.server");
      const leadLink = await lead.prepareLeadDraft(actor, {
        company: "Brief Example",
        source: "email",
        enquiry: "Plan invitations",
        next_step: "Confirm attendance",
        contact_email: "private@example.invalid",
      });
      const leadId = new URL(leadLink.review_url).searchParams.get("id")!;
      const savedLead = await lead.reviewLeadDraft(actor, leadId, "save");
      // A client timestamp refresh must not strand an already committed draft.
      // The previous version is for saved reads under one exact current grant.
      const oldVersion = "a".repeat(64),
        stable = "d".repeat(64);
      const unconfirmed = await lead.prepareLeadDraft(actor, {
        company: "Older unsaved",
        source: "email",
        enquiry: "Other enquiry",
        next_step: "Check details",
      });
      const staleId = new URL(unconfirmed.review_url).searchParams.get("id")!;
      consent.mockResolvedValue(stable);
      expect((await lead.myLeadDrafts(actor)).items).toHaveLength(0);
      vi.stubEnv("CLIENTOPS_LEAD_SAVED_BINDINGS", stable + ":" + oldVersion);
      expect((await lead.myLeadDrafts(actor)).items).toHaveLength(1);
      expect((await lead.reviewLeadDraft(actor, leadId)).receipt).toBe(savedLead.receipt);
      await expect(lead.reviewLeadDraft(actor, staleId, "save")).rejects.toThrow();
      consent.mockResolvedValueOnce("f".repeat(64));
      expect((await lead.myLeadDrafts(actor)).items).toHaveLength(0);
      const payload = {
        lead_receipt: savedLead.receipt,
        ...{
          title: "Webinar registration",
          objective: "Increase registrations",
          audience: "Opted-in prospects",
          deliverables: "One invitation per channel and a reminder",
          timeline: "Invite two weeks before, remind one day before",
          kpis: "Registrations and attendance rate",
          budget: "To confirm",
          email_subject: "Join our webinar",
          email_body: "Reserve your place at [registration link]",
          whatsapp_message: "Register at [registration link]. Reply STOP to opt out.",
          reminders: "Remind confirmed registrants one day before",
          registration_plan: "Deduplicate registrations and track source",
          attendance_plan: "Reconcile attendees against registration IDs",
          open_questions: "Date, budget and target",
        },
      };
      const data = await import("@/server/commands/campaign-brief.server");
      const open = async () => {
        const response = await rpc(person, prep, payload);
        const reviewId = new URL(response.review_url).searchParams.get("id")!;
        const timing = (
          await sql(
            "select expires_at, extract(epoch from expires_at-clock_timestamp())::int as remaining from sales_campaign_brief_reviews where id=$1",
            [reviewId],
          )
        ).rows[0];
        expect(timing.remaining).toBeGreaterThan(3540);
        expect(timing.remaining).toBeLessThanOrEqual(3600);
        expect(response.expires_at).toBe(timing.expires_at.toISOString());
        expect(response.message).toContain("60 minutes");
        expect(response).toMatchObject({ status: "awaiting_browser", saved: false });
        expect(response.review_url).toMatch(
          /^https:\/\/clientops-uat-20260930\.vercel\.app\/api\/campaign-brief-review\?id=[a-f0-9-]{36}$/,
        );
        return reviewId;
      };
      const save = (id: string) => data.reviewCampaignBrief(actor, id, "save");
      expect(await rpc(person, prep, { ...payload, lead_receipt: randomUUID() })).toEqual({
        error: true,
      });
      expect(await rpc(person, prep, { ...payload, send: true })).toEqual({ error: true });
      expect(await rpc(person, prep, { ...payload, whatsapp_message: "" })).toEqual({
        error: true,
      });
      const cancel = await open();
      await data.reviewCampaignBrief(actor, cancel, "cancel");
      await expect(save(cancel)).rejects.toThrow();
      const expired = await open();
      await sql(
        "update sales_campaign_brief_reviews set expires_at=now()-interval '1 second' where id=$1",
        [expired],
      );
      await expect(save(expired)).rejects.toThrow();
      const old = await open(),
        id = await open();
      await expect(save(old)).rejects.toThrow();
      await expect(data.reviewCampaignBrief(other, id, "save")).rejects.toThrow();
      await expect(data.reviewCampaignBrief(actor, id, "receipt")).rejects.toThrow();
      consent.mockResolvedValueOnce("e".repeat(64));
      await expect(save(id)).rejects.toThrow();
      const preview = await data.reviewCampaignBrief(actor, id);
      expect(preview.fields).toMatchObject({ company: "Brief Example", ...payload });
      expect(JSON.stringify(preview)).not.toContain("private@example.invalid");
      await sql("update sales_lead_drafts set next_step='Different' where owner_id=$1");
      await expect(save(id)).rejects.toThrow();
      await sql("update sales_lead_drafts set next_step='Confirm attendance' where owner_id=$1");
      expect(await counts()).toEqual({ briefs: 0, receipts: 0, live: 0, campaigns: 0, drafts: 1 });
      const [a, b] = await Promise.all([save(id), save(id)]);
      expect(a.receipt).toBeTruthy();
      expect(a.receipt).not.toBe(savedLead.receipt);
      expect(a.receipt).toBe(b.receipt);
      expect(await rpc(person, prep, { ...payload, title: " WEBINAR registration  " })).toEqual({
        error: true,
      });
      const results = await rpc(person, list, { company: "Brief Example" });
      expect(results.items).toEqual([
        expect.objectContaining({
          ...payload,
          receipt: a.receipt,
          status: "draft",
          company: "Brief Example",
        }),
      ]);
      expect(JSON.stringify(results)).not.toContain("private@example.invalid");
      expect(JSON.stringify(receipts)).not.toContain(payload.whatsapp_message);
      await sql(
        "update sales_campaign_brief_reviews set expires_at=now()-interval '1 minute' where id=$1",
        [id],
      );
      vi.stubEnv("CLIENTOPS_LEAD_DRAFT_KEY", "a7".repeat(32));
      expect((await save(id)).receipt).toBe(a.receipt);
      expect(await counts()).toEqual({ briefs: 1, receipts: 1, live: 0, campaigns: 0, drafts: 1 });
      // Private quotation review is an independent command from saving the campaign.
      const draftTool = "prepare_quotation_draft",
        statusTool = "list_my_quotation_drafts";
      expect(await names()).not.toContain(draftTool);
      vi.stubEnv("CLIENTOPS_QUOTATION_DRAFTS", "true");
      const reviewer = randomUUID();
      const q = await import("@/server/commands/quotation-draft.server");
      const proposal = {
        campaign_receipt: a.receipt,
        business_unit: "fimmick",
        currency: "HKD",
        valid_days: 30,
        payment_terms: "To confirm before issue",
        exclusions: "No sending or media",
        rights: "One webinar",
        lines: [
          {
            service: "Email copy",
            description: "One email invitation",
            quantity: 1,
            unit_price: 3000,
            discount: 0,
            reason: "Unlisted pilot price",
          },
          {
            service: "WhatsApp copy",
            description: "One WhatsApp invitation",
            quantity: 1,
            unit_price: 1500,
            discount: 0,
            reason: "Unlisted pilot price",
          },
          {
            service: "Reminders",
            description: "Draft reminders",
            quantity: 1,
            unit_price: 1500,
            discount: 0,
            reason: "Unlisted pilot price",
          },
        ],
      };
      const start = async () => {
        const v = await rpc(person, draftTool, proposal);
        expect(v).toMatchObject({ status: "awaiting_browser", saved: false, total: 6000 });
        expect(v.review_url).toMatch(
          /^https:\/\/clientops-uat-20260930\.vercel\.app\/api\/quotation-review\?id=/,
        );
        return new URL(v.review_url).searchParams.get("id")!;
      };
      const submit = (id: string) => q.reviewQuotation(actor, id, "submit");
      const number = async () =>
        (
          await sql(`select
      (select count(*)::int from sales_quotation_drafts where owner_id=$1) drafts,
      (select count(*)::int from command_receipts where actor_id=$1 and scope='sales.quotation.draft') receipts,
      (select count(*)::int from quotes where created_by=$1) active`)
        ).rows[0];

      try {
        await sql(
          "insert into profiles(id,name,email,status,role,timezone)values($1,'UAT manager',$2,'active','manager','Asia/Hong_Kong')",
          [reviewer, reviewer + "@example.invalid"],
        );
        expect(await names()).toEqual(expect.arrayContaining([draftTool, statusTool]));
        expect(await names(context(other, "sales"))).not.toContain(draftTool);
        expect(await names(person, "personal")).not.toContain(draftTool);
        expect(
          await rpc(person, draftTool, { ...proposal, campaign_receipt: randomUUID() }),
        ).toEqual({ error: true });
        expect(await rpc(person, draftTool, { ...proposal, approve: true })).toEqual({
          error: true,
        });
        expect(
          await rpc(person, draftTool, {
            ...proposal,
            lines: [{ ...proposal.lines[0], reason: "" }],
          }),
        ).toEqual({ error: true });
        const unassigned = await start();
        await expect(submit(unassigned)).rejects.toThrow();
        expect(await number()).toEqual({ drafts: 0, receipts: 0, active: 0 });
        vi.stubEnv("CLIENTOPS_QUOTATION_REVIEWER", reviewer);
        const pilotBrief = (await sql("select id from sales_campaign_briefs where owner_id=$1"))
          .rows[0].id;
        vi.stubEnv("CLIENTOPS_QUOTATION_PILOT_BRIEF", pilotBrief);
        const cancelled = await start();
        await q.reviewQuotation(actor, cancelled, "cancel");
        await expect(submit(cancelled)).rejects.toThrow();
        const superseded = await start(),
          expired = await start();
        await expect(submit(superseded)).rejects.toThrow();
        await sql(
          "update sales_quotation_reviews set expires_at=now()-interval '1 second' where id=$1",
          [expired],
        );
        await expect(submit(expired)).rejects.toThrow();
        const revise = await start();
        const saved = await q.reviewQuotation(actor, revise, "save");
        expect(saved.status).toBe("draft");
        await expect(q.managerQuotation(reviewer, saved.quotationId!)).rejects.toThrow();
        const requested = await submit(revise);
        expect(requested.status).toBe("pending_manager");
        expect(requested.receipt).toBe(saved.receipt);
        const privateBriefing = () => rpc(person, "get_daily_sales_briefing");
        expect((await privateBriefing()).items).toEqual([]);
        vi.stubEnv("CLIENTOPS_DEAL_FOLLOW_UP", "true");
        const waiting = await privateBriefing();
        expect(waiting.partial).toBe(false);
        expect(waiting.items).toMatchObject([
          {
            group: "waiting_on_others",
            owner: "Manager",
            reason: "Pending manager decision",
            action_url: expect.stringContaining("/api/quotation-review?id=" + revise),
          },
        ]);
        expect(JSON.stringify(waiting)).not.toMatch(/6000|Unlisted pilot price/);
        consent.mockResolvedValueOnce("1".repeat(64));
        expect((await privateBriefing()).items).toEqual([]);
        vi.stubEnv("CLIENTOPS_QUOTATION_PILOT_BRIEF", randomUUID());
        expect((await privateBriefing()).items).toMatchObject([
          { group: "my_actions", reason: "Reviewer needs attention" },
        ]);
        vi.stubEnv("CLIENTOPS_QUOTATION_PILOT_BRIEF", pilotBrief);
        const original = await q.managerQuotation(reviewer, saved.quotationId!);
        const rejection = await q.managerQuotation(reviewer, saved.quotationId!, {
          digest: original.digest,
          action: "reject",
          notes: "Revise scope",
        });
        expect(rejection.status).toBe("rejected");
        expect(rejection.decisionReceipt).toBeTruthy();
        const changes = await privateBriefing();
        expect(changes.items).toMatchObject([{ group: "my_actions", reason: "Changes requested" }]);
        expect(JSON.stringify(changes)).not.toContain("Revise scope");
        expect((await rpc(person, statusTool, {})).items[0].notes).toBe("Revise scope");
        const target = await start();
        const preview = await q.reviewQuotation(actor, target);
        expect(preview.offer?.total).toBe(6000);
        await expect(q.reviewQuotation(other, target, "submit")).rejects.toThrow();
        await expect(q.reviewQuotation(actor, target, "receipt")).rejects.toThrow();
        consent.mockResolvedValueOnce("1".repeat(64));
        await expect(submit(target)).rejects.toThrow();
        await sql(
          "update sales_campaign_briefs set brief=jsonb_set(brief,'{deliverables}',to_jsonb('New scope'::text)) where owner_id=$1",
        );
        await expect(submit(target)).rejects.toThrow();
        await sql(
          "update sales_campaign_briefs set brief=jsonb_set(brief,'{deliverables}',to_jsonb($2::text)) where owner_id=$1",
          [actor, payload.deliverables],
        );
        expect(await number()).toEqual({ drafts: 1, receipts: 1, active: 0 });
        const [firstQuote, secondQuote] = await Promise.all([submit(target), submit(target)]);
        expect(firstQuote.receipt).toBeTruthy();
        expect(firstQuote.receipt).toEqual(secondQuote.receipt);
        expect(firstQuote.status).toBe("pending_manager");
        const quoteId = firstQuote.quotationId!;
        vi.stubEnv("CLIENTOPS_OFFICIAL_QUOTATIONS", "true");
        const official = await import("@/server/commands/official-quotation.server");
        const lookup = async (receipt: string) =>
          rpc(person, "get_quotation_conversion", { draft_receipt: receipt });
        expect((await lookup(firstQuote.receipt!)).status).toBe("pending_manager");
        const handoffTool = "get_quotation_handoff";
        const status = () => rpc(person, handoffTool, { draft_receipt: firstQuote.receipt });
        expect(await names()).not.toContain(handoffTool);
        vi.stubEnv("CLIENTOPS_QUOTATION_HANDOFF", "true");
        expect(await names()).toContain(handoffTool);
        expect(await names(person, "personal")).not.toContain(handoffTool);
        expect(await names(context(other, "sales"))).not.toContain(handoffTool);
        expect(await status()).toMatchObject({
          stage: "pending_manager",
          issued: false,
          client_accepted: false,
          job_number: null,
        });
        expect((await status()).accounting_url).toBeUndefined();
        expect(
          await rpc(person, handoffTool, {
            draft_receipt: firstQuote.receipt,
            reference: "do not record this",
          }),
        ).toEqual({ error: true });
        expect(await rpc(person, handoffTool, { draft_receipt: randomUUID() })).toEqual({
          error: true,
        });
        expect((await lookup(firstQuote.receipt!)).conversion_url).toBeUndefined();
        await expect(official.conversion(actor, quoteId)).rejects.toThrow();
        expect((await lookup(saved.receipt!)).status).toBe("rejected");
        expect(
          await rpc(person, "get_quotation_conversion", {
            draft_receipt: firstQuote.receipt,
            convert: true,
          }),
        ).toEqual({ error: true });
        expect(await names(person, "personal")).not.toContain("get_quotation_conversion");
        expect(await number()).toEqual({ drafts: 2, receipts: 2, active: 0 });
        expect(await rpc(person, draftTool, proposal)).toEqual({ error: true });
        expect(
          (await rpc(person, statusTool, { company: "Brief Example" })).items[0],
        ).toMatchObject({ status: "pending_manager", receipt: firstQuote.receipt, total: 6000 });
        await expect(q.managerQuotation(actor, quoteId)).rejects.toThrow();
        await expect(q.managerQuotation(other, quoteId)).rejects.toThrow();
        await expect(
          q.managerQuotation(reviewer, quoteId, undefined, randomUUID()),
        ).rejects.toThrow();
        const view = await q.managerQuotation(reviewer, quoteId, undefined, pilotBrief);
        expect(view.offer.lines[0].reason).toBe("Unlisted pilot price");
        const approve = () =>
          q.managerQuotation(reviewer, quoteId, {
            action: "approve",
            digest: view.digest,
            notes: "Approved test scope",
          });
        await expect(
          q.managerQuotation(reviewer, quoteId, {
            action: "approve",
            digest: "a".repeat(64),
            notes: "",
          }),
        ).rejects.toThrow();
        await expect(
          q.managerQuotation(reviewer, quoteId, {
            action: "reject",
            digest: view.digest,
            notes: "",
          }),
        ).rejects.toThrow();
        await sql("update profiles set status='suspended' where id=$1", [reviewer]);
        await expect(approve()).rejects.toThrow();
        await sql("update profiles set status='active' where id=$1", [reviewer]);
        const [one, two] = await Promise.all([approve(), approve()]);
        expect(one.status).toBe("approved");
        expect(one.decisionReceipt).toBeTruthy();
        expect(two.decisionReceipt).toBe(one.decisionReceipt);
        await expect(
          q.managerQuotation(reviewer, quoteId, {
            action: "reject",
            digest: view.digest,
            notes: "Late rejection",
          }),
        ).rejects.toThrow();
        expect((await rpc(person, statusTool, {})).items[0]).toMatchObject({
          status: "approved",
          decision_receipt: one.decisionReceipt,
        });
        expect(await number()).toEqual({ drafts: 2, receipts: 2, active: 0 });
        const ready = await lookup(firstQuote.receipt!);
        expect(ready).toMatchObject({
          status: "approved",
          total: 6000,
          currency: "HKD",
          decision_receipt: one.decisionReceipt,
        });
        expect(ready.conversion_url).toContain("/api/quotation-conversion?id=" + quoteId);
        expect(ready.pdf_url).toBeUndefined();
        expect((await status()).stage).toBe("conversion_required");
        const viewConversion = await official.conversion(actor, quoteId);
        expect(viewConversion.status).toBe("ready");
        expect(viewConversion.pdf).toBeUndefined();
        expect(await number()).toEqual({ drafts: 2, receipts: 2, active: 0 });
        const conversionProof = { digest: viewConversion.digest, expires: Date.now() + 180000 };
        const convert = () => official.conversion(actor, quoteId, conversionProof);
        await expect(official.conversion(other, quoteId, conversionProof)).rejects.toThrow();
        await expect(
          official.conversion(actor, quoteId, { ...conversionProof, digest: "a".repeat(64) }),
        ).rejects.toThrow();
        await expect(
          official.conversion(actor, quoteId, { ...conversionProof, expires: Date.now() - 1 }),
        ).rejects.toThrow();
        consent.mockResolvedValueOnce("e".repeat(64));
        await expect(convert()).rejects.toThrow();
        await sql(
          "update sales_quotation_drafts set offer=jsonb_set(offer,'{total}','6001'::jsonb) where id=$1",
          [quoteId],
        );
        await expect(convert()).rejects.toThrow();
        await sql(
          "update sales_quotation_drafts set offer=jsonb_set(offer,'{total}','6000'::jsonb) where id=$1",
          [quoteId],
        );
        await sql("update profiles set status='suspended' where id=$1", [reviewer]);
        await expect(convert()).rejects.toThrow();
        await sql("update profiles set status='active' where id=$1", [reviewer]);
        await sql(
          "insert into leads(company_name,assigned_to,source,status) values('Brief Example',$1,'email','new')",
        );
        await expect(convert()).rejects.toThrow();
        await sql("delete from leads where assigned_to=$1");
        const [conversionA, conversionB] = await Promise.all([convert(), convert()]);
        expect(conversionA.status).toBe("converted");
        expect(conversionA.number).toMatch(/^Q[0-9]{9}$/);
        expect(conversionA.receipt).toBeTruthy();
        expect(conversionB.receipt).toBe(conversionA.receipt);
        expect(conversionB.number).toBe(conversionA.number);
        const pdf = await official.conversion(actor, quoteId, undefined, true);
        expect(pdf.pdf?.subarray(0, 5).toString()).toBe("%PDF-");
        expect((await official.conversion(actor, quoteId, undefined, true)).pdf).toEqual(pdf.pdf);
        const listed = await lookup(firstQuote.receipt!);
        expect(listed).toMatchObject({
          status: "converted",
          number: conversionA.number,
          conversion_receipt: conversionA.receipt,
          decision_receipt: one.decisionReceipt,
        });
        expect(listed.pdf_url).toContain("/api/quotation-pdf?id=" + quoteId);
        expect(listed.conversion_url).toBeUndefined();
        expect(listed).toMatchObject({ issued: false, official_status: "approved" });
        await expect(
          sql("update quotes set business_unit='eldage' where created_by=$1"),
        ).rejects.toThrow();
        await sql(
          "update official_quotation_conversions set snapshot=jsonb_set(snapshot,'{total}','1'::jsonb) where owner_id=$1",
        );
        await expect(official.conversion(actor, quoteId, undefined, true)).rejects.toThrow();
        await sql(
          "update official_quotation_conversions set snapshot=jsonb_set(snapshot,'{total}','6000'::jsonb) where owner_id=$1",
        );
        const records = await sql(
          `select q.status,q.issued_version_id,q.approved_by,q.total_value,q.number,l.company_name,l.contact_email,
          (select count(*)::int from quote_versions v where v.quote_id=q.id) issued,
          (select count(*)::int from human_approvals a where a.context_data->>'quote_id'=q.id::text) approvals,
          (select count(*)::int from command_receipts c where c.actor_id=q.created_by and c.scope='sales.quotation.convert') conversions,
          (select count(*)::int from command_receipts c where c.actor_id=q.approved_by and c.scope='sales.quotation.decision' and c.idempotency_key=$2) decisions
          from quotes q join leads l on l.id=q.lead_id where q.created_by=$1`,
          [actor, quoteId],
        );
        expect(records.rows).toEqual([
          expect.objectContaining({
            status: "approved",
            issued_version_id: null,
            approved_by: reviewer,
            total_value: 6000,
            number: conversionA.number,
            company_name: "Brief Example",
            contact_email: null,
            issued: 0,
            approvals: 0,
            conversions: 1,
            decisions: 1,
          }),
        ]);
        expect((await counts()).live).toBe(1);
        const issuedKey = await sql("select id from quotes where created_by=$1", [actor]);
        const generatedId = issuedKey.rows[0].id;
        expect((await status()).stage).toBe("issuance_required");
        const proofRow = await sql(
          "select snapshot,decision_receipt from official_quotation_conversions where draft_id=$1",
          [quoteId],
        );
        expect(proofRow.rows[0].decision_receipt).toBe(one.decisionReceipt);
        const publicText = JSON.stringify(proofRow.rows[0].snapshot);
        expect(publicText).not.toMatch(
          /Unlisted pilot price|Reviewer|Approved test scope|private@example|registration_plan|budget|offer|digest|receipt/,
        );
        expect(publicText).toContain("Email copy");
        // Exercise the independent issue permission only inside a rolled-back fixture.
        const client = await db().connect();
        try {
          await client.query("begin");
          const connection = client as unknown as Queryable;
          expect(await official.verifiedConversionForIssue(connection, generatedId)).toBe(
            "Brief Example",
          );
          const lifecycle = await import("@/server/commands/quote-lifecycle.server");
          await expect(
            lifecycle.issueQuoteInTransaction(connection, person, { id: generatedId }),
          ).rejects.toThrow();
          const issued = await lifecycle.issueQuoteInTransaction(
            connection,
            context(actorId, "admin"),
            { id: generatedId },
          );
          expect(issued.version.reason).toBe("issued");
          expect((issued.version.snapshot as { customer_name: string }).customer_name).toBe(
            "Brief Example",
          );
          const phase = await import("@/server/commands/quotation-handoff.server");
          const accountingUser = context(accountingId, "accounting");
          const check = () =>
            phase.salesHandoffInTransaction(connection, actor, firstQuote.receipt!);
          const evidence = {
            kind: "signed_document" as const,
            reference: "private-signed-document-1",
            verified: true as const,
          };
          const review = (ctx = accountingUser, version = issued.version.id) =>
            phase.accountingInTransaction(connection, ctx, generatedId, version);
          const record = (proof = evidence) =>
            phase.accountingInTransaction(
              connection,
              accountingUser,
              generatedId,
              issued.version.id,
              proof,
            );
          const awaiting = await check();
          expect(awaiting).toMatchObject({
            stage: "acceptance_required",
            issued: true,
            client_accepted: false,
            job_number: null,
          });
          expect(awaiting.accounting_url).toContain(
            "/api/quotation-acceptance?id=" + generatedId + "&version=" + issued.version.id,
          );
          await expect(review(person)).rejects.toThrow();
          await expect(review(accountingUser, randomUUID())).rejects.toThrow();
          await expect(record({ ...evidence, reference: " " })).rejects.toThrow();
          await expect(record({ ...evidence, verified: false as true })).rejects.toThrow();
          await expect(
            lifecycle.acceptQuoteInTransaction(connection, accountingUser, {
              id: generatedId,
              issuedVersionId: issued.version.id,
              acceptanceEvidence: { reference: "shortcut" },
            }),
          ).rejects.toThrow();
          expect((await review()).total).toBe(6000);
          await client.query("savepoint missing_access");
          const deniedBilling = {
            ...accountingUser,
            overrides: [
              {
                profileId: accountingId,
                capability: "job_sheets.update_billing" as const,
                effect: "deny" as const,
                departmentId: null,
                teamId: null,
                resourceType: null,
                resourceId: null,
                expiresAt: null,
                revokedAt: null,
              },
            ],
          };
          await expect(
            phase.accountingInTransaction(
              connection,
              deniedBilling,
              generatedId,
              issued.version.id,
              evidence,
            ),
          ).rejects.toThrow();
          await client.query("rollback to savepoint missing_access");
          expect(
            (await client.query("select status from quotes where id=$1", [generatedId])).rows[0]
              .status,
          ).toBe("sent");
          expect(
            (await client.query("select id from job_sheets where quote_id=$1", [generatedId]))
              .rowCount,
          ).toBe(0);
          const entry = await record(),
            replay = await record();
          expect(entry.status).toBe("accounting_review");
          expect(entry.receipt).toBeTruthy();
          expect(entry.receipt).toBe(replay.receipt);
          expect(entry.job_id).toBe(replay.job_id);
          expect((await review()).job_id).toBe(entry.job_id);
          await expect(record({ ...evidence, reference: "conflicting proof" })).rejects.toThrow();
          const audit = await client.query(
            `select j.accounting_owner,j.status,j.currency,j.total_amount,
          (select count(*)::int from quote_versions where quote_id=j.quote_id and reason='accepted') as acceptances,
          (select count(*)::int from command_receipts c where c.scope='quote.accept' and c.idempotency_key=$2) as receipts,
          (select count(*)::int from job_sheet_portions p where p.job_sheet_id=j.id) as portions,
          (select sum(amount)::numeric from job_sheet_portions p where p.job_sheet_id=j.id) as allocated
          from job_sheets j where j.quote_id=$1`,
            [generatedId, issued.version.id],
          );
          expect(audit.rows).toEqual([
            {
              accounting_owner: accountingId,
              status: "accounting_review",
              currency: "HKD",
              total_amount: 6000,
              acceptances: 1,
              receipts: 1,
              portions: 3,
              allocated: 6000,
            },
          ]);
          const summary = await check();
          expect(summary).toMatchObject({
            stage: "accounting_review",
            issued: true,
            client_accepted: true,
            job_number: entry.job_number,
            accounting_accepted: false,
          });
          expect(summary.checks).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ label: "Accounting owner", ok: true }),
              expect.objectContaining({ label: "Billing allocation", ok: true }),
              expect.objectContaining({ label: "PO or exception", ok: false }),
            ]),
          );
          expect(JSON.stringify(summary)).not.toMatch(
            /private-signed-document|signed_document|private@example|Unlisted pilot price|Approved test scope/,
          );
          expect(summary.accounting_url).toBeUndefined();
          await client.query("update job_sheets set total_amount=total_amount+1 where id=$1", [
            entry.job_id,
          ]);
          expect((await check()).stage).toBe("reconciliation_required");
          await client.query("update job_sheets set total_amount=total_amount-1 where id=$1", [
            entry.job_id,
          ]);
          await client.query(
            "update job_sheets set po_number='po-hidden',special_billing_instructions='internal only' where id=$1",
            [entry.job_id],
          );
          await client.query(
            "update job_sheet_portions set target_invoice_date=current_date+10 where job_sheet_id=$1",
            [entry.job_id],
          );
          const readyForBilling = await check();
          expect(readyForBilling.stage).toBe("ready_for_accounting");
          expect(JSON.stringify(readyForBilling)).not.toMatch(/po-hidden|internal only/);
          // Run the actual Accounting sign-off on the same disposable transaction.
          const jobs = await import("@/server/repositories/job-sheets");
          const storage = await import("@/server/db/neon.server");
          const useFixture = vi
            .spyOn(storage, "transaction")
            .mockImplementation(async (work) => work(connection));
          try {
            const locked = await jobs.acceptJobSheet(entry.job_id!, { accepted_by: accountingId });
            expect(locked.locked_at).toBeTruthy();
            const tracked = await status();
            expect(tracked.stage).toBe("accounting_accepted");
            expect(tracked.job_number).toBe(entry.job_number);
            expect(JSON.stringify(tracked)).not.toMatch(
              /po-hidden|internal only|private-signed-document/,
            );
          } finally {
            useFixture.mockRestore();
          }
          expect(await check()).toMatchObject({
            stage: "accounting_accepted",
            accounting_accepted: true,
          });
        } finally {
          await client.query("rollback");
          client.release();
        }
        await sql("update leads set assigned_to=$2 where assigned_to=$1", [actor, salesId]);
        await expect(official.conversion(actor, quoteId, undefined, true)).rejects.toThrow();
        await sql(
          "update leads set assigned_to=$2 where assigned_to=$1 and company_name='Brief Example'",
          [salesId, actor],
        );
        await sql(
          "update sales_quotation_drafts set offer=jsonb_set(offer,'{total}','6002'::jsonb) where id=$1",
          [quoteId],
        );
        await expect(official.conversion(actor, quoteId, undefined, true)).rejects.toThrow();
        expect(await number()).toEqual({ drafts: 2, receipts: 2, active: 1 });
      } finally {
        if (
          (await sql("select to_regclass('official_quotation_conversions') as tbl", [])).rows[0].tbl
        ) {
          await sql("delete from official_quotation_conversions where owner_id=$1");
          await sql("delete from quotes where created_by=$1");
          await sql("delete from leads where assigned_to=$1");
          await sql(
            "delete from command_receipts where actor_id=$1 and scope='sales.quotation.convert'",
          );
        }
        await sql("delete from sales_quotation_drafts where owner_id=$1");
        await sql("delete from sales_quotation_reviews where owner_id=$1");
        await sql(
          "delete from command_receipts where actor_id=$1 and scope='sales.quotation.decision'",
          [reviewer],
        );
        await sql(
          "delete from command_receipts where actor_id=$1 and scope='sales.quotation.draft'",
        );
        await sql("delete from profiles where id=$1", [reviewer]);
      }
      vi.stubEnv("CLIENTOPS_CAMPAIGN_BRIEFS", "false");
      await expect(save(id)).rejects.toThrow();
    } finally {
      consent.mockRestore();
      for (const name of [
        "sales_campaign_briefs",
        "sales_campaign_brief_reviews",
        "sales_lead_drafts",
        "sales_lead_reviews",
      ]) {
        if ((await sql("select to_regclass($1) as tbl", [name])).rows[0].tbl)
          await sql("delete from " + name + " where owner_id=$1");
      }
      await sql("delete from command_receipts where actor_id=$1");
      await sql("delete from profiles where id=$1");
      vi.unstubAllEnvs();
    }
  }, 90000);
  it("links one verified historical consultation callback", async () => {
    useNativeOAuth();
    const actor = randomUUID(),
      other = randomUUID(),
      campaign = randomUUID(),
      session = randomUUID(),
      member = randomUUID(),
      task = randomUUID(),
      conflicting = randomUUID();
    const description = "Pilot guest 1\nCampaign member: " + member;
    const sql = (statement: string, args: unknown[] = []) => db().query(statement, args);
    const { linkHistoricalCallback } = await import("@/server/commands/campaign-callbacks.server");
    const links = async () =>
      (await sql("select count(*)::int count from callback_task_links where actor_id=$1", [actor]))
        .rows[0].count as number;
    const clearLink = async () => {
      await sql("delete from callback_task_links where actor_id=$1", [actor]);
      await sql(
        "delete from command_receipts where actor_id=$1 and scope='campaign.callback.historical-link'",
        [actor],
      );
    };
    const refuse = async (change: () => Promise<unknown>, restore: () => Promise<unknown>) => {
      await clearLink();
      await change();
      try {
        expect(await linkHistoricalCallback(actor, task)).toEqual({ status: "unavailable" });
        expect(await links()).toBe(0);
      } finally {
        await restore();
      }
    };
    try {
      for (const [id, name] of [
        [actor, "Historical fixture"],
        [other, "Other owner"],
      ] as const)
        await sql(
          "insert into profiles(id,name,email,status,role,timezone) values($1,$2,$3,'active','sales','Asia/Singapore')",
          [id, name, id + "@example.invalid"],
        );
      await sql("insert into campaign_pilot_access values($1,true,true,now()+interval '1 day')", [
        actor,
      ]);
      await sql(
        "insert into campaigns(id,name,type,status,owner) values($1,'Lantern June Webinar [Sasha UAT]','webinar','active',$2)",
        [campaign, actor],
      );
      await sql(
        "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$2,'Private rehearsal',now()-interval '3 hours',now()-interval '2 hours','Asia/Singapore')",
        [session, campaign],
      );
      await sql(
        "insert into campaign_members(id,campaign_id,follow_up_owner,follow_up_status) values($1,$2,$3,'task_created')",
        [member, campaign, actor],
      );
      await sql(
        "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation) values($1,$2,$3,'registered','attended',true)",
        [session, campaign, member],
      );
      await sql(
        "insert into tasks(id,title,description,assigned_to,due_date,status) values($1,'Consultation · Operator check · 12 Dec 2026',$2,$3,'2026-12-14','open'),($4,'Consultation callback · FD6D6C',$2,$3,'2026-12-14','open')",
        [task, description, actor, conflicting],
      );
      const linked = await linkHistoricalCallback(actor, task);
      expect(linked.status).toBe("linked");
      if (linked.status !== "linked") return;
      expect(
        (
          await sql(
            "select campaign_id,session_id,member_id,creation_receipt_id from callback_task_links where task_id=$1",
            [task],
          )
        ).rows,
      ).toEqual([
        {
          campaign_id: campaign,
          session_id: session,
          member_id: member,
          creation_receipt_id: null,
        },
      ]);
      expect(
        (
          await sql("select scope from command_receipts where id=$1 and actor_id=$2", [
            linked.receipt,
            actor,
          ])
        ).rows,
      ).toEqual([{ scope: "campaign.callback.historical-link" }]);
      expect(
        (
          await sql(
            "select count(*)::int count from command_receipts where actor_id=$1 and scope='campaign.selected.callbacks'",
            [actor],
          )
        ).rows[0].count,
      ).toBe(0);
      expect(await linkHistoricalCallback(actor, task)).toEqual(linked);
      expect(await linkHistoricalCallback(actor, conflicting)).toEqual({ status: "unavailable" });
      expect(await links()).toBe(1);
      expect(await linkHistoricalCallback(actor, task)).toEqual(linked);
      await refuse(
        () =>
          sql(
            "update tasks set description='Campaign member: '||$2::text||'\nCampaign member: '||$3::text where id=$1",
            [task, member, randomUUID()],
          ),
        () => sql("update tasks set description=$2 where id=$1", [task, description]),
      );
      await refuse(
        () => sql("update campaign_members set follow_up_owner=$2 where id=$1", [member, other]),
        () => sql("update campaign_members set follow_up_owner=$2 where id=$1", [member, actor]),
      );
      await refuse(
        () =>
          sql("update campaign_participation set registration='cancelled' where member_id=$1", [
            member,
          ]),
        () =>
          sql("update campaign_participation set registration='registered' where member_id=$1", [
            member,
          ]),
      );
      await refuse(
        () => sql("update campaign_participation set unresolved=true where member_id=$1", [member]),
        () =>
          sql("update campaign_participation set unresolved=false where member_id=$1", [member]),
      );
      const issue = randomUUID();
      await refuse(
        () =>
          sql(
            "insert into campaign_report_issues(import_id,session_id,mode) values($1,$2,'attendance')",
            [issue, session],
          ),
        () => sql("delete from campaign_report_issues where import_id=$1", [issue]),
      );
    } finally {
      await sql("delete from callback_task_links where actor_id=$1", [actor]);
      await sql("delete from campaign_report_issues where session_id=$1", [session]);
      await sql("delete from tasks where assigned_to=$1", [actor]);
      await sql("delete from campaign_participation where campaign_id=$1", [campaign]);
      await sql("delete from campaign_members where campaign_id=$1", [campaign]);
      await sql("delete from campaign_sessions where campaign_id=$1", [campaign]);
      await sql("delete from campaigns where id=$1", [campaign]);
      await sql("delete from campaign_pilot_access where profile_id=$1", [actor]);
      await sql("delete from command_receipts where actor_id=$1", [actor]);
      await sql("delete from profiles where id=any($1::text[])", [[actor, other]]);
    }
  }, 90000);
  it.each(["create", "link"] as const)(
    "records callback outcomes and confirms consultation conversion (%s)",
    async (decision) => {
      useNativeOAuth();
      const actor = randomUUID(),
        campaign = randomUUID(),
        session = randomUUID();
      const member = randomUUID(),
        callback = randomUUID(),
        legacy = randomUUID();
      const sql = (statement: string, args: unknown[] = []) => db().query(statement, args);
      const auth = context(actor, "sales");
      const { createHash } = await import("node:crypto");
      const linkAccess = await import("../lead-draft-access.server");
      const consent = vi.spyOn(linkAccess, "leadConsent").mockResolvedValue("a".repeat(64));
      const { reviewOutcome } = await import("@/server/commands/callback-outcomes.server");
      const { saveOneCallback } = await import("@/server/commands/campaign-callbacks.server");
      const { transaction } = await import("@/server/db/neon.server");
      try {
        await sql(
          "insert into profiles(id,name,email,status,role,timezone) values($1,'Outcome fixture',$2,'active','sales','Asia/Singapore')",
          [actor, actor + "@example.invalid"],
        );
        await sql("insert into campaign_pilot_access values($1,true,true,now()+interval '1 day')", [
          actor,
        ]);
        await sql(
          "insert into campaigns(id,name,type,status,owner) values($1,'Outcome webinar','webinar','active',$2)",
          [campaign, actor],
        );
        await sql(
          "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$2,'Private rehearsal',now()-interval '3 hours',now()-interval '2 hours','Asia/Singapore')",
          [session, campaign],
        );
        await sql("insert into campaign_members(id,campaign_id,follow_up_owner) values($1,$2,$3)", [
          member,
          campaign,
          actor,
        ]);
        await sql(
          "insert into campaign_private_people(member_id,campaign_id,email,display_name) values($1,$2,$3,'Sample Sparrow')",
          [member, campaign, member + "@example.invalid"],
        );
        await sql(
          "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation) values($1,$2,$3,'registered','attended',true)",
          [session, campaign, member],
        );
        await sql(
          "insert into tasks(id,title,description,assigned_to) values($1,'Other task','Campaign member: '||$2::text,$3)",
          [legacy, member, actor],
        );
        for (const [name, value] of Object.entries({
          CLIENTOPS_CAMPAIGN_PILOT: "true",
          CLIENTOPS_SALES_PILOT: "true",
          CLIENTOPS_LEAD_DRAFTS: "true",
          CLIENTOPS_LEAD_DRAFT_OWNER: actor,
          CLIENTOPS_LEAD_DRAFT_CLIENT: createHash("sha256").update("grok-uat").digest("hex"),
          CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
          CLIENTOPS_CALLBACK_OUTCOMES: "true",
          CLIENTOPS_CALLBACK_PREVIEW: "true",
          NEON_AUTH_URL: "https://uat.neon.tech/clientops_uat/auth",
          CLIENTOPS_CALLBACK_ISSUER_PIN: "https://uat.neon.tech/clientops_uat/auth",
          CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
          CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
        }))
          vi.stubEnv(name, value);
        const read = () => rpc(auth, "list_my_callback_outcomes");
        expect((await read()).items).toEqual([]);
        await sql(
          `insert into callback_reviews(id,actor_id,client_digest,consent_digest,handle_digest,preview_digest,selection_ref,campaign_id,session_id,member_id,due_date,mode,channel,expires_at)
       values($1::uuid,$2,repeat('a',64),repeat('b',64),encode(sha256(convert_to($1::uuid::text,'UTF8')),'hex'),repeat('d',64),repeat('a',24),$3,$4,$5,'2099-05-01','save','form',now()+interval '1 hour')`,
          [callback, actor, campaign, session, member],
        );
        await transaction(async (conn) => {
          const receipt = await saveOneCallback(auth, conn, {
            campaignId: campaign,
            sessionId: session,
            memberId: member,
            dueDate: "2099-05-01",
            receiptId: callback,
          });
          await conn.query("update callback_reviews set state='saved',receipt_id=$2 where id=$1", [
            callback,
            receipt,
          ]);
        });
        const [{ task_id: task }] = (
          await sql("select task_id from callback_task_links where actor_id=$1", [actor])
        ).rows;
        expect(task).not.toBe(legacy);
        await sql("update tasks set description='Edited' where id=$1", [task]);
        const prepare = async (details: Record<string, unknown>, correct?: true) => {
          const choices = (await read()).items;
          expect(choices).toHaveLength(1);
          expect(JSON.stringify(choices)).not.toContain("Sample Sparrow");
          const preview = await rpc(auth, "prepare_callback_outcome", {
            reference: choices[0].reference,
            details,
            ...(correct ? { correct } : {}),
          });
          expect(preview.status).toBe("awaiting_browser");
          return new URL(preview.review_url).searchParams.get("id")!;
        };
        const details = {
          outcome: "no_answer",
          summary: "No answer at first attempt",
          next_date: "2099-05-02",
        };
        const stale = await prepare(details);
        const retry = await prepare(details);
        await expect(reviewOutcome(actor, stale, "save")).rejects.toThrow();
        await expect(reviewOutcome(randomUUID(), retry, "save")).rejects.toThrow();
        const replies = await Promise.all([
          reviewOutcome(actor, retry, "save"),
          reviewOutcome(actor, retry, "save"),
        ]);
        expect(replies[0]).toEqual(replies[1]);
        expect(
          (await sql("select status,due_date::text due from tasks where id=$1", [task])).rows[0],
        ).toEqual({ status: "in_progress", due: "2099-05-02" });
        const interested = await prepare({
          outcome: "interested",
          summary: "Asked about a campaign",
          budget: "50000",
          currency: "HKD",
        });
        const interestedResult = await reviewOutcome(actor, interested, "save");
        expect(interestedResult.kind).toBe("saved");
        if (interestedResult.kind !== "saved") throw new Error("Expected a saved callback outcome");
        const [closed] = (await read()).items;
        expect(
          await rpc(auth, "prepare_callback_outcome", {
            reference: closed.reference,
            details,
            correct: true,
          }),
        ).toEqual({ error: true });
        vi.stubEnv("CLIENTOPS_CONSULTATION_CONVERSION", "true");
        const conversion = await import("@/server/commands/consultation-conversion.server");
        const company = "Conversion fixture " + member;
        const conversionArgs = {
          outcome_receipt: interestedResult.receipt,
          company,
          enquiry: "Requested a written campaign proposal.",
        };
        const conflicting = randomUUID();
        await sql("insert into leads(id,company_name,contact_email) values($1,$2,$3)", [
          conflicting,
          company,
          member + "@example.invalid",
        ]);
        expect(await rpc(auth, "prepare_consultation_conversion", conversionArgs)).toEqual({
          status: "needs_reconciliation",
          saved: false,
        });
        await sql("delete from leads where id=$1", [conflicting]);
        const existing = randomUUID();
        if (decision === "link")
          await sql(
            "insert into leads(id,company_name,contact_email,contact_name,enquiry_text,assigned_to) values($1,$2,$3,'Sample Sparrow','Keep my original enquiry',$4)",
            [existing, company, member + "@example.invalid", actor],
          );
        const openConversion = async () => {
          const preview = await rpc(auth, "prepare_consultation_conversion", conversionArgs);
          expect(preview).toMatchObject({ status: "awaiting_browser", decision });
          return new URL(preview.review_url).searchParams.get("id")!;
        };
        const cancelled = await openConversion();
        expect(await conversion.reviewConversion(actor, cancelled, "cancel")).toEqual({
          kind: "cancelled",
        });
        await expect(conversion.reviewConversion(actor, cancelled, "save")).rejects.toThrow();
        const review = await openConversion();
        await expect(conversion.reviewConversion(randomUUID(), review, "save")).rejects.toThrow();
        const saved = await conversion.reviewConversion(actor, review, "save");
        expect(saved).toMatchObject({ kind: "saved", decision });
        expect(await conversion.reviewConversion(actor, review, "save")).toEqual(saved);
        if (saved.kind !== "saved") throw new Error("Expected a conversion receipt");
        expect(
          await rpc(auth, "get_consultation_conversion_receipt", { receipt: saved.receipt }),
        ).toEqual(saved);
        const linked = (
          await sql(
            "select l.id,l.enquiry_text from sales_consultation_leads sl join leads l on l.id=sl.lead_id where sl.member_id=$1",
            [member],
          )
        ).rows;
        expect(linked).toHaveLength(1);
        if (decision === "link")
          expect(linked[0]).toEqual({ id: existing, enquiry_text: "Keep my original enquiry" });
        else expect(linked[0].enquiry_text).toBe(conversionArgs.enquiry);
        vi.stubEnv("CLIENTOPS_CONSULTATION_SCOPES", "true");
        const scopes = await import("@/server/commands/consultation-scope.server");
        const plan = {
          conversion_receipt: saved.receipt,
          title: "WhatsApp campaign",
          objective: "Invite eligible contacts",
          invitation: "Draft one invitation",
          reminder: "Draft one reminder",
          currency: "HKD",
        };
        const openScope = async () => {
          const result = await rpc(auth, "prepare_consultation_scope", plan);
          expect(result).toMatchObject({
            status: "awaiting_browser",
            saved: false,
            blockers: ["Timeline", "Audience", "Kpi", "Budget", "Priced deliverable"],
          });
          return new URL(result.review_url).searchParams.get("id")!;
        };
        const cancelledScope = await openScope();
        expect(await scopes.reviewConsultationScope(actor, cancelledScope, "cancel")).toEqual({
          kind: "cancelled",
        });
        await expect(
          scopes.reviewConsultationScope(actor, cancelledScope, "save"),
        ).rejects.toThrow();
        const scopeReview = await openScope();
        expect(
          (await sql("select id from sales_briefs where lead_id=$1", [linked[0].id])).rowCount,
        ).toBe(0);
        const pendingScope = await scopes.reviewConsultationScope(actor, scopeReview);
        expect(pendingScope).toMatchObject({
          kind: "preview",
          scope: { budget: null, timeline: "", audience: "", kpi: "" },
        });
        await expect(
          scopes.reviewConsultationScope(randomUUID(), scopeReview, "save"),
        ).rejects.toThrow();
        const [firstScope, repeatScope] = await Promise.all([
          scopes.reviewConsultationScope(actor, scopeReview, "save"),
          scopes.reviewConsultationScope(actor, scopeReview, "save"),
        ]);
        expect(firstScope).toEqual(repeatScope);
        if (firstScope.kind !== "saved") throw Error("Missing scope receipt");
        expect(firstScope.scope.deliverables.map((item) => item.quantity)).toEqual([1, 1]);
        expect(
          await rpc(auth, "get_consultation_scope_receipt", { receipt: firstScope.receipt }),
        ).toEqual(firstScope);
        expect(
          (await sql("select id from sales_briefs where lead_id=$1", [linked[0].id])).rowCount,
        ).toBe(1);
        expect(await rpc(auth, "prepare_consultation_scope", plan)).toEqual({ error: true });
        if (decision === "create") {
          vi.stubEnv("CLIENTOPS_CONSULTATION_QUOTES", "true");
          const pricing = await import("@/server/commands/consultation-quote.server");
          const scope_receipt = firstScope.receipt;
          vi.stubEnv("CLIENTOPS_DEAL_FOLLOW_UP", "true");
          const followUp = async () => {
            const result = await rpc(auth, "get_daily_sales_briefing", { view: "deals" });
            expect(result.partial).toBe(false);
            return result.items;
          };
          expect(await followUp()).toMatchObject([
            { reason: "Campaign scope incomplete", next: expect.stringContaining("KPI") },
          ]);
          const quoteArgs = {
            scope_receipt,
            template: "Fimmick",
            payment_terms: "30 days",
            valid_until: "2099-05-20",
          };
          const readiness = await rpc(auth, "get_consultation_quote_readiness", { scope_receipt });
          expect(readiness).toMatchObject({
            status: "blocked",
            version: 1,
            blockers: ["Timeline", "Audience", "Kpi", "Budget", "Priced deliverable"],
          });
          expect(await rpc(auth, "prepare_consultation_quote", quoteArgs)).toMatchObject({
            status: "blocked",
          });
          const revision = await rpc(auth, "prepare_consultation_scope_revision", {
            scope_receipt,
            audience: "Synthetic consenting test segment",
            timeline: "One week apart in May",
            kpi: "Track registrations",
            budget: 8000,
            billable: ["WhatsApp invitation", "WhatsApp reminder"],
          });
          expect(revision).toMatchObject({ status: "awaiting_browser", kind: "revision" });
          const revisionId = new URL(revision.review_url).searchParams.get("id")!;
          expect(await pricing.reviewConsultationPricing(actor, revisionId, "save")).toMatchObject({
            status: "saved",
            version: 2,
          });
          expect(await rpc(auth, "prepare_consultation_quote", quoteArgs)).toMatchObject({
            status: "rates_need_review",
          });
          const invitationRate = randomUUID();
          expect(await followUp()).toMatchObject([{ reason: "Scope ready for quotation" }]);
          await sql(
            "insert into pricing_templates(id,service,currency,unit_price) values($1,'WhatsApp invitation','HKD',3200)",
            [invitationRate],
          );
          try {
            const makeQuote = async () => {
              const output = await rpc(auth, "prepare_consultation_quote", {
                ...quoteArgs,
                reminder_custom_rate: {
                  amount: 1200,
                  reason: "No catalogue rate for this fixture",
                },
              });
              expect(output).toMatchObject({ status: "awaiting_browser", kind: "quote" });
              return new URL(output.review_url).searchParams.get("id")!;
            };
            const stale = await makeQuote();
            await sql("update pricing_templates set unit_price=3000 where id=$1", [invitationRate]);
            await expect(pricing.reviewConsultationPricing(actor, stale, "save")).rejects.toThrow();
            const fresh = await makeQuote();
            const savedQuote = await pricing.reviewConsultationPricing(actor, fresh, "save");
            expect(savedQuote).toMatchObject({
              status: "saved",
              quote_status: "draft",
              issued: false,
              total: 4200,
            });
            expect(await pricing.reviewConsultationPricing(actor, fresh, "save")).toEqual(
              savedQuote,
            );
            const blocked = await followUp();
            expect(blocked).toMatchObject([
              {
                reason: "No eligible manager assigned",
                group: "my_actions",
                action_url: expect.stringContaining("/quotes/"),
              },
            ]);
            const link = blocked[0].action_url;
            const id = link.split("/").pop();
            const otherBriefing = await rpc(context(otherId, "sales"), "get_daily_sales_briefing", {
              reference: blocked[0].reference,
            });
            expect(otherBriefing.items).toEqual([]);
            await sql("update profiles set manager_profile_id=$2 where id=$1", [actor, managerId]);
            expect(await followUp()).toMatchObject([
              { reason: "Draft ready for manager review", action_url: link },
            ]);
            await sql("update sales_briefs set version=version+1 where lead_id=$1", [linked[0].id]);
            expect(await followUp()).toMatchObject([{ reason: "Draft needs review" }]);
            await sql("update sales_briefs set version=version-1 where lead_id=$1", [linked[0].id]);
            const current = await getSalesReview(auth, id);
            const confirmation = { id, assignedTo: managerId, expectedDigest: current!.digest };
            const submitted = await requestQuoteApprovalCommand(auth, confirmation);
            try {
              expect((await requestQuoteApprovalCommand(auth, confirmation)).id).toBe(submitted.id);
              expect(await followUp()).toMatchObject([
                { reason: "Pending review", group: "waiting_on_others", action_url: link },
              ]);
            } finally {
              await sql("delete from human_approvals where id=$1", [submitted.id]);
            }
            expect(
              (await sql("select id from quotes where lead_id=$1", [linked[0].id])).rowCount,
            ).toBe(1);
          } finally {
            await sql("delete from pricing_templates where id=$1", [invitationRate]);
          }
        }
        expect(
          (
            await sql("select outcome from callback_outcomes where task_id=$1 order by version", [
              task,
            ])
          ).rows,
        ).toEqual([{ outcome: "no_answer" }, { outcome: "interested" }]);
        const corrected = await prepare(
          { outcome: "stop_contact", summary: "Corrected at the salesperson's request" },
          true,
        );
        expect(await reviewOutcome(actor, corrected, "save")).toMatchObject({ kind: "saved" });
        expect(
          (
            await sql(
              "select channel from callback_contact_holds where member_id=$1 order by channel",
              [member],
            )
          ).rows,
        ).toEqual([{ channel: "email" }, { channel: "member" }]);
        expect(
          (
            await sql(
              "select correction_of from callback_outcomes where task_id=$1 and version=3",
              [task],
            )
          ).rows[0].correction_of,
        ).toBe(2);
        expect((await sql("select status from tasks where id=$1", [task])).rows[0].status).toBe(
          "done",
        );
        expect((await sql("select 1 from leads where assigned_to=$1", [actor])).rowCount).toBe(1);
        expect(
          (await sql("select 1 from callback_task_links where actor_id=$1", [actor])).rowCount,
        ).toBe(1);
        expect(JSON.stringify(receipts)).not.toContain("Asked about a campaign");
      } finally {
        consent.mockRestore();
        await sql("delete from consultation_quote_reviews where owner_id=$1", [actor]);
        await sql(
          "delete from sales_quote_reviews where quote_id in (select id from quotes where created_by=$1)",
          [actor],
        );
        await sql("delete from quotes where created_by=$1", [actor]);
        await sql("delete from consultation_scope_reviews where owner_id=$1", [actor]);
        // The fixture's scope versions are immutable through normal commands.
        await sql("delete from sales_briefs where created_by=$1", [actor]).catch(async () => {
          const cleanup = await db().connect();
          try {
            await cleanup.query("begin");
            await cleanup.query(
              "alter table sales_brief_versions disable trigger sales_brief_history",
            );
            await cleanup.query("delete from sales_brief_versions where created_by=$1", [actor]);
            await cleanup.query("delete from sales_briefs where created_by=$1", [actor]);
            await cleanup.query(
              "alter table sales_brief_versions enable trigger sales_brief_history",
            );
            await cleanup.query("commit");
          } catch (error) {
            await cleanup.query("rollback");
            throw error;
          } finally {
            cleanup.release();
          }
        });
        await sql("delete from consultation_conversion_reviews where owner_id=$1", [actor]);
        await sql("delete from sales_consultation_leads where member_id=$1", [member]);
        await sql("delete from leads where assigned_to=$1 or company_name=$2", [
          actor,
          "Conversion fixture " + member,
        ]);
        await sql("delete from callback_contact_holds where member_id=$1", [member]);
        await sql("delete from callback_outcomes where actor_id=$1", [actor]);
        await sql("delete from callback_outcome_reviews where actor_id=$1", [actor]);
        await sql("delete from callback_task_links where actor_id=$1", [actor]);
        await sql("delete from callback_reviews where actor_id=$1", [actor]);
        await sql("delete from command_receipts where actor_id=$1", [actor]);
        await sql("delete from tasks where assigned_to=$1", [actor]);
        await sql("delete from campaign_sessions where id=$1", [session]);
        await sql("delete from campaign_members where id=$1", [member]);
        await sql("delete from campaigns where id=$1", [campaign]);
        await sql("delete from profiles where id=$1", [actor]);
        vi.unstubAllEnvs();
      }
    },
    90000,
  );
  it("replays a historical callback outcome once, rejects a stale review and completes without creating a lead", async () => {
    useNativeOAuth();
    const actor = randomUUID(),
      campaign = randomUUID(),
      session = randomUUID(),
      member = randomUUID(),
      task = randomUUID();
    const campaignName = "Historical callback " + member.slice(0, 8);
    const sql = (statement: string, args: unknown[] = []) =>
      db().query<Record<string, unknown>>(statement, args);
    const auth = context(actor, "sales");
    const { createHash } = await import("node:crypto");
    const linkAccess = await import("../lead-draft-access.server");
    const consent = vi.spyOn(linkAccess, "leadConsent").mockResolvedValue("a".repeat(64));
    const { linkHistoricalCallback } = await import("@/server/commands/campaign-callbacks.server");
    const { reviewOutcome } = await import("@/server/commands/callback-outcomes.server");
    const issuer = "https://uat.neon.tech/clientops_uat/auth";
    const choices = async () => {
      const result = await rpc(auth, "list_my_callback_outcomes");
      const choice = result.items.find(
        (item: { campaign: string }) => item.campaign === campaignName,
      );
      if (!choice) throw Error("Missing historical callback choice");
      return choice.reference as string;
    };
    try {
      await sql(
        "insert into profiles(id,name,email,status,role,timezone) values($1,'Historical outcome fixture',$2,'active','sales','Asia/Singapore')",
        [actor, actor + "@example.invalid"],
      );
      await sql(
        "insert into campaign_pilot_access(profile_id,can_prepare,can_reconcile,expires_at) values($1,true,true,now()+interval '1 day')",
        [actor],
      );
      await sql(
        "insert into campaigns(id,name,type,status,owner) values($1,$2,'webinar','active',$3)",
        [campaign, campaignName, actor],
      );
      await sql(
        "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$2,'Operator check · 12 Dec 2026 [synthetic]',now()-interval '3 hours',now()-interval '2 hours','Asia/Singapore')",
        [session, campaign],
      );
      await sql(
        "insert into campaign_members(id,campaign_id,follow_up_owner,follow_up_status) values($1,$2,$3,'task_created')",
        [member, campaign, actor],
      );
      await sql(
        "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation) values($1,$2,$3,'registered','attended',true)",
        [session, campaign, member],
      );
      await sql(
        "insert into tasks(id,title,description,assigned_to,due_date,status) values($1,'Consultation · Operator check · 12 Dec 2026','Pilot guest 1\\nCampaign member: '||$2::text,$3,'2026-12-14','open')",
        [task, member, actor],
      );
      for (const [name, value] of Object.entries({
        CLIENTOPS_CAMPAIGN_PILOT: "true",
        CLIENTOPS_SALES_PILOT: "true",
        CLIENTOPS_LEAD_DRAFTS: "true",
        CLIENTOPS_LEAD_DRAFT_OWNER: actor,
        CLIENTOPS_LEAD_DRAFT_CLIENT: createHash("sha256").update("grok-uat").digest("hex"),
        CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
        CLIENTOPS_CALLBACK_OUTCOMES: "true",
        CLIENTOPS_CALLBACK_PREVIEW: "true",
        NEON_AUTH_URL: issuer,
        CLIENTOPS_CALLBACK_ISSUER_PIN: issuer,
        CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
        CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
      }))
        vi.stubEnv(name, value);
      expect(await linkHistoricalCallback(actor, task)).toMatchObject({ status: "linked" });
      const tool = "list_my_callback_outcomes";
      const action_reference = refFor(actor, "task:" + task);
      const reference = await choices();
      const prepare = "prepare_callback_outcome";
      const details = { outcome: "not_interested", summary: "No further call" };
      const fields = async (name: string) =>
        (await rpc(auth)).find((entry: { name: string }) => entry.name === name).inputSchema
          .properties;
      vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "false");
      expect(await fields(tool)).not.toHaveProperty("action_reference");
      expect(await fields(prepare)).not.toHaveProperty("action_reference");
      expect(await rpc(auth, tool, { action_reference })).toEqual({ error: true });
      expect(await rpc(auth, prepare, { action_reference, reference, details })).toEqual({
        error: true,
      });
      vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
      expect(await fields(tool)).toHaveProperty("action_reference");
      expect(await fields(prepare)).toHaveProperty("action_reference");
      for (const args of [
        { action_reference: action_reference.slice(-6) },
        { action_reference: "CB-ABC123" },
        { action_reference: "A".repeat(24) },
        { action_reference, receipt: randomUUID() },
        { action_reference, review_id: randomUUID() },
        { review_id: randomUUID(), receipt: randomUUID() },
        { action_reference, review_id: "invalid", receipt: randomUUID() },
        { action_reference, extra: true },
      ])
        expect(await rpc(auth, tool, args)).toEqual({ error: true });
      expect(await rpc(auth, prepare, { action_reference, details })).toEqual({ error: true });
      expect(await rpc(auth, prepare, { action_reference, reference })).toEqual({ error: true });
      expect(
        await rpc(auth, tool, { action_reference: refFor("other", "task:" + task) }),
      ).toMatchObject({ status: "unavailable" });
      expect(await rpc(auth, tool, { action_reference }, "oauth", "another-reader")).toEqual({
        error: true,
      });
      const callLater = await rpc(auth, "prepare_callback_outcome", {
        reference,
        details: {
          outcome: "call_later",
          summary: "Requested a follow-up after the consultation.",
          next_date: "2099-12-20",
        },
      });
      expect(callLater.status).toBe("awaiting_browser");
      const callLaterId = new URL(callLater.review_url).searchParams.get("id")!;
      const firstSave = await reviewOutcome(actor, callLaterId, "save");
      const replaySave = await reviewOutcome(actor, callLaterId, "save");
      expect(replaySave).toEqual(firstSave);
      expect(firstSave.kind).toBe("saved");
      if (firstSave.kind !== "saved") return;
      expect(
        (await sql("select status,due_date::text due from tasks where id=$1", [task])).rows[0],
      ).toEqual({ status: "in_progress", due: "2099-12-20" });
      expect(
        (await sql("select count(*)::int count from callback_outcomes where task_id=$1", [task]))
          .rows[0].count,
      ).toBe(1);
      expect(
        (
          await sql(
            "select count(*)::int count from command_receipts where actor_id=$1 and scope='campaign.callback.outcome' and idempotency_key=$2",
            [actor, callLaterId],
          )
        ).rows[0].count,
      ).toBe(1);
      expect(
        (
          await sql("select state,receipt_id from callback_outcome_reviews where id=$1", [
            callLaterId,
          ])
        ).rows[0],
      ).toEqual({ state: "saved", receipt_id: firstSave.receipt });

      const stale = await rpc(auth, "prepare_callback_outcome", {
        reference: await choices(),
        details: {
          outcome: "call_later",
          summary: "Requested another follow-up.",
          next_date: "2099-12-21",
        },
      });
      expect(stale.status).toBe("awaiting_browser");
      const staleId = new URL(stale.review_url).searchParams.get("id")!;
      await sql("update tasks set due_date='2099-12-25' where id=$1", [task]);
      await expect(reviewOutcome(actor, staleId, "save")).rejects.toThrow();
      expect(
        (await sql("select count(*)::int count from callback_outcomes where task_id=$1", [task]))
          .rows[0].count,
      ).toBe(1);
      await sql("update tasks set due_date='2099-12-20' where id=$1", [task]);

      const interested = await rpc(auth, "prepare_callback_outcome", {
        reference: await choices(),
        details: {
          outcome: "interested",
          summary: "Asked about a campaign",
          budget: "50000",
          currency: "HKD",
        },
      });
      expect(interested.status).toBe("awaiting_browser");
      const interestedId = new URL(interested.review_url).searchParams.get("id")!;
      const interestedSave = await reviewOutcome(actor, interestedId, "save");
      expect(interestedSave.kind).toBe("saved");
      if (interestedSave.kind !== "saved") throw Error("Missing completed receipt");
      const first = { action_reference, review_id: callLaterId, receipt: firstSave.receipt };
      const historical = {
        status: "saved",
        version: 1,
        task_status: "in_progress",
        due: "2099-12-20",
        outcome: "call_later",
        qualification_review: false,
        receipt: firstSave.receipt,
      };
      expect(await rpc(auth, tool, { receipt: firstSave.receipt })).toEqual(historical);
      expect(await rpc(auth, tool, first)).toEqual({ ...historical, ...first });
      expect(await rpc(auth, tool, { ...first, review_id: interestedId })).toMatchObject({
        status: "unavailable",
      });
      expect(await rpc(auth, tool, { action_reference })).toMatchObject({ status: "unavailable" });
      expect(
        await rpc(auth, tool, {
          action_reference,
          review_id: interestedId,
          receipt: interestedSave.receipt,
        }),
      ).toMatchObject({
        status: "saved",
        version: 2,
        task_status: "done",
        due: null,
        outcome: "interested",
      });
      consent.mockResolvedValue("b".repeat(64));
      expect(await rpc(auth, tool, first)).toMatchObject({ status: "unavailable" });
      consent.mockResolvedValue("a".repeat(64));
      for (const change of [{ version: 2 }, { outcome: "interested" }]) {
        await sql("update command_receipts set result=result || $2::jsonb where id=$1", [
          first.receipt,
          change,
        ]);
        expect(await rpc(auth, tool, first)).toMatchObject({ status: "unavailable" });
        await sql("update command_receipts set result=result || $2::jsonb where id=$1", [
          first.receipt,
          { version: 1, outcome: "call_later" },
        ]);
      }
      await sql("update command_receipts set idempotency_key=$2 where id=$1", [
        first.receipt,
        randomUUID(),
      ]);
      expect(await rpc(auth, tool, first)).toMatchObject({ status: "unavailable" });
      expect(
        (await sql("select status,due_date::text due from tasks where id=$1", [task])).rows[0],
      ).toEqual({ status: "done", due: null });
      expect(
        (
          await sql("select outcome from callback_outcomes where task_id=$1 order by version", [
            task,
          ])
        ).rows,
      ).toEqual([{ outcome: "call_later" }, { outcome: "interested" }]);
      expect(
        (
          await sql(
            "select count(*)::int count from leads where campaign_member_id=$1 or source_campaign_id=$2",
            [member, campaign],
          )
        ).rows[0].count,
      ).toBe(0);
      expect(
        (
          await sql("select count(*)::int count from sales_consultation_leads where member_id=$1", [
            member,
          ])
        ).rows[0].count,
      ).toBe(0);
      expect(
        (
          await sql(
            "select count(*)::int count from campaign_outreach_drafts where campaign_id=$1",
            [campaign],
          )
        ).rows[0].count,
      ).toBe(0);
      expect(
        (
          await sql(
            "select count(*)::int count from campaign_delivery_events where campaign_id=$1",
            [campaign],
          )
        ).rows[0].count,
      ).toBe(0);
    } finally {
      await sql("delete from callback_contact_holds where member_id=$1", [member]);
      await sql("delete from callback_outcomes where actor_id=$1", [actor]);
      await sql("delete from callback_outcome_reviews where actor_id=$1", [actor]);
      await sql("delete from callback_task_links where actor_id=$1", [actor]);
      await sql("delete from command_receipts where actor_id=$1", [actor]);
      await sql("delete from tasks where assigned_to=$1", [actor]);
      await sql("delete from campaign_participation where campaign_id=$1", [campaign]);
      await sql("delete from campaign_members where id=$1", [member]);
      await sql("delete from campaign_sessions where id=$1", [session]);
      await sql("delete from campaigns where id=$1", [campaign]);
      await sql("delete from campaign_pilot_access where profile_id=$1", [actor]);
      await sql("delete from profiles where id=$1", [actor]);
      consent.mockRestore();
      vi.unstubAllEnvs();
    }
  }, 90000);

  it("campaign operations bind reports to the owner, suppress premature follow-ups and remove personal details", async () => {
    useNativeOAuth();
    const actor = randomUUID(),
      c = randomUUID(),
      s = randomUUID(),
      later = randomUUID(),
      other = randomUUID();
    const person = context(actor, "sales");
    const { createHash } = await import("node:crypto");
    const client = createHash("sha256").update("grok-uat").digest("hex");
    const sql = (q: string, args: unknown[] = [actor]) => db().query(q, args);
    const gate = await import("../lead-draft-access.server");
    const consent = vi.spyOn(gate, "leadConsent").mockResolvedValue("a".repeat(64));
    const name = "get_campaign_operations";
    const catalog = async (who = person, kind: "personal" | "oauth" = "oauth") =>
      (await rpc(who, undefined, undefined, kind)).map((t: { name: string }) => t.name);
    try {
      await sql(
        "insert into profiles(id,name,email,status,role,timezone)values($1,'Test Operator',$2,'active','sales','Asia/Hong_Kong')",
        [actor, actor + "@example.invalid"],
      );
      await sql("insert into campaign_pilot_access values($1,true,true,now()+interval '2 days')");
      await sql(
        "insert into campaigns(id,name,type,status,owner)values($1,'Demo webinar','webinar','active',$2)",
        [c, actor],
      );
      await sql(
        "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone)values($1,$2,'Winter training',now()-interval '3 hours',now()-interval '1 hour','Asia/Hong_Kong'),($3,$2,'Spring training',now()+interval '2 days',now()+interval '3 days','Asia/Hong_Kong')",
        [s, c, later],
      );
      for (const [k, v] of Object.entries({
        CLIENTOPS_CAMPAIGN_PILOT: "true",
        CLIENTOPS_CALLBACK_PREVIEW: "true",
        CLIENTOPS_SALES_PILOT: "true",
        CLIENTOPS_LEAD_DRAFTS: "true",
        CLIENTOPS_LEAD_DRAFT_OWNER: actor,
        CLIENTOPS_LEAD_DRAFT_CLIENT: client,
        CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
        NEON_AUTH_URL: "https://uat.neon.tech/clientops_uat/auth",
        CLIENTOPS_CALLBACK_ISSUER_PIN: "https://uat.neon.tech/clientops_uat/auth",
        CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
        CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
      }))
        vi.stubEnv(k, v);
      expect(await catalog()).not.toContain(name);
      vi.stubEnv("CLIENTOPS_CAMPAIGN_OPERATIONS", "true");
      expect(await catalog()).toContain(name);
      expect(await catalog(context(other, "sales"))).not.toContain(name);
      expect(await catalog(person, "personal")).not.toContain(name);
      const op = await import("@/server/commands/campaign-operations.server");
      const upcoming = await rpc(person, name, {
        campaign_name: "Demo webinar",
        session: "Spring training",
      });
      expect(upcoming.stage).toBe("upcoming");
      expect(upcoming.steps.map((v: { purpose: string }) => v.purpose)).toEqual([
        "invitation",
        "logistics",
      ]);
      expect((await rpc(person, name, { campaign_name: "Demo webinar" })).status).toBe(
        "choose_session",
      );
      expect(await rpc(person, name, { campaign_id: c, session_id: s, send: true })).toEqual({
        error: true,
      });
      const read = () => rpc(person, name, { campaign_id: c, session_id: s });
      const registration = "registrant_id,email,contact_name,status,source_at,consultation\n";
      const records = [
        "alpha,alpha@example.invalid,Ada Example,registered,2026-01-01T00:00:00Z,yes",
        "beta,beta@example.invalid,Beta Example,registered,2026-01-01T00:00:00Z,no",
        "gamma,gamma@example.invalid,Gamma Example,registered,2026-01-01T00:00:00Z,no",
        "delta,delta@example.invalid,Delta Example,cancelled,2026-01-01T00:00:00Z,yes",
      ];
      const preview = await op.previewRoster(
        actor,
        c,
        s,
        "registration",
        registration + [...records, records[0]].join("\n"),
      );
      expect(preview.skipped).toBe(1);
      expect((await read()).participation.registered).toBe(0);
      await expect(
        op.commitRoster(other, c, s, "registration", preview.sessionId, preview.previewHash),
      ).rejects.toThrow();
      await expect(
        op.commitRoster(actor, c, later, "registration", preview.sessionId, preview.previewHash),
      ).rejects.toThrow();
      await expect(
        op.commitRoster(actor, c, s, "attendance", preview.sessionId, preview.previewHash),
      ).rejects.toThrow();
      const confirm = () =>
        op.commitRoster(actor, c, s, "registration", preview.sessionId, preview.previewHash);
      expect((await confirm()).state).toBe("completed");
      expect((await confirm()).state).toBe("completed");
      const attendance = await op.previewRoster(
        actor,
        c,
        s,
        "attendance",
        registration +
          [
            "alpha,alpha@example.invalid,Ada Example,attended,2026-01-02T00:00:00Z,",
            "beta,beta@example.invalid,Beta Example,no_show,2026-01-02T00:00:00Z,",
            "gamma,gamma@example.invalid,Gamma Example,unknown,2026-01-02T00:00:00Z,",
            "walk,walk@example.invalid,Walk Example,attended,2026-01-02T00:00:00Z,",
          ].join("\n"),
      );
      await op.commitRoster(
        actor,
        c,
        s,
        "attendance",
        attendance.sessionId,
        attendance.previewHash,
      );
      const partial = await read();
      expect(partial.participation).toMatchObject({
        registered: 4,
        cancelled: 1,
        active: 3,
        walkIns: 1,
        attendedRegistered: 1,
        noShow: null,
        consultationRequests: 1,
      });
      expect(partial.steps).toHaveLength(0);
      await expect(
        op.finalizeRoster(actor, c, s, partial.participation.reportVersion - 1),
      ).rejects.toThrow();
      await op.finalizeRoster(actor, c, s, partial.participation.reportVersion);
      const final = await read();
      expect(final.participation).toMatchObject({ reportComplete: true, noShow: 1, unresolved: 1 });
      expect(final.stage).toBe("followup");
      expect(final.steps.map((v: { purpose: string }) => v.purpose)).toEqual([
        "thanks",
        "recording",
      ]);
      expect(final.steps[0].eligible.email).toBe(0);
      expect(final.campaign_id).toBe(c);
      expect(final.session_id).toBe(s);
      expect(final.callbacks).toHaveLength(1);
      expect(final.callbacks[0].code).toMatch(/^CB-/);
      expect(JSON.stringify(final)).not.toMatch(
        /example.invalid|Ada Example|Beta Example|Walk Example/,
      );
      expect(final.workspace_url).toContain("/api/campaign-operations?");
      vi.stubEnv("CLIENTOPS_CAMPAIGN_MESSAGE_REVIEWS", "true");
      const messages = await import("@/server/commands/message-review.server");
      const prepare = "prepare_campaign_messages";
      const copy = {
        campaign_id: c,
        session_id: s,
        purpose: "thanks",
        email_subject: "Thanks for joining",
        email_body: "Thank you for joining. Reply to opt out.",
        whatsapp_body: "Thanks for joining. Reply STOP to opt out.",
        call_to_action: "Reply for details",
        timing: "After verified attendance",
      };
      expect(await rpc(person, prepare, { ...copy, send: true })).toEqual({ error: true });
      expect(await rpc(person, prepare, { ...copy, purpose: "logistics" })).toEqual({
        error: true,
      });
      expect(await rpc(person, prepare, { ...copy, session_id: later })).toEqual({ error: true });
      const start = async () => {
        const v = await rpc(person, prepare, copy);
        expect(v).toMatchObject({ status: "awaiting_browser", sent: false, scheduled: false });
        expect(v.review_url).toContain("/api/campaign-message-review?id=");
        return new URL(v.review_url).searchParams.get("id")!;
      };
      const decide = (id: string) => messages.reviewMessages(actor, id, "save");
      const dead = await start();
      await messages.reviewMessages(actor, dead, "cancel");
      await expect(decide(dead)).rejects.toThrow();
      const stale = await start();
      await sql("update campaign_sessions set report_version=report_version+1 where id=$1", [s]);
      await expect(decide(stale)).rejects.toThrow();
      await sql(
        "insert into campaign_channel_permissions(endpoint,channel,purpose,permitted,source) values('alpha@example.invalid','email','thanks',true,'test')",
        [],
      );
      expect((await read()).steps[0].eligible.email).toBe(1);
      const staleAudience = await start();
      await sql(
        "update campaign_channel_permissions set withdrawn_at=now() where endpoint='alpha@example.invalid' and purpose='thanks'",
        [],
      );
      await expect(decide(staleAudience)).rejects.toThrow();
      expect((await read()).steps[0].reasons.suppressed).toBe(1);
      const expiredCopy = await start();
      await sql(
        "update campaign_message_reviews set expires_at=now()-interval '1 second' where id=$1",
        [expiredCopy],
      );
      await expect(decide(expiredCopy)).rejects.toThrow();
      const old = await start(),
        active = await start();
      await expect(decide(old)).rejects.toThrow();
      await expect(messages.reviewMessages(other, active, "save")).rejects.toThrow();
      consent.mockResolvedValueOnce("c".repeat(64));
      await expect(decide(active)).rejects.toThrow();
      const view = await messages.reviewMessages(actor, active);
      expect(view.copy?.subject).toBe(copy.email_subject);
      expect(
        (await sql("select id from campaign_outreach_drafts where owner_id=$1")).rowCount,
      ).toBe(0);
      const [first, second] = await Promise.all([decide(active), decide(active)]);
      expect(first.receipt).toBeTruthy();
      expect(first.receipt).toBe(second.receipt);
      await sql(
        "update campaign_message_reviews set expires_at=now()-interval '1 minute' where id=$1",
        [active],
      );
      expect((await messages.reviewMessages(actor, active)).receipt).toBe(first.receipt);
      const saved = await rpc(person, "list_campaign_messages", { campaign_id: c, session_id: s });
      expect(saved.items).toEqual([
        expect.objectContaining({
          version: 1,
          email_body: copy.email_body,
          whatsapp_body: copy.whatsapp_body,
          receipt: first.receipt,
        }),
      ]);
      expect(JSON.stringify(saved)).not.toContain("example.invalid");
      expect(
        (await sql("select id from campaign_outreach_drafts where owner_id=$1")).rowCount,
      ).toBe(1);
      expect(
        (
          await sql(
            "select id from command_receipts where actor_id=$1 and scope='campaign.message.draft'",
          )
        ).rowCount,
      ).toBe(1);
      expect(
        (await sql("select 1 from campaign_delivery_events where campaign_id=$1", [c])).rowCount,
      ).toBe(0);
      expect((await sql("select id from tasks where assigned_to=$1")).rowCount).toBe(0);
      expect(
        (await sql("select 1 from campaign_delivery_events where campaign_id=$1", [c])).rowCount,
      ).toBe(0);
      await sql(
        "update campaign_pilot_access set expires_at=now()-interval '1 minute' where profile_id=$1",
      );
      expect(await read()).toEqual({ error: true });
    } finally {
      consent.mockRestore();
      if ((await sql("select to_regclass('campaign_message_reviews') as tbl", [])).rows[0].tbl)
        await sql("delete from campaign_message_reviews where owner_id=$1");
      await sql("delete from command_receipts where actor_id=$1");
      await sql("delete from import_sessions where actor_profile_id=$1");
      await sql(
        "delete from campaign_channel_permissions where endpoint='alpha@example.invalid' and source='test'",
        [],
      );
      await sql("delete from campaign_sessions where campaign_id=$1", [c]);
      await sql("delete from campaign_members where campaign_id=$1", [c]);
      await sql("delete from campaigns where id=$1", [c]);
      await sql("delete from profiles where id=$1");
      vi.unstubAllEnvs();
    }
  }, 90000);

  it("builds a read-only renewal preview from owned evidence and selected active rates", async () => {
    useNativeOAuth();
    vi.stubEnv("CLIENTOPS_SALES_PILOT", "true");
    vi.stubEnv("CLIENTOPS_CAMPAIGN_PILOT", "true");
    vi.stubEnv("CLIENTOPS_RENEWAL_PLANNER", "true");
    const renewal = await import("@/server/native-ops/renewal-planning.server");
    const accountId = randomUUID(),
      clientId = randomUUID(),
      productId = randomUUID(),
      engagementId = randomUUID(),
      campaignId = randomUUID(),
      campaignSessionId = randomUUID(),
      rateId = randomUUID(),
      firstMember = randomUUID(),
      secondMember = randomUUID();
    try {
      await db().query(
        "insert into accounts(id,name,account_owner) values($1,'Renewal UAT account',$2)",
        [accountId, salesId],
      );
      await db().query(
        "insert into clients(id,company_name,account_id,account_owner) values($1,'Renewal UAT client',$2,$3)",
        [clientId, accountId, salesId],
      );
      await db().query(
        "insert into products(id,name,billing_type) values($1,'UAT retainer','retainer')",
        [productId],
      );
      await db().query(
        `insert into engagements(id,client_id,product_id,owner,value,billing_period,start_date,renewal_date,status,health_score,renewal_risk,last_touch_at)
         values($1,$2,$3,$4,5000,'monthly','2026-01-01','2027-01-10','active',55,'medium','2026-10-01')`,
        [engagementId, clientId, productId, salesId],
      );
      await db().query(
        "insert into pricing_templates(id,service,currency,unit_price,active) values($1,'UAT renewal workshop','HKD',2500,true)",
        [rateId],
      );
      await db().query(
        "insert into campaigns(id,name,type,status,owner) values($1,'UAT campaign','webinar','completed',$2)",
        [campaignId, salesId],
      );
      await db().query(
        "insert into campaign_sessions(id,campaign_id,title,timezone,starts_at,ends_at,finalized_at) values($1,$2,'UAT session','Asia/Singapore',now()-interval '2 days',now()-interval '2 days'+interval '1 hour',now())",
        [campaignSessionId, campaignId],
      );
      await db().query(
        "insert into campaign_members(id,campaign_id,account_id) values($1,$2,$3),($4,$2,$3)",
        [firstMember, campaignId, accountId, secondMember],
      );
      await db().query(
        `insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation)
         values($1,$2,$3,'registered','attended',true),($1,$2,$4,'registered','attended',false)`,
        [campaignSessionId, campaignId, firstMember, secondMember],
      );
      const now = new Date("2026-12-15T04:00:00Z");
      const choices = await renewal.planRenewal(sales, {}, now);
      expect(JSON.stringify(choices)).toContain(clientId);
      expect(
        JSON.stringify(await renewal.planRenewal(context(otherId, "sales"), {}, now)),
      ).not.toContain(clientId);
      const before = (
        await db().query(
          `select (select count(*)::int from quotes) quotes,(select count(*)::int from tasks) tasks,
         (select count(*)::int from notifications) notifications,(select count(*)::int from command_receipts) receipts`,
        )
      ).rows[0];
      const preview = (await renewal.planRenewal(
        sales,
        {
          engagement_id: engagementId,
          goal: "expand",
          rate_lines: [{ rate_id: rateId, quantity: 2 }],
          planned_budget: 6000,
        },
        now,
      )) as Record<string, unknown> & { possible_plays: Array<{ id: string }> };
      expect(preview).toMatchObject({
        status: "preview",
        read_only: true,
        saved: false,
        counts_as_forecast: false,
        local_date: "2026-12-15",
        engagement: {
          engagement_id: engagementId,
          renewal_window: "30",
          recorded_renewal_risk: "medium",
          stale_touch: true,
        },
        baseline: { status: "unavailable" },
        delivery_evidence: {
          status: "recorded",
          campaigns: [
            {
              campaign_id: campaignId,
              sessions: 1,
              counts: {
                registered: 2,
                confirmed_attended: 2,
                explicit_consultation_interest: 1,
              },
              evidence_status: "recorded",
            },
          ],
        },
        estimate: {
          read_only: true,
          estimate_only: true,
          state: "available",
          currency: "HKD",
          total: 5000,
          planned_budget: 6000,
          budget_variance: 1000,
          budget_over: false,
        },
      });
      expect(preview.possible_plays.map((play: { id: string }) => play.id)).toEqual([
        "expand_after_interest",
        "right_size",
        "re_engage",
      ]);
      expect(JSON.stringify(preview)).not.toContain("firstMember");
      expect(JSON.stringify(preview)).not.toMatch(/raw_email|raw_phone|notes/);
      const after = (
        await db().query(
          `select (select count(*)::int from quotes) quotes,(select count(*)::int from tasks) tasks,
         (select count(*)::int from notifications) notifications,(select count(*)::int from command_receipts) receipts`,
        )
      ).rows[0];
      expect(after).toEqual(before);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30000);

  it("resolves an owned accepted baseline and keeps incomplete renewal evidence unknown", async () => {
    useNativeOAuth();
    vi.stubEnv("CLIENTOPS_SALES_PILOT", "true");
    vi.stubEnv("CLIENTOPS_CAMPAIGN_PILOT", "true");
    vi.stubEnv("CLIENTOPS_RENEWAL_PLANNER", "true");
    const { createHash } = await import("node:crypto");
    const readerClient = createHash("sha256").update("grok-uat").digest("hex");
    for (const [key, value] of Object.entries({
      CLIENTOPS_LEAD_DRAFTS: "true",
      CLIENTOPS_LEAD_DRAFT_OWNER: salesId,
      CLIENTOPS_LEAD_DRAFT_CLIENT: readerClient,
      CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
      NEON_AUTH_URL: "https://uat.neon.tech/clientops_uat/auth",
      CLIENTOPS_CALLBACK_ISSUER_PIN: "https://uat.neon.tech/clientops_uat/auth",
      CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
      CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
    }))
      vi.stubEnv(key, value);
    const renewal = await import("@/server/native-ops/renewal-planning.server");
    const suffix = randomUUID().slice(0, 8);
    const accountId = randomUUID(),
      clientId = randomUUID(),
      otherClientId = randomUUID(),
      productId = randomUUID(),
      engagementId = randomUUID(),
      rateId = randomUUID(),
      baselineQuoteId = randomUUID(),
      otherClientQuoteId = randomUUID(),
      secondQuoteId = randomUUID(),
      jobId = randomUUID(),
      campaignId = randomUUID(),
      sessionId = randomUUID(),
      firstMember = randomUUID(),
      secondMember = randomUUID();
    const service = "UAT renewal strategy " + suffix;
    const jobNumber = "J5A-" + suffix;
    const pricing = [
      {
        service,
        quantity: 2,
        rateId,
        standard: 2500,
        gross: 2500,
        discount: 0,
        exception: false,
      },
    ];
    const createAcceptedQuote = async (
      id: string,
      forClientId: string,
      number: string,
      quotePricing: unknown,
      total: number,
    ) => {
      const briefId = randomUUID(),
        versionId = randomUUID();
      await db().query(
        "insert into sales_briefs(id,client_id,created_by,version) values($1,$2,$3,1)",
        [briefId, forClientId, salesId],
      );
      await db().query(
        "insert into sales_brief_versions(brief_id,version,scope,created_by) values($1,1,'{}'::jsonb,$2)",
        [briefId, salesId],
      );
      await db().query(
        `insert into quotes(id,number,sales_brief_id,client_id,account_id,status,total_value,currency,created_by,accepted_at)
         values($1,$2,$3,$4,$5,'accepted',$6,'HKD',$7,now())`,
        [id, number, briefId, forClientId, accountId, total, salesId],
      );
      await db().query(
        `insert into quote_versions(id,quote_id,version_number,reason,snapshot,created_by)
         values($1,$2,1,'accepted','{}'::jsonb,$3)`,
        [versionId, id, salesId],
      );
      await db().query("update quotes set accepted_version_id=$1 where id=$2", [versionId, id]);
      await db().query(
        `insert into sales_quote_reviews(quote_id,brief_id,brief_version,over_budget,pricing)
         values($1,$2,1,false,$3::jsonb)`,
        [id, briefId, JSON.stringify(quotePricing)],
      );
      return versionId;
    };
    try {
      await db().query(
        "insert into accounts(id,name,account_owner) values($1,'Renewal Baseline UAT account',$2)",
        [accountId, salesId],
      );
      await db().query(
        "insert into clients(id,company_name,account_id,account_owner) values($1,'Renewal Baseline UAT client',$2,$3),($4,'Renewal other client',$2,$3)",
        [clientId, accountId, salesId, otherClientId],
      );
      await db().query(
        "insert into products(id,name,billing_type) values($1,'UAT renewal strategy retainer','retainer')",
        [productId],
      );
      await db().query(
        `insert into engagements(id,client_id,product_id,owner,value,billing_period,start_date,renewal_date,status,health_score,renewal_risk,last_touch_at)
         values($1,$2,$3,$4,5000,'monthly','2026-01-01','2027-01-10','active',55,'medium','2026-10-01')`,
        [engagementId, clientId, productId, salesId],
      );
      await db().query(
        "insert into pricing_templates(id,service,currency,unit_price,active) values($1,$2,'HKD',2500,true)",
        [rateId, service],
      );
      const baselineVersionId = await createAcceptedQuote(
        baselineQuoteId,
        clientId,
        "Q5A-A-" + suffix,
        pricing,
        5000,
      );
      await db().query(
        `insert into job_sheets(id,number,quote_id,accepted_quote_version_id,sales_owner,account_id,client_id)
         values($1,$2,$3,$4,$5,$6,$7)`,
        [jobId, jobNumber, baselineQuoteId, baselineVersionId, salesId, accountId, clientId],
      );
      await db().query(
        "insert into campaigns(id,name,type,status,owner) values($1,$2,'webinar','completed',$3)",
        [campaignId, "Renewal evidence UAT " + suffix, salesId],
      );
      await db().query(
        `insert into campaign_sessions(id,campaign_id,title,timezone,starts_at,ends_at,finalized_at)
         values($1,$2,'Renewal evidence session','Asia/Hong_Kong','2026-12-01T02:00:00Z','2026-12-01T03:00:00Z',null)`,
        [sessionId, campaignId],
      );
      await db().query(
        "insert into campaign_members(id,campaign_id,account_id) values($1,$2,$3),($4,$2,$3)",
        [firstMember, campaignId, accountId, secondMember],
      );
      await db().query(
        `insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation)
         values($1,$2,$3,'registered','attended',true),($1,$2,$4,'registered','unknown',false)`,
        [sessionId, campaignId, firstMember, secondMember],
      );

      const names = async (
        auth = sales,
        kind: "oauth" | "personal" = "oauth",
        clientId = "grok-uat",
      ) =>
        (await rpc(auth, undefined, undefined, kind, clientId)).map(
          (tool: { name: string }) => tool.name,
        );
      expect(await names()).toContain("plan_renewal");
      expect(await names(sales, "oauth", "other-mcp-client")).not.toContain("plan_renewal");
      expect(await names(sales, "personal")).not.toContain("plan_renewal");
      expect(await names(context(otherId, "sales"))).not.toContain("plan_renewal");

      const now = new Date("2026-12-15T04:00:00Z");
      const partial = (await renewal.planRenewal(
        sales,
        {
          engagement_id: engagementId,
          goal: "expand",
          rate_lines: [{ rate_id: rateId, quantity: 2 }],
          planned_budget: 6000,
        },
        now,
      )) as Record<string, unknown> & {
        available_rates: Array<Record<string, unknown>>;
        possible_plays: Array<{ id: string }>;
        delivery_evidence: {
          status: string;
          campaigns: Array<Record<string, unknown>>;
          totals: { counts: Record<string, unknown> };
        };
      };
      expect(partial.delivery_evidence).toMatchObject({
        status: "partial",
        campaigns: [
          {
            campaign_id: campaignId,
            evidence_status: "partial",
            counts: {
              registered: null,
              confirmed_attended: null,
              confirmed_no_show: null,
              explicit_consultation_interest: null,
              unresolved_participants: null,
            },
          },
        ],
        totals: {
          counts: {
            registered: null,
            confirmed_attended: null,
            confirmed_no_show: null,
            explicit_consultation_interest: null,
          },
        },
      });
      expect(partial.available_rates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            rate_id: rateId,
            service,
            unit_price: 2500,
            currency: "HKD",
          }),
        ]),
      );
      expect(partial).toMatchObject({
        read_only: true,
        saved: false,
        estimate: {
          state: "available",
          total: 5000,
          planned_budget: 6000,
          budget_variance: 1000,
        },
      });
      expect(partial.possible_plays.map((play) => play.id)).not.toContain("expand_after_interest");

      await db().query("update campaign_sessions set finalized_at=now() where id=$1", [sessionId]);
      const recorded = (await renewal.planRenewal(
        sales,
        {
          engagement_id: engagementId,
          goal: "expand",
          rate_lines: [{ rate_id: rateId, quantity: 2 }],
        },
        now,
      )) as {
        delivery_evidence: {
          status: string;
          campaigns: Array<{ counts: Record<string, number> }>;
          totals: { counts: Record<string, number> };
        };
        possible_plays: Array<{ id: string }>;
      };
      expect(recorded.delivery_evidence).toMatchObject({
        status: "recorded",
        campaigns: [
          {
            counts: {
              registered: 2,
              confirmed_attended: 1,
              confirmed_no_show: 1,
              explicit_consultation_interest: 1,
              unresolved_participants: 0,
            },
          },
        ],
        totals: {
          counts: {
            registered: 2,
            confirmed_attended: 1,
            confirmed_no_show: 1,
            explicit_consultation_interest: 1,
          },
        },
      });
      expect(recorded.possible_plays.map((play) => play.id)).toContain("expand_after_interest");

      const automatic = (await renewal.planRenewal(
        sales,
        { engagement_id: engagementId, goal: "renew" },
        now,
      )) as Record<string, unknown>;
      expect(automatic).toMatchObject({
        baseline: {
          status: "verified",
          quote_id: baselineQuoteId,
          job_reference: jobNumber,
          total: 5000,
          currency: "HKD",
        },
        estimate: {
          state: "available",
          total: 5000,
          baseline_total: 5000,
          change: 0,
          percent_change: 0,
        },
      });

      await createAcceptedQuote(
        otherClientQuoteId,
        otherClientId,
        "Q5A-OTHER-" + suffix,
        pricing,
        5000,
      );
      const stillOwnClient = (await renewal.planRenewal(
        sales,
        { engagement_id: engagementId, goal: "renew" },
        now,
      )) as { baseline: Record<string, unknown> };
      expect(stillOwnClient.baseline).toMatchObject({
        status: "verified",
        quote_id: baselineQuoteId,
      });
      const crossClient = (await renewal.planRenewal(
        sales,
        {
          engagement_id: engagementId,
          baseline_quote_id: otherClientQuoteId,
          goal: "renew",
        },
        now,
      )) as { baseline: Record<string, unknown> };
      expect(crossClient.baseline).toMatchObject({ status: "unavailable" });

      await createAcceptedQuote(secondQuoteId, clientId, "Q5A-B-" + suffix, pricing, 5000);
      const ambiguous = (await renewal.planRenewal(
        sales,
        { engagement_id: engagementId, goal: "renew" },
        now,
      )) as { baseline: { status: string; choices: unknown[] } };
      expect(ambiguous.baseline.status).toBe("ambiguous");
      expect(ambiguous.baseline.choices).toHaveLength(2);

      const explicit = (await renewal.planRenewal(
        sales,
        {
          engagement_id: engagementId,
          baseline_quote_id: baselineQuoteId,
          goal: "renew",
        },
        now,
      )) as { baseline: Record<string, unknown>; estimate: Record<string, unknown> };
      expect(explicit.baseline).toMatchObject({
        status: "verified",
        quote_id: baselineQuoteId,
      });
      expect(explicit.estimate).toMatchObject({
        state: "available",
        total: 5000,
      });

      await db().query("update pricing_templates set unit_price=3000 where id=$1", [rateId]);
      const repriced = (await renewal.planRenewal(
        sales,
        {
          engagement_id: engagementId,
          baseline_quote_id: baselineQuoteId,
          goal: "renew",
          planned_budget: 6500,
        },
        now,
      )) as { estimate: Record<string, unknown> };
      expect(repriced.estimate).toMatchObject({
        state: "available",
        total: 6000,
        baseline_total: 5000,
        change: 1000,
        percent_change: 20,
        planned_budget: 6500,
        budget_variance: 500,
      });

      await db().query("update sales_quote_reviews set pricing=$2::jsonb where quote_id=$1", [
        baselineQuoteId,
        JSON.stringify([{ ...pricing[0], discount: 10, exception: true }]),
      ]);
      const historicalDiscount = (await renewal.planRenewal(
        sales,
        {
          engagement_id: engagementId,
          baseline_quote_id: baselineQuoteId,
          goal: "renew",
        },
        now,
      )) as { estimate: Record<string, unknown> };
      expect(historicalDiscount.estimate).toMatchObject({
        state: "unavailable",
        total: null,
        blockers: ["needs_rate_selection:" + service],
      });

      await db().query("update engagements set status='paused' where id=$1", [engagementId]);
      const paused = (await renewal.planRenewal(sales, { engagement_id: engagementId }, now)) as {
        engagement: Record<string, unknown>;
        renewal_planning: Record<string, unknown>;
      };
      expect(paused.engagement.renewal_window_label).toContain("Paused engagement");
      expect(paused.renewal_planning.pacing).toBe("needs_confirmation");
    } finally {
      vi.unstubAllEnvs();
    }
  }, 45000);

  describe("existing client renewals", () => {
    beforeEach(useNativeOAuth);

    async function renewalFixture() {
      const { createHash } = await import("node:crypto");
      const readerClient = createHash("sha256").update("grok-uat").digest("hex");
      const ownerId = "renewal-draft-" + randomUUID();
      const owner = context(ownerId, "sales");
      for (const [key, value] of Object.entries({
        CLIENTOPS_SALES_PILOT: "true",
        CLIENTOPS_CAMPAIGN_PILOT: "true",
        CLIENTOPS_RENEWAL_PLANNER: "true",
        CLIENTOPS_RENEWAL_DRAFTS: "true",
        CLIENTOPS_RENEWAL_FOLLOWTHROUGH: "true",
        CLIENTOPS_GUIDED_QUOTE_REVISIONS: "true",
        CLIENTOPS_QUOTATION_QUOTE_PILOT: "true",
        CLIENTOPS_GUIDED_QUOTE_DECISIONS: "true",
        CLIENTOPS_GUIDED_QUOTE_PDFS: "true",
        CLIENTOPS_GUIDED_QUOTE_ISSUANCE: "true",
        CLIENTOPS_QUOTE_FOLLOWTHROUGH: "true",
        CLIENTOPS_OFFICIAL_QUOTATIONS: "true",
        CLIENTOPS_QUOTATION_DRAFTS: "true",
        CLIENTOPS_LEAD_DRAFTS: "true",
        CLIENTOPS_LEAD_DRAFT_OWNER: ownerId,
        CLIENTOPS_LEAD_DRAFT_CLIENT: readerClient,
        CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
        CLIENTOPS_CALLBACK_SAVE_KEY: "ab".repeat(32),
        CLIENTOPS_CALLBACK_REHEARSAL_KEY: "ef".repeat(32),
        CLIENTOPS_GUIDED_QUOTE_REVIEWER: managerId,
        NEON_AUTH_URL: "https://uat.neon.tech/clientops_uat/auth",
        CLIENTOPS_CALLBACK_ISSUER_PIN: "https://uat.neon.tech/clientops_uat/auth",
        CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
        CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
      }))
        vi.stubEnv(key, value);
      const gate = await import("../lead-draft-access.server");
      const consent = vi.spyOn(gate, "leadConsent").mockResolvedValue("a".repeat(64));
      const renewal = await import("@/server/commands/renewal-draft.server");
      const suffix = randomUUID().slice(0, 8);
      const accountId = randomUUID(),
        clientId = randomUUID(),
        productId = randomUUID(),
        engagementId = randomUUID(),
        rateId = randomUUID(),
        baselineBriefId = randomUUID(),
        baselineQuoteId = randomUUID(),
        baselineVersionId = randomUUID(),
        jobId = randomUUID(),
        campaignId = randomUUID(),
        sessionId = randomUUID(),
        memberOne = randomUUID(),
        memberTwo = randomUUID();
      const service = "UAT renewal management " + suffix;
      const title = "Maple Quay renewal 2027 " + suffix;
      const input = {
        engagement_id: engagementId,
        baseline_quote_id: baselineQuoteId,
        goal: "renew" as const,
        title,
        objective: "Continue the monthly CRM operating rhythm for the next renewal term.",
        audience: "Client marketing and sales operations leads",
        kpi: "Monthly review delivered on schedule",
        timeline: "Twelve months",
        exclusions: "Paid media spend",
        dependencies: "Client CRM and reporting access",
        rights: "Internal client use",
        payment_terms: "Monthly in advance",
        valid_days: 30,
        planned_budget: 30000,
      };
      onTestFinished(() => {
        consent.mockRestore();
        vi.unstubAllEnvs();
      });
      await db().query(
        "insert into profiles(id,email,name,role,status,timezone) values($1,$2,$1,'sales','active','Asia/Singapore')",
        [ownerId, ownerId + "@example.invalid"],
      );
      await db().query("insert into accounts(id,name,account_owner) values($1,$2,$3)", [
        accountId,
        "Renewal draft UAT account " + suffix,
        ownerId,
      ]);
      await db().query(
        "insert into clients(id,company_name,account_id,account_owner) values($1,$2,$3,$4)",
        [clientId, "Maple Quay Studio [Phase 5B UAT] " + suffix, accountId, ownerId],
      );
      await db().query(
        "insert into products(id,name,billing_type) values($1,'UAT renewal management product','retainer')",
        [productId],
      );
      await db().query(
        `insert into engagements(id,client_id,product_id,owner,value,billing_period,start_date,renewal_date,status,health_score,renewal_risk,last_touch_at)
         values($1,$2,$3,$4,25000,'monthly','2026-01-01','2027-01-10','active',55,'medium','2026-10-01')`,
        [engagementId, clientId, productId, ownerId],
      );
      await db().query(
        "insert into pricing_templates(id,service,currency,unit_price,active) values($1,$2,'HKD',28000,true)",
        [rateId, service],
      );
      await db().query(
        "insert into sales_briefs(id,client_id,created_by,version) values($1,$2,$3,1)",
        [baselineBriefId, clientId, ownerId],
      );
      await db().query(
        "insert into sales_brief_versions(brief_id,version,scope,created_by) values($1,1,$2::jsonb,$3)",
        [
          baselineBriefId,
          JSON.stringify({
            title: "Baseline retainer",
            objective: "Baseline objective",
            audience: "Baseline audience",
            kpi: "Baseline KPI",
            timeline: "Baseline timeline",
            exclusions: "None",
            dependencies: "None",
            currency: "HKD",
            budget: 25000,
            customer_name: "Maple Quay Studio [Phase 5B UAT] " + suffix,
            deliverables: [
              {
                service,
                description: "Baseline renewal management",
                quantity: 1,
                rights: "Internal client use",
                kind: "priced",
              },
            ],
          }),
          ownerId,
        ],
      );
      await db().query(
        `insert into quotes(id,number,sales_brief_id,client_id,account_id,status,total_value,currency,created_by,accepted_at)
         values($1,$2,$3,$4,$5,'accepted',25000,'HKD',$6,now())`,
        [baselineQuoteId, "Q5B-BASE-" + suffix, baselineBriefId, clientId, accountId, ownerId],
      );
      await db().query(
        `insert into quote_versions(id,quote_id,version_number,reason,snapshot,created_by)
         values($1,$2,1,'accepted','{}'::jsonb,$3)`,
        [baselineVersionId, baselineQuoteId, ownerId],
      );
      await db().query("update quotes set accepted_version_id=$1 where id=$2", [
        baselineVersionId,
        baselineQuoteId,
      ]);
      await db().query(
        `insert into sales_quote_reviews(quote_id,brief_id,brief_version,over_budget,pricing)
         values($1,$2,1,false,$3::jsonb)`,
        [
          baselineQuoteId,
          baselineBriefId,
          JSON.stringify([
            {
              service,
              quantity: 1,
              description: "Baseline renewal management",
              rights: "Internal client use",
              rateId,
              standard: 25000,
              gross: 25000,
              discount: 0,
              reason: "",
              exception: false,
              net: 25000,
              total: 25000,
            },
          ]),
        ],
      );
      await db().query(
        `insert into job_sheets(id,number,job_number,quote_id,accepted_quote_version_id,sales_owner)
         values($1,$2,$2,$3,$4,$5)`,
        [jobId, "J5B-" + suffix, baselineQuoteId, baselineVersionId, ownerId],
      );
      await db().query(
        "insert into campaigns(id,name,type,status,owner) values($1,$2,'webinar','completed',$3)",
        [campaignId, "Renewal draft evidence " + suffix, ownerId],
      );
      await db().query(
        `insert into campaign_sessions(id,campaign_id,title,timezone,starts_at,ends_at,finalized_at)
         values($1,$2,'Renewal evidence session','Asia/Singapore','2026-12-01T02:00:00Z','2026-12-01T03:00:00Z','2026-12-01T04:00:00Z')`,
        [sessionId, campaignId],
      );
      await db().query(
        "insert into campaign_members(id,campaign_id,account_id) values($1,$2,$3),($4,$2,$3)",
        [memberOne, campaignId, accountId, memberTwo],
      );
      await db().query(
        `insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation)
         values($1,$2,$3,'registered','attended',true),($1,$2,$4,'registered','attended',false)`,
        [sessionId, campaignId, memberOne, memberTwo],
      );
      return {
        ownerId,
        owner,
        renewal,
        suffix,
        accountId,
        clientId,
        productId,
        engagementId,
        rateId,
        baselineQuoteId,
        jobId,
        service,
        title,
        input,
      };
    }

    it("browser-confirmed renewal drafts create one linked opportunity and quotation handoff", async () => {
      const {
        ownerId,
        owner,
        renewal,
        suffix,
        accountId,
        clientId,
        productId,
        engagementId,
        rateId,
        baselineQuoteId,
        jobId,
        service,
        title,
        input,
      } = await renewalFixture();
      const tools = (await rpc(owner)).map((tool: { name: string }) => tool.name);
      expect(tools).toEqual(
        expect.arrayContaining(["plan_renewal", "prepare_renewal_draft", "list_my_renewal_drafts"]),
      );
      expect(await rpc(owner, undefined, undefined, "oauth", "other-client")).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "prepare_renewal_draft" })]),
      );
      expect(await rpc(owner, "list_my_renewal_drafts", { company: "Maple Quay" })).toEqual({
        items: [],
      });
      expect.soft(receipts.at(-1)).toMatchObject({
        tool: "list_my_renewal_drafts",
        status: "ok",
        errorCode: null,
        argsKeys: [],
        targetIds: [],
      });
      expect(
        await rpc(owner, "prepare_renewal_draft", { ...input, title: "BASELINE RETAINER" }),
      ).toMatchObject({ status: "blocked", saved: false, reason: "duplicate_title" });

      const selected = {
        ...input,
        lines: [{ rate_id: rateId, quantity: 1, description: service }],
      };
      expect
        .soft(
          await rpc(owner, "prepare_renewal_draft", {
            ...selected,
            baseline_quote_id: randomUUID(),
          }),
        )
        .toMatchObject({ status: "blocked", saved: false });
      const otherAccount = randomUUID();
      await db().query("insert into accounts(id,name,account_owner) values($1,$2,$3)", [
        otherAccount,
        "Moved renewal " + suffix,
        ownerId,
      ]);
      await db().query("update clients set account_id=$1 where id=$2", [otherAccount, clientId]);
      await db().query("update accounts set account_owner=$1 where id=$2", [otherId, accountId]);
      const movedPlan = await rpc(owner, "plan_renewal", {
        engagement_id: engagementId,
        baseline_quote_id: baselineQuoteId,
        goal: "renew",
      });
      expect.soft(movedPlan.baseline.status).toBe("unavailable");
      expect.soft(await rpc(owner, "prepare_renewal_draft", selected)).toMatchObject({
        status: "blocked",
        saved: false,
      });
      await db().query("update accounts set account_owner=$1 where id=$2", [ownerId, accountId]);
      await db().query("update clients set account_id=$1 where id=$2", [accountId, clientId]);
      await db().query(
        `insert into permission_overrides(profile_id,capability,effect,reason,granted_by)
         values ($1,'accounts.create','deny','Block opportunity creation',$2)`,
        [ownerId, actorId],
      );
      expect
        .soft(await rpc(owner, "prepare_renewal_draft", selected))
        .toMatchObject({ error: true });
      await db().query("delete from permission_overrides where profile_id=$1", [ownerId]);

      const expiring = await rpc(owner, "prepare_renewal_draft", input);
      await db().query(
        "update sales_renewal_reviews set expires_at=now()-interval '1 second' where id=$1",
        [expiring.review_id],
      );
      await expect(renewal.reviewRenewalDraft(ownerId, expiring.review_id, "save")).rejects.toThrow(
        "Sales record unavailable",
      );

      const overBudget = await rpc(owner, "prepare_renewal_draft", {
        ...input,
        planned_budget: 20000,
      });
      expect(overBudget).toMatchObject({
        status: "awaiting_browser",
        saved: false,
        preview: {
          total: 28000,
          planned_budget: 20000,
          budget_variance: -8000,
          over_budget: true,
        },
      });
      expect(overBudget.review_url).toContain("/api/renewal-review?id=");
      expect(await renewal.reviewRenewalDraft(ownerId, overBudget.review_id, "cancel")).toEqual({
        status: "cancelled",
        saved: false,
      });
      expect(
        (
          await db().query("select id from sales_renewal_drafts where engagement_id=$1", [
            engagementId,
          ])
        ).rowCount,
      ).toBe(0);

      const prepared = await rpc(owner, "prepare_renewal_draft", input);
      expect.soft(receipts.at(-1)).toMatchObject({
        tool: "prepare_renewal_draft",
        status: "ok",
        errorCode: null,
        argsKeys: [],
        targetIds: [],
      });
      expect(prepared).toMatchObject({
        status: "awaiting_browser",
        saved: false,
        preview: { total: 28000, planned_budget: 30000, budget_variance: 2000 },
        opportunity_preview: { stage: "proposal", probability: 0, value: 28000 },
      });
      expect(prepared.review_url).toBe(
        "https://clientops-uat-20260930.vercel.app/api/renewal-review?id=" + prepared.review_id,
      );
      expect(
        (
          await db().query("select state from sales_renewal_reviews where id=$1 and owner_id=$2", [
            prepared.review_id,
            ownerId,
          ])
        ).rows[0],
      ).toEqual({ state: "pending" });

      const preview = await renewal.reviewRenewalDraft(ownerId, prepared.review_id);
      expect(preview).toMatchObject({
        status: "preview",
        saved: false,
        proposal: { total: 28000, currency: "HKD", over_budget: false },
      });
      if (preview.status !== "preview") throw Error("Expected renewal preview");
      const templateId = preview.proposal.template_id;
      const originalTemplate = await db().query(
        "select default_terms_and_conditions from quote_templates where id=$1",
        [templateId],
      );
      const setTerms = "update quote_templates set default_terms_and_conditions=$2 where id=$1";
      await db().query(setTerms, [templateId, "Revised renewal terms " + suffix]);
      try {
        expect.soft(await renewal.reviewRenewalDraft(ownerId, prepared.review_id)).toMatchObject({
          status: "stale",
          saved: false,
        });
      } finally {
        await db().query(setTerms, [
          templateId,
          originalTemplate.rows[0].default_terms_and_conditions,
        ]);
      }
      await db().query("update pricing_templates set unit_price=29000 where id=$1", [rateId]);
      expect(await renewal.reviewRenewalDraft(ownerId, prepared.review_id)).toEqual({
        status: "stale",
        saved: false,
      });
      expect(await renewal.reviewRenewalDraft(ownerId, prepared.review_id, "save")).toEqual({
        status: "stale",
        saved: false,
      });
      expect(
        (await db().query("select id from deals where renewal_engagement_id=$1", [engagementId]))
          .rowCount,
      ).toBe(0);
      await db().query("update pricing_templates set unit_price=28000 where id=$1", [rateId]);

      await db().query("update engagements set owner=$1 where id=$2", [otherId, engagementId]);
      expect(await renewal.reviewRenewalDraft(ownerId, prepared.review_id, "save")).toEqual({
        status: "stale",
        saved: false,
      });
      await db().query("update engagements set owner=$1 where id=$2", [ownerId, engagementId]);

      // Fail the last receipt write after the brief, quote, opportunity and draft inserts.
      const commands = await import("@/server/commands/receipts.server");
      const complete = commands.completeCommandReceipt;
      const failure = vi
        .spyOn(commands, "completeCommandReceipt")
        .mockImplementation(async (connection, id, result) => {
          if (result && typeof result === "object" && "dealId" in result) {
            // A second transaction must be unable to change the reviewed terms or price.
            const editable = await db().query(
              `select
                 exists(select 1 from pricing_templates where id=$1 for update skip locked) rate,
                 exists(select 1 from quote_templates where id=$2 for update skip locked) template`,
              [rateId, templateId],
            );
            expect.soft(editable.rows[0]).toEqual({ rate: false, template: false });
            throw new Error("Renewal receipt write failed");
          }
          return complete(connection, id, result);
        });
      try {
        await expect(
          renewal.reviewRenewalDraft(ownerId, prepared.review_id, "save"),
        ).rejects.toThrow("Renewal receipt write failed");
      } finally {
        failure.mockRestore();
      }
      const afterFailure = await db().query(
        `select (select count(*)::int from sales_briefs where client_id=$1) briefs,
           (select count(*)::int from quotes where client_id=$1) quotes,
           (select count(*)::int from deals where renewal_engagement_id=$2) deals,
           (select count(*)::int from sales_renewal_drafts where engagement_id=$2) drafts,
           (select count(*)::int from command_receipts where actor_id=$3) receipts,
           (select state from sales_renewal_reviews where id=$4) review`,
        [clientId, engagementId, ownerId, prepared.review_id],
      );
      expect(afterFailure.rows[0]).toEqual({
        briefs: 1,
        quotes: 1,
        deals: 0,
        drafts: 0,
        receipts: 0,
        review: "pending",
      });

      const saved = (await renewal.reviewRenewalDraft(
        ownerId,
        prepared.review_id,
        "save",
      )) as import("@/server/commands/renewal-draft.server").RenewalDraftSaved & {
        saved: true;
      };
      expect(saved).toMatchObject({
        status: "saved",
        saved: true,
        receipt: expect.stringMatching(/^[a-f0-9-]{36}$/),
        proposal_digest: expect.stringMatching(/^[a-f0-9]{64}$/),
        currency: "HKD",
        total: 28000,
        planned_budget: 30000,
        budget_variance: 2000,
        over_budget: false,
        opportunity: {
          deal_id: expect.any(String),
          stage: "proposal",
          status: "open",
          value: 28000,
          currency: "HKD",
          probability: 0,
          expected_close_date: "2027-01-10",
        },
        quotation: {
          quote_id: expect.any(String),
          number: expect.stringMatching(/^Q/),
          status: "draft",
          total: 28000,
          currency: "HKD",
          reviewer: managerId,
          reviewer_id: managerId,
          approval_status: "not_requested",
          approval_id: null,
          quote_url:
            "https://clientops-uat-20260930.vercel.app/quotes/" +
            (saved as { quotation: { quote_id: string } }).quotation.quote_id,
        },
      });
      const linked = (
        await db().query(
          `select q.sales_brief_id,q.account_id,q.deal_id,q.status,q.created_by,q.total_value::numeric::text,
             b.client_id,b.created_by brief_owner,sqr.digest,
             d.stage,d.probability,d.owner deal_owner,d.account_id deal_account,
             a.reviewer_id,a.revoked_at
           from quotes q join sales_briefs b on b.id=q.sales_brief_id
           join sales_quote_reviews sqr on sqr.quote_id=q.id
           join deals d on d.id=q.deal_id and d.quote_id=q.id
           left join sales_quote_reviewer_assignments a on a.quote_id=q.id and a.revoked_at is null
           where q.id=$1`,
          [saved.quotation.quote_id],
        )
      ).rows[0];
      expect(linked).toMatchObject({
        client_id: clientId,
        brief_owner: ownerId,
        account_id: accountId,
        status: "draft",
        created_by: ownerId,
        total_value: "28000.00",
        stage: "proposal",
        probability: 0,
        deal_owner: ownerId,
        deal_account: accountId,
        reviewer_id: managerId,
        revoked_at: null,
      });
      expect(linked.digest).toBe(await salesDigest(db(), saved.quotation.quote_id));
      expect(
        (
          await db().query(
            `select (select count(*)::int from quotes where client_id=$1::uuid) quotes,
               (select count(*)::int from deals where renewal_engagement_id=$2::uuid) deals,
               (select count(*)::int from sales_renewal_drafts where engagement_id=$2::uuid) drafts,
               (select count(*)::int from human_approvals where context_data->>'quote_id'=$3::text) approvals,
               (select count(*)::int from quote_versions where quote_id=$3::uuid) versions,
               (select count(*)::int from job_sheets where quote_id=$3::uuid) jobs,
               (select count(*)::int from command_receipts where actor_id=$4 and scope='sales.renewal.draft') receipts`,
            [clientId, engagementId, saved.quotation.quote_id, ownerId],
          )
        ).rows[0],
      ).toEqual({
        quotes: 2,
        deals: 1,
        drafts: 1,
        approvals: 0,
        versions: 0,
        jobs: 0,
        receipts: 1,
      });
      const replay = await renewal.reviewRenewalDraft(ownerId, prepared.review_id, "save");
      expect(replay).toMatchObject({
        status: "saved",
        saved: true,
        renewal_draft_id: saved.renewal_draft_id,
        receipt: saved.receipt,
        proposal_digest: saved.proposal_digest,
        opportunity: { deal_id: saved.opportunity.deal_id },
        quotation: { quote_id: saved.quotation.quote_id },
      });
      const duplicate = await rpc(owner, "prepare_renewal_draft", input);
      expect(duplicate).toMatchObject({
        status: "existing",
        saved: true,
        renewal_draft_id: saved.renewal_draft_id,
        quotation: { quote_id: saved.quotation.quote_id },
      });
      const listed = await renewal.listRenewalDrafts(ownerId, "Maple Quay");
      expect(listed.items).toHaveLength(1);
      expect(listed.items[0]).toMatchObject({
        renewal_draft_id: saved.renewal_draft_id,
        receipt: saved.receipt,
        status: "saved",
        opportunity: {
          deal_id: saved.opportunity.deal_id,
          stage: "proposal",
          probability: 0,
        },
        quotation: {
          quote_id: saved.quotation.quote_id,
          number: saved.quotation.number,
          status: "draft",
          reviewer: managerId,
          approval_status: "not_requested",
        },
      });
      expect(await rpc(context(otherId, "sales"), "list_my_renewal_drafts", {})).toEqual({
        error: true,
      });
      expect(receipts.at(-1)).toMatchObject({
        tool: "list_my_renewal_drafts",
        status: "error",
      });
      expect(
        (await rpc(owner, "list_my_renewal_drafts", { company: "Maple Quay" })).items[0],
      ).toMatchObject({ progress: { stage: "draft" } });
      const renewalApproval = await requestQuoteApprovalCommand(owner, {
        id: saved.quotation.quote_id,
        assignedTo: managerId,
        expectedDigest: linked.digest,
      });
      expect(
        (await rpc(owner, "list_my_renewal_drafts", { company: "Maple Quay" })).items[0],
      ).toMatchObject({ progress: { stage: "awaiting_manager" } });
      const renewalDecision = await decideGuidedQuote({
        approvalId: renewalApproval.id,
        actor: managerId,
        decision: "approve",
        notes: "Internal renewal test approval",
        expectedVersion: renewalApproval.row_version,
        expectedDigest: linked.digest,
      });
      expect(
        (await rpc(owner, "list_my_renewal_drafts", { company: "Maple Quay" })).items[0],
      ).toMatchObject({ progress: { stage: "approved_pdf_needed" } });
      const { guidedQuotationPdf } = await import("@/server/commands/guided-quotation-pdf.server");
      const { guidedQuotationIssue } =
        await import("@/server/commands/guided-quotation-issue.server");
      const renewalPdf = await guidedQuotationPdf(ownerId, saved.quotation.quote_id, {
        digest: linked.digest,
        expires: Date.now() + 3600000,
      });
      if (renewalPdf.status !== "converted") throw Error("Renewal PDF unavailable");
      expect(renewalPdf).toMatchObject({
        issued: false,
        document: { company: "Maple Quay Studio [Phase 5B UAT] " + suffix },
      });
      const renewalPdfRow = await db().query(
        "select lead_id,client_id,owner_id from guided_quotation_pdfs where quote_id=$1",
        [saved.quotation.quote_id],
      );
      expect(renewalPdfRow.rows).toEqual([
        { lead_id: null, client_id: clientId, owner_id: ownerId },
      ]);
      expect(
        (await rpc(owner, "list_my_renewal_drafts", { company: "Maple Quay" })).items[0],
      ).toMatchObject({
        progress: {
          stage: "issuance_authorization_needed",
          official_pdf_receipt: renewalPdf.receipt,
        },
      });
      await db().query(
        `insert into guided_quotation_issue_grants(owner_id,quote_id,decision_receipt,pdf_receipt,granted_by,reason)
         values($1,$2,$3,$4,$5,'Disposable renewal issuance')`,
        [ownerId, saved.quotation.quote_id, renewalDecision.receiptId, renewalPdf.receipt, actorId],
      );
      expect(
        (await rpc(owner, "list_my_renewal_drafts", { company: "Maple Quay" })).items[0],
      ).toMatchObject({ progress: { stage: "ready_to_issue" } });
      const renewalIssueReady = await guidedQuotationIssue(ownerId, saved.quotation.quote_id);
      if (renewalIssueReady.status !== "ready") throw Error("Renewal issue review unavailable");
      const issuedRenewal = await guidedQuotationIssue(ownerId, saved.quotation.quote_id, {
        digest: renewalIssueReady.digest,
        expires: Date.now() + 3600000,
      });
      expect(issuedRenewal).toMatchObject({
        status: "issued",
        current: true,
        version: 1,
        number: saved.quotation.number,
        decision: renewalDecision.receiptId,
        internal: renewalPdf.receipt,
      });
      if (issuedRenewal.status !== "issued") throw Error("Renewal issue unavailable");
      expect(await guidedQuotationIssue(ownerId, saved.quotation.quote_id)).toEqual(issuedRenewal);
      expect(
        (
          await db().query(
            `select (select count(*)::int from quote_versions where quote_id=$1 and reason='issued') issued,
               (select count(*)::int from job_sheets where quote_id=$1) jobs,
               (select count(*)::int from command_receipts where actor_id=$2 and scope='sales.guided_quotation.issue') receipts`,
            [saved.quotation.quote_id, ownerId],
          )
        ).rows[0],
      ).toEqual({ issued: 1, jobs: 0, receipts: 1 });
      const { recordManualSend, recordQuotationOutcome } =
        await import("@/server/commands/guided-quotation-followthrough.server");
      const sentAt = new Date();
      const followUpDate = addLocalDays(localDay(sentAt, "Asia/Singapore"), 2);
      const renewalSend = await recordManualSend(ownerId, saved.quotation.quote_id, {
        channel: "email",
        reportedSentAt: sentAt.toISOString(),
        followUpDate,
        expectedSendId: "none",
        review: { digest: issuedRenewal.reviewDigest, expires: Date.now() + 3600000 },
        idempotencyKey: randomUUID(),
      });
      expect(renewalSend).toMatchObject({ status: "recorded", followUpDate });

      // The same persisted follow-up becomes due at Singapore midnight.
      // Exercise both the prefetched listing and the standalone reader.
      const dueAt = Date.parse(followUpDate + "T00:00:00+08:00");
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        for (const [at, stage] of [
          [dueAt - 1, "awaiting_client_response"],
          [dueAt, "follow_up_due"],
        ] as const) {
          vi.setSystemTime(at);
          const expected = {
            stage,
            follow_up_due: followUpDate,
            follow_up_task_id: renewalSend.followUpTaskId,
            send_receipt: renewalSend.receiptId,
          };
          const listed = await rpc(owner, "list_my_renewal_drafts", { company: "Maple Quay" });
          expect(listed.items[0].progress).toMatchObject(expected);
          const direct = await transaction(async (tx) => {
            await tx.query("set transaction isolation level repeatable read, read only");
            return renewalProgress(tx, owner, saved.quotation.quote_id);
          });
          expect(direct).toMatchObject(expected);
        }
      } finally {
        vi.useRealTimers();
      }
      const firstOutcome = await recordQuotationOutcome(ownerId, saved.quotation.quote_id, {
        kind: "interested",
        nextFollowUpDate: addLocalDays(followUpDate, 3),
        expectedSendId: renewalSend.sendId,
        expectedOutcomeId: "none",
        review: { digest: issuedRenewal.reviewDigest, expires: Date.now() + 3600000 },
        idempotencyKey: randomUUID(),
      });
      const indicated = await recordQuotationOutcome(ownerId, saved.quotation.quote_id, {
        kind: "client_indicated_acceptance",
        summary: "UAT client indicated acceptance of the issued renewal.",
        expectedSendId: renewalSend.sendId,
        expectedOutcomeId: firstOutcome.outcomeId,
        review: { digest: issuedRenewal.reviewDigest, expires: Date.now() + 3600000 },
        idempotencyKey: randomUUID(),
      });
      expect(indicated).toMatchObject({ status: "recorded", kind: "client_indicated_acceptance" });
      expect(
        (await rpc(owner, "list_my_renewal_drafts", { company: "Maple Quay" })).items[0],
      ).toMatchObject({
        progress: {
          stage: "acceptance_pending",
          accounting_url:
            "https://clientops-uat-20260930.vercel.app/api/renewal-acceptance?id=" +
            saved.quotation.quote_id +
            "&version=" +
            issuedRenewal.versionId,
        },
      });
      const accounting = context(accountingId, "accounting");
      await expect(
        acceptQuoteCommand(accounting, {
          id: saved.quotation.quote_id,
          issuedVersionId: issuedRenewal.versionId,
          acceptanceEvidence: { reference: "Bypass should fail" },
        }),
      ).rejects.toThrow();
      const { getRenewalAcceptanceReview, acceptVerifiedRenewal } =
        await import("@/server/commands/renewal-acceptance.server");
      await expect(
        acceptVerifiedRenewal(context(ownerId, "sales"), {
          quoteId: saved.quotation.quote_id,
          issuedVersionId: issuedRenewal.versionId,
          evidence: { kind: "signed_document", reference: "Sales must not self-verify" },
        }),
      ).rejects.toThrow();
      await db().query("update deals set value=27000 where id=$1", [saved.opportunity.deal_id]);
      await expect(
        getRenewalAcceptanceReview(accounting, saved.quotation.quote_id, issuedRenewal.versionId),
      ).resolves.toMatchObject({ status: "stale" });
      await expect(
        acceptVerifiedRenewal(accounting, {
          quoteId: saved.quotation.quote_id,
          issuedVersionId: issuedRenewal.versionId,
          evidence: { kind: "signed_document", reference: "Changed opportunity" },
        }),
      ).rejects.toThrow();
      expect(
        (
          await db().query(
            "select count(*)::int n from guided_quotation_acceptances where quote_id=$1",
            [saved.quotation.quote_id],
          )
        ).rows[0].n,
      ).toBe(0);
      await db().query("update deals set value=28000 where id=$1", [saved.opportunity.deal_id]);
      expect(
        await getRenewalAcceptanceReview(
          accounting,
          saved.quotation.quote_id,
          issuedRenewal.versionId,
        ),
      ).toMatchObject({
        status: "ready",
        number: saved.quotation.number,
        total: 28000,
        currency: "HKD",
        version: 1,
      });
      const verifiedAcceptance = await acceptVerifiedRenewal(accounting, {
        quoteId: saved.quotation.quote_id,
        issuedVersionId: issuedRenewal.versionId,
        evidence: { kind: "signed_document", reference: "UAT signed renewal" },
      });
      expect(verifiedAcceptance).toMatchObject({
        status: "accepted",
        quoteId: saved.quotation.quote_id,
        issuedVersionId: issuedRenewal.versionId,
        dealId: saved.opportunity.deal_id,
        dealStage: "won",
      });
      expect(
        await acceptVerifiedRenewal(accounting, {
          quoteId: saved.quotation.quote_id,
          issuedVersionId: issuedRenewal.versionId,
          evidence: { kind: "signed_document", reference: "UAT signed renewal" },
        }),
      ).toEqual(verifiedAcceptance);
      vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
      const completedFamily = () =>
        getSalesActionCentre(owner, {
          view: "actions",
          reference: refFor(ownerId, "quote:" + issuedRenewal.briefId + ":routing"),
        });
      expect((await completedFamily()).items).toMatchObject([{ reason: "Complete the handoff" }]);
      const newJob = (
        await db().query(
          `select quote_id,status,accounting_owner,sales_owner,total_amount::numeric::text,accepted_quote_version_id
           from job_sheets where id=$1`,
          [verifiedAcceptance.jobSheetId],
        )
      ).rows[0];
      expect(newJob).toEqual({
        quote_id: saved.quotation.quote_id,
        status: "accounting_review",
        accounting_owner: accountingId,
        sales_owner: ownerId,
        total_amount: "28000.00",
        accepted_quote_version_id: verifiedAcceptance.acceptedVersionId,
      });
      expect(
        (
          await db().query(
            `select (select status from deals where id=$1) deal_status,
               (select probability from deals where id=$1) probability,
               (select status from job_sheets where id=$2) original_job,
               (select count(*)::int from guided_quotation_acceptances where quote_id=$3) acceptances,
               (select count(*)::int from job_sheets where quote_id=$3) jobs`,
            [saved.opportunity.deal_id, jobId, saved.quotation.quote_id],
          )
        ).rows[0],
      ).toEqual({
        deal_status: "won",
        probability: 100,
        original_job: "draft",
        acceptances: 1,
        jobs: 1,
      });
      expect(
        (await rpc(owner, "list_my_renewal_drafts", { company: "Maple Quay" })).items[0],
      ).toMatchObject({
        progress: {
          stage: "acceptance_verified",
          acceptance_receipt: verifiedAcceptance.receiptId,
          job_sheet: { id: verifiedAcceptance.jobSheetId, status: "accounting_review" },
          opportunity_status: "won",
        },
      });
      const revisedScope = await db().query(
        `select v.scope-'customer_name' as scope from sales_brief_versions v
         join quotes q on q.sales_brief_id=v.brief_id where q.id=$1 and v.version=1`,
        [saved.quotation.quote_id],
      );
      await saveBrief(owner, {
        briefId: linked.sales_brief_id,
        version: 1,
        scope: { ...revisedScope.rows[0].scope, timeline: "Updated schedule" },
        receiptId: randomUUID(),
      });
      const reopened = await rpc(owner, "list_my_renewal_drafts", { company: "Maple Quay" });
      expect.soft(reopened.items[0]).toMatchObject({
        receipt: saved.receipt,
        quotation: { quote_id: saved.quotation.quote_id, needs_repricing: true },
        progress: { stage: "acceptance_verified", opportunity_status: "won" },
      });
      await expect
        .soft(renewal.reviewRenewalDraft(ownerId, prepared.review_id, "save"))
        .resolves.toMatchObject({ saved: true, receipt: saved.receipt });

      const sheets = await import("@/server/repositories/job-sheets");
      const sheetId = verifiedAcceptance.jobSheetId;
      await sheets.updateJobSheetHeader(
        sheetId,
        {
          accountingOwner: accountingId,
          poNumber: "Disposable Task 3 PO",
          noPoReason: null,
          clientOrder: null,
          billingInstructions: "Review the disposable billing allocation.",
        },
        accountingId,
      );
      const { portions } = await sheets.getJobSheet(sheetId);
      await sheets.replaceJobSheetPortions(
        sheetId,
        portions.map((portion) => ({
          ...portion,
          description: portion.description ?? "",
          target_invoice_date: followUpDate,
        })),
      );
      await expect(
        sheets.acceptJobSheet(sheetId, { accepted_by: accountingId }),
      ).resolves.toMatchObject({
        status: "accepted",
      });
      expect(await completedFamily()).toMatchObject({ total: 0, items: [] });

      const secondEngagement = randomUUID();
      await db().query(
        `insert into engagements(id,client_id,product_id,owner,billing_period,start_date,renewal_date,status)
         values($1,$2,$3,$4,'monthly','2026-01-02','2027-01-11','active')`,
        [secondEngagement, clientId, productId, ownerId],
      );
      const cents = await rpc(owner, "prepare_renewal_draft", {
        ...selected,
        engagement_id: secondEngagement,
        title: title + " extra",
        planned_budget: 27999.99,
      });
      const overrun = await renewal.reviewRenewalDraft(ownerId, cents.review_id, "save");
      expect(overrun).toMatchObject({ saved: true, over_budget: true, budget_variance: -0.01 });
      const stored = await db().query(
        `select v.scope->>'budget' as budget,r.over_budget from sales_renewal_drafts d
         join sales_quote_reviews r on r.quote_id=d.quote_id
         join sales_brief_versions v on v.brief_id=r.brief_id and v.version=r.brief_version
         where d.review_id=$1`,
        [cents.review_id],
      );
      expect(stored.rows).toEqual([{ budget: "27999.99", over_budget: true }]);
      expect(
        (await rpc(owner, "list_my_renewal_drafts", { company: "Maple Quay" })).items,
      ).toContainEqual(
        expect.objectContaining({ engagement_id: secondEngagement, budget_variance: -0.01 }),
      );
      await db().query(
        `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
         values ($1,'accounts.view','deny','client',$2,'Restrict renewal evidence',$3)`,
        [ownerId, clientId, actorId],
      );
      const restricted = await rpc(owner, "list_my_renewal_drafts", { company: "Maple Quay" });
      expect.soft(restricted.items).toHaveLength(0);
      await db().query("delete from permission_overrides where profile_id=$1", [ownerId]);
      await db().query("update accounts set account_owner=$1 where id=$2", [otherId, accountId]);
      const reassigned = await rpc(owner, "list_my_renewal_drafts", { company: "Maple Quay" });
      expect.soft(reassigned.items).toHaveLength(0);
      await expect(renewal.reviewRenewalDraft(ownerId, prepared.review_id)).rejects.toThrow(
        "Sales record unavailable",
      );
      expect(
        (
          await db().query("select count(*)::int n from deals where renewal_engagement_id=$1", [
            engagementId,
          ])
        ).rows[0].n,
      ).toBe(1);
    }, 90000);

    it("saves fixed and discounted renewal proposals and blocks stale or disabled exceptions", async () => {
      const { ownerId, owner, renewal, clientId, productId, rateId, service, title, input } =
        await renewalFixture();
      vi.stubEnv("CLIENTOPS_RENEWAL_EXCEPTIONS", "true");
      const selected = {
        ...input,
        lines: [{ rate_id: rateId, quantity: 1, description: service }],
      };
      const definition = (await rpc(owner)).find(
        (tool: { name: string }) => tool.name === "prepare_renewal_draft",
      );
      const pricingSchema = definition.inputSchema.properties.lines.items.properties.pricing;
      expect(JSON.stringify(pricingSchema)).toContain("custom_unit_price");
      expect(JSON.stringify(pricingSchema)).toContain("reason");
      const catalogueInput = {
        engagement_id: input.engagement_id,
        baseline_quote_id: input.baseline_quote_id,
        goal: input.goal,
        planned_budget: 30000,
        rate_lines: [{ rate_id: rateId, quantity: 1 }],
      };
      const catalogue = await rpc(owner, "plan_renewal", catalogueInput);
      expect(catalogue).toMatchObject({
        estimate: { total: 28000, currency: "HKD" },
        proposal_pricing: {
          tool: "prepare_renewal_draft",
          field: "lines[].pricing",
          modes: ["standard", "custom_unit_price", "discount"],
          exception_reason: {
            required: true,
            minimum_characters: 3,
            maximum_characters: 500,
            internal: true,
          },
          requires_sales_confirmation: true,
          requires_manager_approval: true,
        },
      });
      vi.stubEnv("CLIENTOPS_RENEWAL_EXCEPTIONS", "false");
      expect(await rpc(owner, "plan_renewal", catalogueInput)).not.toHaveProperty(
        "proposal_pricing",
      );
      vi.stubEnv("CLIENTOPS_RENEWAL_EXCEPTIONS", "true");
      const customEngagement = randomUUID();
      const discountEngagement = randomUUID();
      for (const [id, date] of [
        [customEngagement, "2027-01-12"],
        [discountEngagement, "2027-01-13"],
      ] as const)
        await db().query(
          `insert into engagements(id,client_id,product_id,owner,billing_period,start_date,renewal_date,status)
           values($1,$2,$3,$4,'monthly','2026-01-03',$5,'active')`,
          [id, clientId, productId, ownerId, date],
        );
      const customReason = "Competitive renewal budget for discussion";
      const customInput = {
        ...selected,
        engagement_id: customEngagement,
        title: title + " fixed price",
        planned_budget: 30000,
        lines: [
          {
            rate_id: rateId,
            quantity: 1,
            description: service,
            pricing: { mode: "custom_unit_price", unit_price: 24000, reason: customReason },
          },
        ],
      };
      expect(
        await rpc(owner, "prepare_renewal_draft", {
          ...customInput,
          lines: [
            {
              ...customInput.lines[0],
              pricing: { ...customInput.lines[0].pricing, unit_price: 28000 },
            },
          ],
        }),
      ).toMatchObject({ status: "blocked", saved: false, reason: "pricing_invalid" });
      const customProposal = await rpc(owner, "prepare_renewal_draft", customInput);
      expect(customProposal).toMatchObject({
        status: "awaiting_browser",
        saved: false,
        preview: {
          currency: "HKD",
          total: 24000,
          planned_budget: 30000,
          budget_variance: 6000,
          over_budget: false,
          pricing_exceptions_count: 1,
          pricing_exceptions: [
            {
              rate_id: rateId,
              mode: "custom_unit_price",
              standard_unit_price: 28000,
              proposed_gross_unit_price: 24000,
              discount_percent: 0,
              net_unit_price: 24000,
              line_total: 24000,
              reason: customReason,
            },
          ],
        },
        opportunity_preview: { value: 24000, stage: "proposal", probability: 0 },
      });
      vi.stubEnv("CLIENTOPS_RENEWAL_EXCEPTIONS", "false");
      await expect(
        renewal.reviewRenewalDraft(ownerId, customProposal.review_id, "save"),
      ).resolves.toMatchObject({
        status: "blocked",
        saved: false,
        reason: "exceptions_disabled",
      });
      expect(
        (
          await db().query(
            `select
        (select count(*)::int from sales_briefs b join sales_brief_versions v on v.brief_id=b.id where b.client_id=$1 and v.scope->>'title'=$2) briefs,
        (select count(*)::int from deals where renewal_engagement_id=$3) opportunities,
        (select count(*)::int from quotes where client_id=$1 and cover_text=$2) quotes`,
            [clientId, customInput.title, customEngagement],
          )
        ).rows[0],
      ).toEqual({ briefs: 0, opportunities: 0, quotes: 0 });
      vi.stubEnv("CLIENTOPS_RENEWAL_EXCEPTIONS", "true");
      await db().query("update pricing_templates set unit_price=29000 where id=$1", [rateId]);
      await expect(renewal.reviewRenewalDraft(ownerId, customProposal.review_id)).resolves.toEqual({
        status: "stale",
        saved: false,
      });
      await db().query("update pricing_templates set unit_price=28000 where id=$1", [rateId]);
      expect(
        await renewal.reviewRenewalDraft(ownerId, customProposal.review_id, "save"),
      ).toMatchObject({ status: "saved", saved: true, total: 24000 });
      const customStored = (
        await db().query(
          `select q.total_value::numeric::text total,q.line_items->0->>'unit_price' unit,
             r.pricing->0->>'exception' exception,r.pricing->0->>'reason' reason,
             d.proposal->'lines'->0->>'reason' proposal_reason,deal.value::numeric::text deal_value
           from sales_renewal_drafts d join quotes q on q.id=d.quote_id
           join sales_quote_reviews r on r.quote_id=q.id join deals deal on deal.id=d.deal_id
           where d.engagement_id=$1`,
          [customEngagement],
        )
      ).rows[0];
      expect(customStored).toEqual({
        total: "24000.00",
        unit: "24000",
        exception: "true",
        reason: customReason,
        proposal_reason: customReason,
        deal_value: "24000.00",
      });
      const discountReason = "Retention proposal for the renewal discussion";
      const discountProposal = await rpc(owner, "prepare_renewal_draft", {
        ...selected,
        engagement_id: discountEngagement,
        title: title + " discount",
        planned_budget: 30000,
        lines: [
          {
            rate_id: rateId,
            quantity: 1,
            description: service,
            pricing: { mode: "discount", discount: 10, reason: discountReason },
          },
        ],
      });
      expect(discountProposal.preview).toMatchObject({
        total: 25200,
        budget_variance: 4800,
        pricing_exceptions_count: 1,
        pricing_exceptions: [
          {
            mode: "discount",
            standard_unit_price: 28000,
            proposed_gross_unit_price: 28000,
            discount_percent: 10,
            net_unit_price: 25200,
            line_total: 25200,
            reason: discountReason,
          },
        ],
      });
      await expect(
        renewal.reviewRenewalDraft(ownerId, discountProposal.review_id, "save"),
      ).resolves.toMatchObject({ status: "saved", saved: true, total: 25200 });
      const flexibleList = await rpc(owner, "list_my_renewal_drafts", {
        company: "Maple Quay",
      });
      expect(flexibleList.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            engagement_id: customEngagement,
            total: 24000,
            pricing_exceptions_count: 1,
            lines: [
              expect.objectContaining({
                standard: 28000,
                unit_rate: 24000,
                discount: 0,
                pricing_mode: "custom_unit_price",
                exception: true,
                reason: customReason,
              }),
            ],
          }),
          expect.objectContaining({
            engagement_id: discountEngagement,
            total: 25200,
            pricing_exceptions_count: 1,
            lines: [
              expect.objectContaining({
                standard: 28000,
                unit_rate: 28000,
                discount: 10,
                net: 25200,
                pricing_mode: "discount",
                exception: true,
                reason: discountReason,
              }),
            ],
          }),
        ]),
      );
      const disabledEngagement = randomUUID();
      await db().query(
        `insert into engagements(id,client_id,product_id,owner,billing_period,start_date,renewal_date,status)
         values($1,$2,$3,$4,'monthly','2026-01-04','2027-01-14','active')`,
        [disabledEngagement, clientId, productId, ownerId],
      );
      vi.stubEnv("CLIENTOPS_RENEWAL_EXCEPTIONS", "false");
      expect(
        await rpc(owner, "prepare_renewal_draft", {
          ...selected,
          engagement_id: disabledEngagement,
          title: title + " disabled fixed price",
          lines: [
            {
              rate_id: rateId,
              quantity: 1,
              description: service,
              pricing: { mode: "custom_unit_price", unit_price: 23000, reason: customReason },
            },
          ],
        }),
      ).toMatchObject({ status: "blocked", saved: false, reason: "exceptions_disabled" });
      await expect(
        renewal.reviewRenewalDraft(ownerId, customProposal.review_id, "save"),
      ).resolves.toMatchObject({ status: "saved", saved: true, receipt: expect.any(String) });
      const whileDisabled = await rpc(owner, "list_my_renewal_drafts", { company: "Maple Quay" });
      expect(whileDisabled.items).toContainEqual(
        expect.objectContaining({
          engagement_id: customEngagement,
          total: 24000,
          pricing_exceptions_count: 1,
        }),
      );
      expect(whileDisabled.items).not.toContainEqual(
        expect.objectContaining({ engagement_id: disabledEngagement }),
      );
      const standardReview = await rpc(owner, "prepare_renewal_draft", {
        ...selected,
        engagement_id: disabledEngagement,
        title: title + " standard only",
      });
      expect(standardReview).toMatchObject({
        status: "awaiting_browser",
        preview: { pricing_exceptions_count: 0 },
      });
      await renewal.reviewRenewalDraft(ownerId, standardReview.review_id, "cancel");
      vi.stubEnv("CLIENTOPS_RENEWAL_EXCEPTIONS", "true");
    }, 90000);

    it("binds flexible renewal evidence through replacement issuance and Accounting", async () => {
      const { ownerId, owner, renewal, rateId, service, input, jobId, baselineQuoteId } =
        await renewalFixture();
      vi.stubEnv("CLIENTOPS_RENEWAL_EXCEPTIONS", "true");
      const extraRate = randomUUID(),
        normalRate = randomUUID();
      await db().query(
        `insert into pricing_templates(id,service,currency,unit_price,active) values($1,$2,'HKD',100.05,true),($3,$4,'HKD',30.50,true)`,
        [extraRate, "Reporting " + extraRate, normalRate, "Hosting " + normalRate],
      );
      const fixedReason = "INTERNAL-RENEWAL-REASON-ONLY fixed";
      const discountReason = "INTERNAL-RENEWAL-REASON-ONLY discount";
      const preview = await rpc(owner, "prepare_renewal_draft", {
        ...input,
        lines: [
          {
            rate_id: rateId,
            description: service,
            quantity: 1,
            pricing: { mode: "custom_unit_price", unit_price: 24000, reason: fixedReason },
          },
          {
            rate_id: extraRate,
            description: "Reporting",
            quantity: 3,
            pricing: { mode: "discount", discount: 10, reason: discountReason },
          },
          { rate_id: normalRate, description: "Hosting", quantity: 1 },
        ],
      });
      expect(preview.preview).toMatchObject({
        total: 24300.65,
        pricing_exceptions_count: 2,
        lines: [{ net: 24000 }, { net: 90.05, total: 270.15 }, { net: 30.5, exception: false }],
      });
      const [saved, replay] = await Promise.all([
        renewal.reviewRenewalDraft(ownerId, preview.review_id, "save"),
        renewal.reviewRenewalDraft(ownerId, preview.review_id, "save"),
      ]);
      if (saved.status !== "saved") throw Error("Expected saved proposal");
      expect(replay).toMatchObject({ receipt: saved.receipt });
      expect(saved.opportunity).toMatchObject({ value: 24300.65, probability: 0 });
      const originalId = saved.quotation.quote_id;
      const { guidedQuotationIssue } =
        await import("@/server/commands/guided-quotation-issue.server");
      const { recordManualSend, recordQuotationOutcome } =
        await import("@/server/commands/guided-quotation-followthrough.server");
      const { quotationCopy, followUpCopy } =
        await import("@/server/native-ops/issued-quotation.server");
      const { PDFDocument, PDFRawStream, decodePDFRawStream } = await import("pdf-lib");
      const expires = Date.now() + 3600000;
      async function issueAndRecord(
        id: string,
        price: number,
        reason: string,
        kind: "changes_requested" | "client_indicated_acceptance",
      ) {
        const digest = await salesDigest(db(), id);
        const approval = await requestQuoteApprovalCommand(owner, {
          id,
          assignedTo: managerId,
          expectedDigest: digest,
        });
        expect(approval.context_data).toMatchObject({ sales_digest: digest });
        const view = await guidedQuoteReview(db(), approval.id);
        expect(view?.pricing).toMatchObject([
          { standard: 28000, gross: price, net: price, reason },
          { discount: 10, net: 90.05, reason: discountReason },
          { exception: false },
        ]);
        const decision = {
          approvalId: approval.id,
          actor: managerId,
          decision: "approve" as const,
          notes: "Internal manager decision",
          expectedVersion: approval.row_version,
          expectedDigest: digest,
        };
        await expect(decideGuidedQuote({ ...decision, actor: otherId })).rejects.toThrow();
        const approved = await decideGuidedQuote(decision);
        if (id === originalId) {
          const original = (
            await db().query("select pricing from sales_quote_reviews where quote_id=$1", [id])
          ).rows[0].pricing;
          for (const [index, change] of [
            [0, { reason: "Changed reason" }],
            [0, { gross: 23000 }],
            [1, { discount: 11 }],
          ] as const) {
            const altered = structuredClone(original);
            Object.assign(altered[index], change);
            await db().query("update sales_quote_reviews set pricing=$2 where quote_id=$1", [
              id,
              JSON.stringify(altered),
            ]);
            await expect(guidedQuotationPdf(ownerId, id, { digest, expires })).rejects.toThrow();
          }
          await db().query("update sales_quote_reviews set pricing=$2 where quote_id=$1", [
            id,
            JSON.stringify(original),
          ]);
        }
        const pdf = await guidedQuotationPdf(ownerId, id, { digest, expires });
        if (pdf.status !== "converted") throw Error("Missing renewal PDF");
        await db().query(
          `insert into guided_quotation_issue_grants(owner_id,quote_id,decision_receipt,pdf_receipt,granted_by,reason) values($1,$2,$3,$4,$5,'Disposable exception issuance')`,
          [ownerId, id, approved.receiptId, pdf.receipt, actorId],
        );
        const ready = await guidedQuotationIssue(ownerId, id);
        if (ready.status !== "ready") throw Error("Missing issue review");
        if (id === originalId) {
          await db().query("update engagements set owner=$2 where id=$1", [
            input.engagement_id,
            otherId,
          ]);
          await expect
            .soft(guidedQuotationIssue(ownerId, id, { digest: ready.digest, expires }))
            .rejects.toThrow();
          await db().query("update engagements set owner=$2 where id=$1", [
            input.engagement_id,
            ownerId,
          ]);
        }
        const issued = await guidedQuotationIssue(ownerId, id, { digest: ready.digest, expires });
        if (issued.status !== "issued") throw Error("Missing issued renewal");
        const download = await guidedQuotationIssue(ownerId, id, undefined, true);
        if (download.status !== "issued") throw Error("Missing issued download");
        expect(download.receipt).toEqual(issued.receipt);
        const total = price + 300.65;
        const copy = quotationCopy(issued, new Date());
        const formatted = total.toLocaleString("en-US", { minimumFractionDigits: 2 });
        expect(copy.email).toContain(formatted);
        const followUp = followUpCopy(issued);
        for (const text of [
          copy.email,
          copy.whatsapp,
          followUp.follow_up_email,
          followUp.follow_up_whatsapp,
        ]) {
          expect.soft(text).toContain("HKD 90.05");
          expect.soft(text).toContain("HKD 270.15");
        }
        const internal =
          /INTERNAL-RENEWAL|Manager review required|28,000|28000|10%|Internal manager decision|pricing exception/i;
        expect(
          JSON.stringify([pdf.document, issued.document, copy, followUpCopy(issued)]),
        ).not.toMatch(internal);
        for (const document of [pdf.document, issued.document])
          expect(document).toMatchObject({
            total,
            lines: [{ rate: price }, { qty: 3, rate: 90.05, total: 270.15 }, { rate: 30.5 }],
          });
        const unissued = await guidedQuotationPdf(ownerId, id, undefined, true);
        for (const bytes of [unissued.pdf!, download.pdf!]) {
          const parsed = await PDFDocument.load(bytes);
          const text = parsed.context
            .enumerateIndirectObjects()
            .flatMap(([, obj]) => {
              if (!(obj instanceof PDFRawStream)) return [];
              const stream = Buffer.from(decodePDFRawStream(obj).decode()).toString("latin1");
              return Array.from(stream.matchAll(/<([0-9A-Fa-f]+)> Tj/g), (match) =>
                Buffer.from(match[1], "hex").toString("latin1"),
              );
            })
            .join(" ");
          expect(text).toContain(formatted);
          expect(text).toContain("90.05");
          expect(text).not.toMatch(internal);
        }
        const review = { digest: issued.reviewDigest, expires };
        const send = await recordManualSend(ownerId, id, {
          channel: "email",
          reportedSentAt: new Date().toISOString(),
          followUpDate: issued.validUntil,
          expectedSendId: "none",
          review,
          idempotencyKey: randomUUID(),
        });
        await recordQuotationOutcome(ownerId, id, {
          kind,
          summary: "Fictional client response",
          expectedSendId: send.sendId,
          expectedOutcomeId: "none",
          review,
          idempotencyKey: randomUUID(),
        });
        return issued;
      }
      vi.stubEnv("CLIENTOPS_RENEWAL_EXCEPTIONS", "false");
      const initialEdit = {
        ...(
          await db().query(
            'select sales_brief_id "briefId",quote_template_id "templateId" from quotes where id=$1',
            [originalId],
          )
        ).rows[0],
        version: 1,
        previousId: originalId,
        previousDigest: await salesDigest(db(), originalId),
        prices: [
          { rateId, expectedRate: 28000, unitPrice: 23500, discount: 0, reason: fixedReason },
          {
            rateId: extraRate,
            expectedRate: 100.05,
            unitPrice: 100.05,
            discount: 10,
            reason: discountReason,
          },
          { rateId: normalRate, expectedRate: 30.5, unitPrice: 30.5, discount: 0, reason: "" },
        ],
        paymentTerms: input.payment_terms,
        validUntil: saved.valid_until,
        overBudget: false,
        receiptId: randomUUID(),
      };
      await expect(saveSalesQuote(owner, initialEdit)).rejects.toThrow(/disabled/);
      const first = await issueAndRecord(originalId, 24000, fixedReason, "changes_requested");
      vi.stubEnv("CLIENTOPS_RENEWAL_EXCEPTIONS", "true");
      await expect(
        saveSalesQuote(owner, { ...initialEdit, receiptId: randomUUID() }),
      ).rejects.toThrow(/signed revision/i);
      vi.stubEnv("CLIENTOPS_RENEWAL_EXCEPTIONS", "false");
      const rev = await import("@/server/commands/guided-quotation-revision.server");
      const state = await rev.revisionState(ownerId, originalId);
      if (!state.seed) throw Error("Missing replacement form");
      const newReason = "INTERNAL-RENEWAL-REASON-ONLY revised";
      const replacement = {
        ...state.seed,
        prices: [
          { ...state.seed.prices[0], unitPrice: 23000, reason: newReason },
          ...state.seed.prices.slice(1),
        ],
      };
      const review = { expectedState: state.binding, idempotencyKey: randomUUID() };
      await expect(rev.previewGuidedRevision(ownerId, originalId, replacement)).rejects.toThrow(
        /disabled/,
      );
      await expect(
        rev.saveGuidedRevision(ownerId, originalId, replacement, review),
      ).rejects.toThrow(/disabled/);
      vi.stubEnv("CLIENTOPS_RENEWAL_EXCEPTIONS", "true");
      for (const change of [
        { reason: "x" },
        { discount: 5 },
        { unitPrice: 0 },
        { rateId: null, expectedRate: null },
      ]) {
        await expect(
          rev.previewGuidedRevision(ownerId, originalId, {
            ...replacement,
            prices: [{ ...replacement.prices[0], ...change }, ...replacement.prices.slice(1)],
          }),
        ).rejects.toThrow();
      }
      const standardReset = await rev.previewGuidedRevision(ownerId, originalId, {
        ...replacement,
        prices: [{ ...replacement.prices[0], unitPrice: 28000 }, ...replacement.prices.slice(1)],
      });
      expect.soft(standardReset.preview.pricing[0]).toMatchObject({ exception: false, reason: "" });
      const reviewed = await rev.previewGuidedRevision(ownerId, originalId, replacement);
      await db().query("update pricing_templates set unit_price=29000 where id=$1", [rateId]);
      await expect(
        rev.saveGuidedRevision(ownerId, originalId, reviewed.preview.draft, review),
      ).rejects.toThrow(/standard rate changed/);
      await db().query("update pricing_templates set unit_price=28000 where id=$1", [rateId]);
      const independentlyEdited = structuredClone(state.seed.scope);
      independentlyEdited.deliverables[0].quantity = 2;
      await saveBrief(owner, {
        briefId: initialEdit.briefId,
        version: 1,
        scope: independentlyEdited,
        receiptId: randomUUID(),
      });
      const refreshed = await rev.revisionState(ownerId, originalId);
      await expect
        .soft(rev.previewGuidedRevision(ownerId, originalId, replacement))
        .rejects.toThrow(/brief changed/i);
      await saveBrief(owner, {
        briefId: initialEdit.briefId,
        version: refreshed.currentBriefVersion,
        scope: state.seed.scope,
        receiptId: randomUUID(),
      });
      const fresh = await rev.revisionState(ownerId, originalId);
      const revised = await rev.saveGuidedRevision(
        ownerId,
        originalId,
        {
          ...replacement,
          scope: { ...replacement.scope, title: "Revised CRM renewal" },
          validUntil: "2027-01-20",
        },
        { ...review, expectedState: fresh.binding },
      );
      expect(revised.total).toBe(23300.65);
      expect.soft((await renewal.listRenewalDrafts(ownerId)).items[0]).toMatchObject({
        title: "Revised CRM renewal",
        valid_until: "2027-01-20",
        quotation: { quote_id: revised.quoteId },
        progress: { stage: "draft" },
        current_issued_quote_id: originalId,
      });
      // A pre-6A replacement lacks direct links. Only the verified brief and parent may restore them.
      await db().query("update quotes set account_id=null,deal_id=null where id=$1", [
        revised.quoteId,
      ]);
      await db().query("update sales_quote_reviews set digest=$2 where quote_id=$1", [
        revised.quoteId,
        await salesDigest(db(), revised.quoteId),
      ]);
      const legacy = await rev.revisionState(ownerId, originalId);
      if (!legacy.seed) throw Error("Missing prior replacement");
      await expect(
        rev.saveGuidedRevision(ownerId, originalId, legacy.seed, {
          expectedState: legacy.binding,
          idempotencyKey: randomUUID(),
        }),
      ).resolves.toMatchObject({ quoteId: revised.quoteId });
      expect(await guidedQuotationIssue(ownerId, originalId)).toMatchObject({
        current: true,
        versionId: first.versionId,
      });
      vi.stubEnv("CLIENTOPS_RENEWAL_EXCEPTIONS", "false");
      const second = await issueAndRecord(
        revised.quoteId,
        23000,
        newReason,
        "client_indicated_acceptance",
      );
      expect(await guidedQuotationIssue(ownerId, originalId)).toMatchObject({ current: false });
      const accounting = context(accountingId, "accounting");
      const { getRenewalAcceptanceReview, acceptVerifiedRenewal } =
        await import("@/server/commands/renewal-acceptance.server");
      expect(
        await getRenewalAcceptanceReview(accounting, revised.quoteId, second.versionId),
      ).toMatchObject({
        status: "ready",
        total: 23300.65,
        lines: [{ unitPrice: 23000 }, { unitPrice: 90.05 }, { unitPrice: 30.5 }],
      });
      await expect(
        acceptQuoteCommand(accounting, {
          id: revised.quoteId,
          issuedVersionId: second.versionId,
          acceptanceEvidence: { reference: "Bypass" },
        }),
      ).rejects.toThrow(/Accounting verification/);
      await db().query("update engagements set owner=$2 where id=$1", [
        input.engagement_id,
        otherId,
      ]);
      expect
        .soft(await getRenewalAcceptanceReview(accounting, revised.quoteId, second.versionId))
        .not.toMatchObject({ status: "ready" });
      await expect
        .soft(
          acceptVerifiedRenewal(accounting, {
            quoteId: revised.quoteId,
            issuedVersionId: second.versionId,
            evidence: { kind: "signed_document", reference: "Reassigned engagement" },
          }),
        )
        .rejects.toThrow();
      await db().query("update engagements set owner=$2 where id=$1", [
        input.engagement_id,
        ownerId,
      ]);
      const accepted = await acceptVerifiedRenewal(accounting, {
        quoteId: revised.quoteId,
        issuedVersionId: second.versionId,
        evidence: { kind: "signed_document", reference: "Disposable sales evidence" },
      });
      const final = await db().query(
        `select j.total_amount::text amount,d.value::text value,d.status,d.quote_id,old.quote_id baseline,old.status original_status,
      (select count(*)::int from job_sheets where quote_id=$3) jobs from job_sheets j join deals d on d.id=$1 join job_sheets old on old.id=$2 where j.id=$4`,
        [saved.opportunity.deal_id, jobId, revised.quoteId, accepted.jobSheetId],
      );
      expect(final.rows).toEqual([
        {
          amount: "23300.65",
          value: "23300.65",
          status: "won",
          quote_id: revised.quoteId,
          baseline: baselineQuoteId,
          original_status: "draft",
          jobs: 1,
        },
      ]);
      expect((await renewal.listRenewalDrafts(ownerId)).items[0]).toMatchObject({
        receipt: saved.receipt,
        title: "Revised CRM renewal",
        valid_until: "2027-01-20",
        progress: { stage: "acceptance_verified" },
        quotation: { quote_id: revised.quoteId, total: 23300.65 },
      });
      expect(await renewal.reviewRenewalDraft(ownerId, preview.review_id, "save")).toMatchObject({
        receipt: saved.receipt,
        total: 24300.65,
      });
    }, 90000);

    it("merges prepared reviews and verified rejection evidence onto one replacement revision signal", async () => {
      const { ownerId, owner, renewal, input, rateId, service } = await renewalFixture();
      const origin = "https://clientops-uat-20260930.vercel.app",
        submissionPath = "/api/guided-quote-submission?id=";
      const { guidedQuotationIssue } =
          await import("@/server/commands/guided-quotation-issue.server"),
        reviewResult = (result: Awaited<ReturnType<typeof prepareGuidedApprovalReview>>) => {
          if (result.state !== "review") throw new Error(result.message);
          return result.review;
        };
      vi.stubEnv("CLIENTOPS_DEAL_FOLLOW_UP", "true");
      vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "true");
      vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_SIGNER", "ab".repeat(32));
      const preparedDraft = await rpc(owner, "prepare_renewal_draft", {
        ...input,
        lines: [{ rate_id: rateId, quantity: 1, description: service }],
      });
      const saved = await renewal.reviewRenewalDraft(ownerId, preparedDraft.review_id, "save");
      if (saved.status !== "saved") throw Error("Expected saved renewal draft");
      const originalId = saved.quotation.quote_id,
        digest = await salesDigest(db(), originalId),
        approval = await requestQuoteApprovalCommand(owner, {
          id: originalId,
          assignedTo: managerId,
          expectedDigest: digest,
        }),
        decided = await decideGuidedQuote({
          approvalId: approval.id,
          actor: managerId,
          decision: "approve",
          notes: "Approved original renewal.",
          expectedVersion: approval.row_version,
          expectedDigest: digest,
        }),
        expires = Date.now() + 3600000,
        pdf = await guidedQuotationPdf(ownerId, originalId, { digest, expires });
      if (pdf.status !== "converted") throw Error("Expected original renewal PDF");
      await db().query(
        `insert into guided_quotation_issue_grants(owner_id,quote_id,decision_receipt,pdf_receipt,granted_by,reason)
         values($1,$2,$3,$4,$5,'Disposable revision approval test')`,
        [ownerId, originalId, decided.receiptId, pdf.receipt, actorId],
      );
      const issueReady = await guidedQuotationIssue(ownerId, originalId);
      if (issueReady.status !== "ready") throw Error("Expected original renewal issue review");
      const original = await guidedQuotationIssue(ownerId, originalId, {
        digest: issueReady.digest,
        expires,
      });
      if (original.status !== "issued") throw Error("Expected original renewal issued");
      const { recordManualSend, recordQuotationOutcome } =
        await import("@/server/commands/guided-quotation-followthrough.server");
      const review = { digest: original.reviewDigest, expires },
        send = await recordManualSend(ownerId, originalId, {
          channel: "email",
          reportedSentAt: new Date().toISOString(),
          followUpDate: original.validUntil,
          expectedSendId: "none",
          review,
          idempotencyKey: randomUUID(),
        });
      await recordQuotationOutcome(ownerId, originalId, {
        kind: "changes_requested",
        summary: "Client requested a revised renewal scope.",
        expectedSendId: send.sendId,
        expectedOutcomeId: "none",
        review,
        idempotencyKey: randomUUID(),
      });
      const rev = await import("@/server/commands/guided-quotation-revision.server"),
        state = await rev.revisionState(ownerId, originalId);
      if (!state.seed) throw Error("Missing revision seed");
      const preview = await rev.previewGuidedRevision(ownerId, originalId, state.seed),
        replacement = await rev.saveGuidedRevision(ownerId, originalId, preview.preview.draft, {
          expectedState: state.binding,
          idempotencyKey: randomUUID(),
        });
      const briefId = (
        await db().query("select sales_brief_id from quotes where id=$1", [replacement.quoteId])
      ).rows[0].sales_brief_id as string;
      const revisionKey = "quote:" + briefId + ":revision",
        revisionReference = refFor(ownerId, revisionKey),
        routingReference = refFor(ownerId, "quote:" + briefId + ":routing"),
        briefingAt = (reference: string) =>
          rpc(owner, "get_daily_sales_briefing", { view: "deals", reference }),
        fullDeals = async () =>
          (await rpc(owner, "get_daily_sales_briefing", { view: "deals" })) as {
            partial: boolean;
            items: Array<{ reference: string }>;
          };
      const { guidedRevisions } = await import("@/server/native-ops/briefing-deals.server");
      const { attachGuidedRevisionEvidence } =
        await import("@/server/native-ops/guided-approval-signals.server");
      const { catalogActionCandidates } =
        await import("@/server/native-ops/sales-action-catalog.server");
      const { briefingDay } = await import("@/lib/sales-briefing");
      const actionForReplacement = async (actor: RequestAuthorization = owner) =>
        transaction(async (tx) => {
          await tx.query("set transaction isolation level repeatable read, read only");
          const now = new Date().toISOString(),
            day = { now, ...briefingDay(now, "Asia/Singapore") };
          const rows = await attachGuidedRevisionEvidence(
            tx,
            ownerId,
            await guidedRevisions(actor, day, tx),
          );
          return catalogActionCandidates(actor, day, rows, refFor).find(
            (item) => item.family === briefId,
          );
        });
      // This Sales profile owns the editable family but is not the configured pilot.
      const { guidedRevisionRequest } = await import("../guided-quotation-revision-request.server");
      const authSession = await import("@/lib/auth/neon-auth.server");
      const session = vi.spyOn(authSession, "getNeonAuthSession").mockResolvedValue(owner.session);
      const browserRequest = () =>
        guidedRevisionRequest(
          new Request(origin + "/api/guided-quotation-revision?id=" + originalId),
        );
      try {
        await expect(browserRequest()).resolves.toMatchObject({ owner: ownerId });
        vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", salesId);
        await expect(browserRequest()).rejects.toThrow();
        const unavailable = await actionForReplacement();
        expect.soft(unavailable?.link).toBeUndefined();
        expect.soft(unavailable?.urgency).toBe("needs_review");
      } finally {
        session.mockRestore();
        vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", ownerId);
      }
      const fullBefore = await fullDeals();
      expect(fullBefore.partial).toBe(false);
      expect(fullBefore.items.some((item) => item.reference === routingReference)).toBe(false);
      const beforePrepare = await briefingAt(revisionReference);
      expect(beforePrepare.partial).toBe(false);
      expect(beforePrepare.items).toHaveLength(1);
      expect(beforePrepare.items[0]).toMatchObject({
        reference: revisionReference,
        reason: "Replacement draft saved by Sales",
        revision_url: origin + "/api/guided-quotation-revision?id=" + originalId,
      });
      expect(beforePrepare.items[0].approval_review_url).toBeUndefined();
      expect(beforePrepare.items[0].next).toMatch(/prepare/i);
      expect(await actionForReplacement()).toMatchObject({
        link: {
          label: "Review and revise quotation",
          url: beforePrepare.items[0].revision_url,
          audience: "you",
        },
      });
      expect(beforePrepare.items[0]).not.toHaveProperty("sales_action");
      const denyQuote = (
        capability: "quotes.update" | "quotes.view" | "quotes.request_approval",
        resourceId: string,
      ): RequestAuthorization => ({
        ...owner,
        overrides: [
          ...owner.overrides,
          {
            profileId: ownerId,
            capability,
            resourceType: "quote",
            resourceId,
            effect: "deny",
            departmentId: null,
            teamId: null,
            revokedAt: null,
            expiresAt: null,
          },
        ],
      });
      // Without a prepared review, losing edit rights cannot produce a button.
      expect(
        (await actionForReplacement(denyQuote("quotes.update", originalId)))?.link,
      ).toBeUndefined();

      await db().query(
        "update sales_quote_reviewer_assignments set revoked_at=now() where quote_id=$1",
        [replacement.quoteId],
      );
      try {
        const noReviewer = await briefingAt(revisionReference);
        expect(noReviewer.items).toHaveLength(1);
        expect(noReviewer.items[0].approval_review_url).toBeUndefined();
        expect(noReviewer.items[0].next).not.toMatch(/prepare/i);
        expect(noReviewer.items[0].next).toMatch(/Review the saved changes/);
      } finally {
        await db().query(
          "update sales_quote_reviewer_assignments set revoked_at=null where quote_id=$1",
          [replacement.quoteId],
        );
      }
      const replacementDigest = await salesDigest(db(), replacement.quoteId);
      await db().query("update sales_quote_reviews set digest=$2 where quote_id=$1", [
        replacement.quoteId,
        "0".repeat(64),
      ]);
      try {
        const unready = await briefingAt(revisionReference);
        expect(unready.items).toHaveLength(1);
        expect(unready.items[0].approval_review_url).toBeUndefined();
        expect(unready.items[0].next).not.toMatch(/prepare/i);
        expect((await actionForReplacement())?.link).toBeUndefined();
        expect(unready.items[0].next).toMatch(/Review the saved changes/);
      } finally {
        await db().query("update sales_quote_reviews set digest=$2 where quote_id=$1", [
          replacement.quoteId,
          replacementDigest,
        ]);
      }

      const preparedReview = reviewResult(
          await prepareGuidedApprovalReview(ownerId, replacement.quoteId),
        ),
        afterPrepare = await briefingAt(revisionReference);
      expect(afterPrepare.items).toHaveLength(1);
      expect(afterPrepare.items[0]).toMatchObject({
        reference: revisionReference,
        reason: "Replacement draft saved by Sales",
        approval_review_url: origin + submissionPath + preparedReview.reviewId,
        approval_summary: { quoteId: replacement.quoteId },
      });
      expect(afterPrepare.items[0].next).toMatch(/Review and submit for approval/);
      expect((await actionForReplacement())?.link).toEqual({
        label: "Review and submit for approval",
        url: afterPrepare.items[0].approval_review_url,
        audience: "you",
      });
      await db().query(
        `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
        values($1,'quotes.request_approval','deny','quote',$2,'Revision permission test',$3)`,
        [ownerId, replacement.quoteId, actorId],
      );
      try {
        const denied = await briefingAt(revisionReference);
        expect(denied.partial).toBe(false);
        expect.soft(denied.items[0].approval_review_url).toBeUndefined();
        expect(denied.items[0].next).toBe(
          "Review the saved changes and check your access with an administrator.",
        );
        expect(denied.items[0].revision_url).toBe(afterPrepare.items[0].revision_url);
        expect(denied.items[0]).not.toHaveProperty("approval_summary");
        expect((await actionForReplacement())?.link).toBeUndefined();
        expect(denied.items[0]).not.toHaveProperty("approval_review_expires_at");
      } finally {
        await db().query(
          "delete from permission_overrides where profile_id=$1 and resource_id=$2 and reason='Revision permission test'",
          [ownerId, replacement.quoteId],
        );
      }

      expect((await briefingAt(revisionReference)).items[0].approval_review_url).toBe(
        afterPrepare.items[0].approval_review_url,
      );
      // The original workspace and the prepared replacement have distinct
      // permission targets. Keep the original denial in force through confirmation.
      const { loadProfileAuthorizations } = await import("@/server/auth/authorization.server");
      const denyOriginal = await db().query(
        `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
         values($1,'quotes.update','deny','quote',$2,'Original edit denial only',$3) returning id`,
        [ownerId, originalId, actorId],
      );
      let confirmed: ReturnType<typeof reviewResult>;
      try {
        const restricted = (await loadProfileAuthorizations(db(), [ownerId])).get(ownerId)!;
        await expect(
          rev.previewGuidedRevision(ownerId, originalId, preview.preview.draft),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        const submission = await actionForReplacement(restricted);
        expect.soft(submission).toMatchObject({
          owner: "You",
          urgency: "ready_now",
          link: {
            label: "Review and submit for approval",
            audience: "you",
            url: origin + submissionPath + preparedReview.reviewId,
          },
        });
        expect(
          (
            await actionForReplacement({
              ...restricted,
              session: { ...restricted.session, user: { ...restricted.session.user, id: salesId } },
            })
          )?.link,
        ).toBeUndefined();
        expect(
          (await actionForReplacement(denyQuote("quotes.view", replacement.quoteId)))?.link,
        ).toBeUndefined();
        expect
          .soft(
            (await actionForReplacement(denyQuote("quotes.request_approval", replacement.quoteId)))
              ?.link,
          )
          .toBeUndefined();
        confirmed = reviewResult(
          await confirmGuidedApprovalReview(ownerId, preparedReview.reviewId),
        );
        expect(confirmed.receipt?.quoteId).toBe(replacement.quoteId);
      } finally {
        await db().query("delete from permission_overrides where id=$1", [denyOriginal.rows[0].id]);
      }
      const receipt = confirmed.receipt!,
        afterConfirm = await briefingAt(revisionReference);
      expect(afterConfirm.items).toHaveLength(1);
      expect(afterConfirm.items[0]).toMatchObject({
        reference: refFor(ownerId, "quote:" + briefId + ":review"),
        reason: "Pending review",
        approval_id: receipt.approvalId,
        approval_request_receipt: receipt.receiptId,
        reviewer_name: managerId,
      });
      const approvalRow = (
          await db().query("select row_version from human_approvals where id=$1", [
            receipt.approvalId,
          ])
        ).rows[0],
        notes = "Revise <renewal> successor & pricing",
        rejected = await decideGuidedQuote({
          approvalId: receipt.approvalId,
          actor: managerId,
          decision: "reject",
          notes,
          expectedVersion: approvalRow.row_version,
          expectedDigest: replacementDigest,
        });
      const fullReject = await fullDeals();
      expect(fullReject.items.some((item) => item.reference === routingReference)).toBe(false);
      const afterReject = await briefingAt(revisionReference);
      expect(afterReject.partial).toBe(false);
      expect(afterReject.items).toHaveLength(1);
      expect(afterReject.items[0]).toMatchObject({
        reference: revisionReference,
        reason: "Changes requested",
        revision_url: origin + "/api/guided-quotation-revision?id=" + originalId,
        approval_id: receipt.approvalId,
        approval_request_receipt: receipt.receiptId,
        reviewer_name: managerId,
        decision_receipt: rejected.receiptId,
        reviewer_notes: notes,
      });
      vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
      const replacementPage = await getSalesActionCentre(owner, {
        view: "actions",
        reference: revisionReference,
      });
      expect(replacementPage).toMatchObject({ partial: false, total: 1 });
      expect(replacementPage.items).toMatchObject([
        {
          reference: routingReference,
          reason: "Changes requested",
          link: { label: "Review and revise quotation", url: afterReject.items[0].revision_url },
        },
      ]);
      expect(JSON.stringify(replacementPage)).not.toContain(notes);
      const revisionAction = await actionForReplacement();
      expect(revisionAction?.link?.label).toBe("Review and revise quotation");
      expect(JSON.stringify(revisionAction)).not.toContain(notes);
      // Exercise isolated variants of this exact rejection without mutating its
      // durable history. Roll back every variant, including the legacy case.
      const variants = [
        ["missing approval", "delete from human_approvals where id=$1", receipt.approvalId],
        [
          "superseded approval",
          "update human_approvals set status='superseded',superseded_by=gen_random_uuid() where id=$1",
          receipt.approvalId,
        ],
        ["missing decision", "delete from command_receipts where id=$1", rejected.receiptId],
        [
          "wrong decision",
          "update command_receipts set result=jsonb_set(result,'{approvalId}',to_jsonb(gen_random_uuid())) where id=$1",
          rejected.receiptId,
        ],
        [
          "missing guided view",
          "update guided_quote_approval_reviews set snapshot_digest=repeat('0',64) where id=$1",
          preparedReview.reviewId,
        ],
        [
          "mismatched approval",
          "insert into human_approvals(approval_type,requested_by,assigned_to,status,context_data,decided_at) select approval_type,requested_by,assigned_to,status,context_data,now() from human_approvals where id=$1",
          receipt.approvalId,
        ],
        [
          "orphaned submission receipt",
          "delete from guided_quote_approval_reviews where id=$1",
          preparedReview.reviewId,
        ],
        [
          "denied legacy rejection",
          "delete from guided_quote_approval_reviews where id=$1",
          preparedReview.reviewId,
        ],
        [
          "legacy rejection",
          "delete from guided_quote_approval_reviews where id=$1",
          preparedReview.reviewId,
        ],
      ] as const;
      for (const [label, sql, key] of variants) {
        const client = await db().connect();
        try {
          await client.query("begin");
          await client.query("set local session_replication_role = replica");
          expect((await client.query(sql, [key])).rowCount).toBe(1);
          if (label.endsWith("legacy rejection"))
            await client.query("delete from command_receipts where id=$1", [receipt.receiptId]);
          if (label === "denied legacy rejection")
            await client.query(
              `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
             values($1,'approvals.view','deny','human_approval',$2,'Legacy revision visibility test',$3)`,
              [ownerId, receipt.approvalId, actorId],
            );
          if (label === "mismatched approval")
            await client.query(
              `insert into command_receipts(scope,actor_id,idempotency_key,request_hash,result)
              select c.scope,c.actor_id,a.id::text,c.request_hash,jsonb_set(c.result,'{approvalId}',to_jsonb(a.id::text))
              from command_receipts c join human_approvals a on a.context_data->>'quote_id'=$1
              where c.id=$2 and a.id<>$3`,
              [replacement.quoteId, rejected.receiptId, receipt.approvalId],
            );
          await client.query("set local session_replication_role = origin");
          const tx = client as unknown as Queryable;
          const now = new Date().toISOString(),
            day = { now, ...briefingDay(now, "Asia/Singapore") };
          const raw = await guidedRevisions(owner, day, tx);
          const rows = await attachGuidedRevisionEvidence(tx, ownerId, raw);
          const candidate = catalogActionCandidates(owner, day, rows, refFor).find(
            (row) => row.family === briefId,
          );
          expect(rows.find((row) => row.key === revisionKey)?.revision_url).toBe(
            beforePrepare.items[0].revision_url,
          );
          if (label === "legacy rejection") {
            expect.soft(candidate?.link?.url, label).toBe(beforePrepare.items[0].revision_url);
            expect(
              rows.find((row) => row.key === revisionKey)?.approval_request_receipt,
            ).toBeUndefined();
          } else {
            expect.soft(candidate?.link, label).toBeUndefined();
            expect
              .soft(
                catalogActionCandidates(owner, day, raw, refFor).find(
                  (row) => row.family === briefId,
                )?.link,
                label,
              )
              .toBeUndefined();
          }
        } finally {
          await client.query("rollback");
          client.release();
        }
      }
      const byOldReference = await briefingAt(afterConfirm.items[0].reference);
      expect(byOldReference.items).toHaveLength(1);
      expect(byOldReference.items[0]).toMatchObject({
        reason: "Changes requested",
        decision_receipt: rejected.receiptId,
      });
      await db().query(
        `insert into permission_overrides(
           profile_id,capability,effect,resource_type,resource_id,reason,granted_by
         ) values($1,'approvals.view','deny','human_approval',$2,'Hide rejected revision feedback',$3)`,
        [ownerId, receipt.approvalId, actorId],
      );
      try {
        const restrictedOwner = {
          ...owner,
          overrides: [
            {
              profileId: ownerId,
              capability: "approvals.view" as const,
              resourceType: "human_approval",
              resourceId: receipt.approvalId,
              effect: "deny" as const,
              departmentId: null,
              teamId: null,
              revokedAt: null,
              expiresAt: null,
            },
          ],
        };
        const hiddenRejected = await rpc(restrictedOwner, "get_daily_sales_briefing", {
          view: "deals",
          reference: revisionReference,
        });
        expect(hiddenRejected.partial).toBe(false);
        expect(hiddenRejected.items).toHaveLength(1);
        expect(hiddenRejected.items[0]).toMatchObject({
          reason: "Changes requested",
          revision_url: origin + "/api/guided-quotation-revision?id=" + originalId,
        });
        expect(hiddenRejected.items[0]).not.toHaveProperty("reviewer_notes");
        expect(hiddenRejected.items[0]).not.toHaveProperty("approval_id");
        expect(hiddenRejected.items[0]).not.toHaveProperty("approval_request_receipt");
        expect((await actionForReplacement(restrictedOwner))?.link).toBeUndefined();
        expect(hiddenRejected.items[0]).not.toHaveProperty("decision_receipt");
        expect(JSON.stringify(hiddenRejected)).not.toContain(notes);
        expect(JSON.stringify(hiddenRejected)).not.toContain(rejected.receiptId);
      } finally {
        await db().query(
          "delete from permission_overrides where profile_id=$1 and reason='Hide rejected revision feedback'",
          [ownerId],
        );
      }
      const rejectedState = await rev.revisionState(ownerId, originalId);
      if (rejectedState.seed) {
        const successorPreview = await rev.previewGuidedRevision(
            ownerId,
            originalId,
            rejectedState.seed,
          ),
          successor = await rev.saveGuidedRevision(
            ownerId,
            originalId,
            successorPreview.preview.draft,
            { expectedState: rejectedState.binding, idempotencyKey: randomUUID() },
          );
        expect(successor.quoteId).not.toBe(replacement.quoteId);
        const fullSuccessor = await fullDeals();
        expect(fullSuccessor.items.some((item) => item.reference === routingReference)).toBe(false);
        const afterSuccessor = await briefingAt(revisionReference);
        expect(afterSuccessor.items).toHaveLength(1);
        expect(afterSuccessor.items[0]).toMatchObject({
          reference: revisionReference,
          reason: "Replacement draft saved by Sales",
        });
        expect(afterSuccessor.items[0].approval_request_receipt).toBeUndefined();
      }
    }, 120000);
  });

  describe("guided approval submission", () => {
    let consent: ReturnType<typeof vi.spyOn>;

    beforeEach(async () => {
      useNativeOAuth();
      for (const [key, value] of Object.entries({
        CLIENTOPS_SALES_PILOT: "true",
        CLIENTOPS_CAMPAIGN_PILOT: "true",
        CLIENTOPS_NATIVE_OPS: "true",
        CLIENTOPS_NATIVE_CUTOVER: "true",
        CLIENTOPS_MCP_OAUTH: "true",
        CLIENTOPS_QUOTATION_QUOTE_PILOT: "true",
        CLIENTOPS_GUIDED_QUOTE_DECISIONS: "true",
        CLIENTOPS_GUIDED_QUOTE_REVIEWER: managerId,
        CLIENTOPS_GUIDED_QUOTE_SIGNER: "ab".repeat(32),
        CLIENTOPS_GUIDED_APPROVAL_SUBMISSION: "true",
        CLIENTOPS_RENEWAL_FOLLOWTHROUGH: "true",
        CLIENTOPS_LEAD_DRAFTS: "true",
        CLIENTOPS_LEAD_DRAFT_OWNER: salesId,
        CLIENTOPS_LEAD_DRAFT_CLIENT: "11".repeat(32),
        CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
        CLIENTOPS_CALLBACK_SAVE_KEY: "ab".repeat(32),
        CLIENTOPS_CALLBACK_REHEARSAL_KEY: "ef".repeat(32),
        CLIENTOPS_CALLBACK_ISSUER_PIN: "https://uat.neon.tech/clientops_uat/auth",
        CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
        CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
        NEON_AUTH_URL: "https://uat.neon.tech/clientops_uat/auth",
      }))
        vi.stubEnv(key, value);
      const gate = await import("../lead-draft-access.server");
      consent = vi.spyOn(gate, "leadConsent").mockImplementation(async () => {
        holder.consents++;
        holder.charge?.();
        return "a".repeat(64);
      });
    });

    afterEach(() => {
      consent?.mockRestore();
      vi.unstubAllEnvs();
    });

    type ApprovalResult = Awaited<ReturnType<typeof prepareGuidedApprovalReview>>;
    type ReviewView = Extract<ApprovalResult, { state: "review" }>["review"];

    function reviewOf(result: ApprovalResult): ReviewView {
      expect(result.state).toBe("review");
      if (result.state !== "review") throw new Error(result.message);
      return result.review;
    }

    function blockedOf(result: ApprovalResult) {
      expect(result.state).toBe("blocked");
      if (result.state !== "blocked") throw new Error("Expected blocked approval result");
      return result;
    }

    function specialScope() {
      const next = structuredClone(scope);
      next.title = "Launch <Plan>";
      next.objective = "Grow <enquiries> & win";
      next.dependencies = "Client's assets & <links>";
      return next;
    }

    async function approvalFixture(
      options: {
        company?: string;
        scope?: ReturnType<typeof specialScope>;
        reason?: string;
        unitPrice?: number;
        validUntil?: string;
        pilotAssignment?: boolean;
      } = {},
      actor = sales,
    ) {
      const owner = actor.actor.profileId;
      const leadId = randomUUID(),
        company = options.company ?? "Atlas & <Studio>",
        reason = options.reason ?? "Internal <reason> & margin",
        templateId = (
          await db().query(
            "select id from quote_templates where active and business_unit='fimmick' limit 1",
          )
        ).rows[0].id as string;
      await db().query(
        "insert into leads(id,company_name,assigned_to,source,status) values($1,$2,$3,'email','new')",
        [leadId, company, owner],
      );
      const brief = await saveBrief(actor, {
        leadId,
        version: 0,
        scope: options.scope ?? specialScope(),
        receiptId: randomUUID(),
      });
      const saved = await saveSalesQuote(actor, {
        briefId: brief.id,
        version: 1,
        templateId,
        prices: [
          {
            rateId: null,
            unitPrice: options.unitPrice ?? 1100,
            discount: 10,
            reason,
          },
        ],
        paymentTerms: "30 days",
        validUntil: options.validUntil ?? "2099-10-01",
        overBudget: false,
        receiptId: randomUUID(),
      });
      if (options.pilotAssignment !== false)
        await db().query(
          "insert into sales_quote_reviewer_assignments(quote_id,owner_id,reviewer_id,reason) values($1,$2,$3,'Guided approval UAT test')",
          [saved.id, owner, managerId],
        );
      const quote = (await db().query("select * from quotes where id=$1", [saved.id])).rows[0];
      const digest = await salesDigest(db(), saved.id);
      return { leadId, brief, saved, q: quote, templateId, digest } as const;
    }

    async function approvalEvidence(quoteId: string, reviewId: string, owner = salesId) {
      return (
        await db().query(
          `select
             (select count(*)::int from human_approvals
               where approval_type='quote_send' and context_data->>'quote_id'=$5) approvals,
             (select count(*)::int from command_receipts
               where scope=$3 and actor_id=$2 and idempotency_key=$4) receipts,
             (select count(*)::int from quote_versions where quote_id=$1) versions,
             (select count(*)::int from guided_quotation_pdfs where quote_id=$1) pdfs,
             (select count(*)::int from guided_quotation_issues where quote_id=$1) issues,
             (select count(*)::int from guided_quotation_sends where quote_id=$1) sends,
             (select count(*)::int from guided_quotation_followups where quote_id=$1) followups,
             (select count(*)::int from job_sheets where quote_id=$1) jobs`,
          [quoteId, owner, GUIDED_APPROVAL_REQUEST_SCOPE, reviewId, quoteId],
        )
      ).rows[0];
    }

    async function pendingReviewRow(reviewId: string) {
      return (
        await db().query(
          `select id,owner_id,quote_id,reviewer_id,brief_version,snapshot_digest,state,
                  approval_id,receipt_id,confirmed_at,created_at,expires_at
             from guided_quote_approval_reviews where id=$1`,
          [reviewId],
        )
      ).rows[0];
    }

    async function expiredPendingReview(f: Awaited<ReturnType<typeof approvalFixture>>) {
      const reviewId = randomUUID(),
        createdAt = new Date(Date.now() - 2 * 60 * 60 * 1000),
        expiresAt = new Date(Date.now() - 60 * 60 * 1000);
      await db().query(
        `insert into guided_quote_approval_reviews(
           id,owner_id,quote_id,reviewer_id,brief_version,snapshot_digest,state,created_at,expires_at
         ) values($1,$2,$3,$4,1,$5,'pending',$6,$7)`,
        [reviewId, salesId, f.q.id, managerId, f.digest, createdAt, expiresAt],
      );
      return reviewId;
    }

    async function renewalApprovalFixture() {
      const suffix = randomUUID().slice(0, 8),
        accountId = randomUUID(),
        clientId = randomUUID(),
        productId = randomUUID(),
        engagementId = randomUUID(),
        dealId = randomUUID(),
        renewalReviewId = randomUUID(),
        renewalReceiptId = randomUUID(),
        renewalDraftId = randomUUID(),
        templateId = (
          await db().query(
            "select id from quote_templates where active and business_unit='fimmick' limit 1",
          )
        ).rows[0].id as string;
      await db().query("insert into accounts(id,name,account_owner) values($1,$2,$3)", [
        accountId,
        "Renewal approval UAT account " + suffix,
        salesId,
      ]);
      await db().query(
        "insert into clients(id,company_name,account_id,account_owner) values($1,$2,$3,$4)",
        [clientId, "Renewal <Client> & Co " + suffix, accountId, salesId],
      );
      await db().query(
        "insert into products(id,name,billing_type) values($1,'UAT renewal product','retainer')",
        [productId],
      );
      await db().query(
        `insert into engagements(id,client_id,product_id,owner,value,billing_period,start_date,renewal_date,status,health_score,renewal_risk,last_touch_at)
         values($1,$2,$3,$4,1980,'monthly','2026-01-01','2027-01-10','active',60,'medium','2026-10-01')`,
        [engagementId, clientId, productId, salesId],
      );
      const brief = await saveBrief(sales, {
        clientId,
        version: 0,
        scope: specialScope(),
        receiptId: randomUUID(),
      });
      const saved = await saveSalesQuote(sales, {
        briefId: brief.id,
        version: 1,
        templateId,
        prices: [
          {
            rateId: null,
            unitPrice: 1100,
            discount: 10,
            reason: "Renewal <reason> & margin",
          },
        ],
        paymentTerms: "30 days",
        validUntil: "2099-10-01",
        overBudget: false,
        receiptId: randomUUID(),
      });
      await db().query(
        "insert into sales_quote_reviewer_assignments(quote_id,owner_id,reviewer_id,reason) values($1,$2,$3,'Guided renewal approval UAT test')",
        [saved.id, salesId, managerId],
      );
      await db().query(
        `insert into command_receipts(id,scope,actor_id,idempotency_key,request_hash)
         values($1,'test.renewal.draft',$2,$3,$4)`,
        [renewalReceiptId, salesId, renewalReceiptId, "a".repeat(64)],
      );
      await db().query(
        `insert into sales_renewal_reviews(
           id,owner_id,engagement_id,client_digest,consent_digest,sealed,state,expires_at
         ) values($1,$2,$3,$4,$5,null,'saved',now()+interval '1 day')`,
        [renewalReviewId, salesId, engagementId, "0".repeat(64), "1".repeat(64)],
      );
      await db().query(
        `insert into deals(
           id,account_id,quote_id,name,stage,status,probability,value,currency,
           expected_close_date,owner,renewal_engagement_id
         ) values($1,$2,$3,$4,'proposal','open',0,1980,'HKD','2027-01-10',$5,$6)`,
        [dealId, accountId, saved.id, "Renewal approval <deal> " + suffix, salesId, engagementId],
      );
      await db().query(
        `insert into sales_renewal_drafts(
           id,owner_id,engagement_id,client_id,account_id,review_id,receipt_id,
           deal_id,brief_id,quote_id,proposal
         ) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
        [
          renewalDraftId,
          salesId,
          engagementId,
          clientId,
          accountId,
          renewalReviewId,
          renewalReceiptId,
          dealId,
          brief.id,
          saved.id,
          JSON.stringify({
            company: "Renewal <Client> & Co " + suffix,
            goal: "renew",
            title: "Renewal approval <title>",
            currency: "HKD",
            lines: [],
            total: 1980,
            source_hash: "b".repeat(64),
          }),
        ],
      );
      await db().query("update quotes set account_id=$1,deal_id=$2 where id=$3", [
        accountId,
        dealId,
        saved.id,
      ]);
      const digest = await salesDigest(db(), saved.id);
      await db().query("update sales_quote_reviews set digest=$1 where quote_id=$2", [
        digest,
        saved.id,
      ]);
      const quote = (await db().query("select * from quotes where id=$1", [saved.id])).rows[0];
      return {
        accountId,
        clientId,
        engagementId,
        brief,
        q: quote,
        digest,
      } as const;
    }

    it("prepares the exact private summary, reuses the pending review, and serializes prepares", async () => {
      const f = await approvalFixture();
      const prepared = reviewOf(await prepareGuidedApprovalReview(salesId, f.q.id));
      expect(prepared).toMatchObject({
        state: "pending",
        digest: f.digest,
        reviewerId: managerId,
        receipt: null,
        summary: {
          quoteId: f.q.id,
          quoteNumber: f.q.number,
          company: "Atlas & <Studio>",
          businessUnit: "fimmick",
          briefTitle: "Launch <Plan>",
          briefVersion: 1,
          currency: "HKD",
          total: 1980,
          validUntil: "2099-10-01",
          reviewer: { id: managerId, name: managerId },
          pricing: [
            {
              service: "Creative",
              description: "Launch video",
              quantity: 2,
              standard: null,
              gross: 1100,
              discount: 10,
              net: 990,
              total: 1980,
              exception: true,
              reason: "Internal <reason> & margin",
            },
          ],
          budget: 2000,
          budgetVariance: 20,
          scope: {
            objective: "Grow <enquiries> & win",
            audience: "Retail teams",
            timeline: "Two weeks",
            kpi: "300 enquiries",
            dependencies: "Client's assets & <links>",
            exclusions: "Paid media",
          },
        },
        current: { quoteStatus: "draft", approvalStatus: "none" },
      });
      expect(new Date(prepared.expiresAt).toISOString()).toBe(prepared.expiresAt);
      expect(Date.parse(prepared.expiresAt)).toBeGreaterThan(Date.now() + 29 * 60 * 1000);
      expect(Date.parse(prepared.expiresAt)).toBeLessThanOrEqual(
        Date.now() + 30 * 60 * 1000 + 5000,
      );
      expect(Object.keys(prepared.summary)).not.toContain("digest");
      expect(await approvalEvidence(f.q.id, prepared.reviewId)).toEqual({
        approvals: 0,
        receipts: 0,
        versions: 0,
        pdfs: 0,
        issues: 0,
        sends: 0,
        followups: 0,
        jobs: 0,
      });

      expect(await prepareGuidedApprovalReview(salesId, f.q.id)).toEqual({
        state: "review",
        review: prepared,
      });

      const concurrent = await approvalFixture();
      const [first, second] = await Promise.all([
        prepareGuidedApprovalReview(salesId, concurrent.q.id),
        prepareGuidedApprovalReview(salesId, concurrent.q.id),
      ]);
      expect(reviewOf(first).reviewId).toBe(reviewOf(second).reviewId);
      expect(
        (
          await db().query(
            "select count(*)::int count from guided_quote_approval_reviews where owner_id=$1 and quote_id=$2 and state='pending'",
            [salesId, concurrent.q.id],
          )
        ).rows[0].count,
      ).toBe(1);
      expect(
        (
          await db().query(
            "select count(*)::int count from human_approvals where context_data->>'quote_id'=$1",
            [concurrent.q.id],
          )
        ).rows[0].count,
      ).toBe(0);
    }, 30000);

    it("replaces expired and changed pending reviews while refusing cancelled and expired confirmation writes", async () => {
      const expired = await approvalFixture();
      const expiredId = await expiredPendingReview(expired);
      const expiredView = await readGuidedApprovalReview(salesId, expiredId);
      expect(expiredView).toMatchObject({
        reviewId: expiredId,
        state: "expired",
      });
      expect(new Date(expiredView!.expiresAt).toISOString()).toBe(expiredView!.expiresAt);
      const expiredConfirm = blockedOf(await confirmGuidedApprovalReview(salesId, expiredId));
      expect(expiredConfirm.reason).toBe("review_expired");
      expect((await pendingReviewRow(expiredId)).state).toBe("pending");
      expect(await approvalEvidence(expired.q.id, expiredId)).toMatchObject({
        approvals: 0,
        receipts: 0,
      });
      const replacement = reviewOf(await prepareGuidedApprovalReview(salesId, expired.q.id));
      expect(replacement.reviewId).not.toBe(expiredId);
      expect((await pendingReviewRow(expiredId)).state).toBe("superseded");

      const changed = await approvalFixture();
      const original = reviewOf(await prepareGuidedApprovalReview(salesId, changed.q.id));
      const edited = await saveSalesQuote(sales, {
        briefId: changed.brief.id,
        version: 1,
        templateId: changed.templateId,
        previousId: changed.q.id,
        previousDigest: changed.digest,
        prices: [
          {
            rateId: null,
            unitPrice: 1100,
            discount: 10,
            reason: "Updated <reason> & margin",
          },
        ],
        paymentTerms: "30 days",
        validUntil: "2099-10-01",
        overBudget: false,
        receiptId: randomUUID(),
      });
      expect(edited.id).toBe(changed.q.id);
      const refreshed = reviewOf(await prepareGuidedApprovalReview(salesId, changed.q.id));
      expect(refreshed.reviewId).not.toBe(original.reviewId);
      expect(refreshed.digest).not.toBe(original.digest);
      expect((await pendingReviewRow(original.reviewId)).state).toBe("superseded");
      const supersededConfirm = blockedOf(
        await confirmGuidedApprovalReview(salesId, original.reviewId),
      );
      expect(supersededConfirm.reason).toBe("review_unavailable");
      expect(
        (
          await db().query("select state from guided_quote_approval_reviews where id=$1", [
            original.reviewId,
          ])
        ).rows[0].state,
      ).toBe("superseded");

      const stale = await approvalFixture();
      const staleReview = reviewOf(await prepareGuidedApprovalReview(salesId, stale.q.id));
      await db().query(
        "update sales_quote_reviews set pricing=jsonb_set(pricing,'{0,reason}',to_jsonb($2::text)) where quote_id=$1",
        [stale.q.id, "Changed after prepare"],
      );
      expect(await readGuidedApprovalReview(salesId, staleReview.reviewId)).toBeNull();
      const staleConfirm = blockedOf(
        await confirmGuidedApprovalReview(salesId, staleReview.reviewId),
      );
      expect(staleConfirm.reason).toBe("quote_changed");
      expect(await approvalEvidence(stale.q.id, staleReview.reviewId)).toMatchObject({
        approvals: 0,
        receipts: 0,
      });
      expect((await pendingReviewRow(staleReview.reviewId)).state).toBe("pending");

      const cancelled = await approvalFixture();
      const cancelledReview = reviewOf(await prepareGuidedApprovalReview(salesId, cancelled.q.id));
      await db().query(
        "update guided_quote_approval_reviews set state='cancelled' where id=$1 and state='pending'",
        [cancelledReview.reviewId],
      );
      const cancelledConfirm = blockedOf(
        await confirmGuidedApprovalReview(salesId, cancelledReview.reviewId),
      );
      expect(cancelledConfirm.reason).toBe("review_unavailable");
      expect((await pendingReviewRow(cancelledReview.reviewId)).state).toBe("cancelled");
      expect(await approvalEvidence(cancelled.q.id, cancelledReview.reviewId)).toMatchObject({
        approvals: 0,
        receipts: 0,
      });
    }, 30000);

    it("confirms one approval and receipt, replays it, and serializes concurrent confirms and legacy requests", async () => {
      const f = await approvalFixture();
      const prepared = reviewOf(await prepareGuidedApprovalReview(salesId, f.q.id));
      const confirmed = reviewOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId));
      expect(confirmed).toMatchObject({
        reviewId: prepared.reviewId,
        state: "confirmed",
        digest: f.digest,
        reviewerId: managerId,
        receipt: {
          reviewId: prepared.reviewId,
          quoteId: f.q.id,
          quoteNumber: f.q.number,
          ownerId: salesId,
          reviewerId: managerId,
          reviewerName: managerId,
          currency: "HKD",
          total: 1980,
          briefVersion: 1,
          digest: f.digest,
        },
        current: { quoteStatus: "pending_approval", approvalStatus: "pending" },
      });
      const receipt = confirmed.receipt!;
      expect(receipt.approvalId).toEqual(expect.any(String));
      expect(receipt.receiptId).toEqual(expect.any(String));
      expect(new Date(receipt.confirmedAt).toISOString()).toBe(receipt.confirmedAt);
      expect(confirmed.current).toMatchObject({
        approvalId: receipt.approvalId,
        managerUrl:
          "https://clientops-uat-20260930.vercel.app/api/guided-quote-approval?id=" +
          receipt.approvalId,
      });
      expect(await approvalEvidence(f.q.id, prepared.reviewId)).toEqual({
        approvals: 1,
        receipts: 1,
        versions: 0,
        pdfs: 0,
        issues: 0,
        sends: 0,
        followups: 0,
        jobs: 0,
      });
      expect(
        (
          await db().query(
            "select status,approved_by,issued_version_id,accepted_version_id from quotes where id=$1",
            [f.q.id],
          )
        ).rows[0],
      ).toEqual({
        status: "pending_approval",
        approved_by: null,
        issued_version_id: null,
        accepted_version_id: null,
      });
      expect(
        (
          await db().query(
            `select requested_by,assigned_to,status,context_data
               from human_approvals where id=$1`,
            [receipt.approvalId],
          )
        ).rows[0],
      ).toMatchObject({
        requested_by: salesId,
        assigned_to: managerId,
        status: "pending",
        context_data: {
          quote_id: f.q.id,
          quote_number: f.q.number,
          total_value: 1980,
          currency: "HKD",
          sales_digest: f.digest,
        },
      });
      const storedReceipt = (
        await db().query(
          `select scope,actor_id,idempotency_key,result
             from command_receipts where id=$1`,
          [receipt.receiptId],
        )
      ).rows[0];
      expect(storedReceipt).toMatchObject({
        scope: GUIDED_APPROVAL_REQUEST_SCOPE,
        actor_id: salesId,
        idempotency_key: prepared.reviewId,
        result: receipt,
      });
      const reviewRow = await pendingReviewRow(prepared.reviewId);
      expect(reviewRow).toMatchObject({
        state: "confirmed",
        approval_id: receipt.approvalId,
        receipt_id: receipt.receiptId,
      });
      expect(reviewRow.confirmed_at).toBeInstanceOf(Date);

      expect(await confirmGuidedApprovalReview(salesId, prepared.reviewId)).toEqual({
        state: "review",
        review: confirmed,
      });

      const racedConfirm = await approvalFixture();
      const raced = reviewOf(await prepareGuidedApprovalReview(salesId, racedConfirm.q.id));
      const [confirmOne, confirmTwo] = await Promise.all([
        confirmGuidedApprovalReview(salesId, raced.reviewId),
        confirmGuidedApprovalReview(salesId, raced.reviewId),
      ]);
      expect(reviewOf(confirmOne).receipt).toEqual(reviewOf(confirmTwo).receipt);
      expect(await approvalEvidence(racedConfirm.q.id, raced.reviewId)).toEqual({
        approvals: 1,
        receipts: 1,
        versions: 0,
        pdfs: 0,
        issues: 0,
        sends: 0,
        followups: 0,
        jobs: 0,
      });

      const legacy = await approvalFixture();
      const legacyReview = reviewOf(await prepareGuidedApprovalReview(salesId, legacy.q.id));
      const [legacyOutcome, confirmOutcome] = await Promise.allSettled([
        requestQuoteApprovalCommand(sales, {
          id: legacy.q.id,
          assignedTo: managerId,
          expectedDigest: legacy.digest,
        }),
        confirmGuidedApprovalReview(salesId, legacyReview.reviewId),
      ]);
      expect(legacyOutcome.status).toBe("fulfilled");
      expect(confirmOutcome.status).toBe("fulfilled");
      if (legacyOutcome.status !== "fulfilled" || confirmOutcome.status !== "fulfilled")
        throw new Error("Legacy race failed");
      const legacyApproval = legacyOutcome.value;
      const raceResult = confirmOutcome.value;
      if (raceResult.state === "review") {
        expect(raceResult.review.receipt?.approvalId).toBe(legacyApproval.id);
      } else {
        expect(raceResult).toMatchObject({
          reason: "existing_approval",
          approvalId: legacyApproval.id,
        });
      }
      expect(
        (
          await db().query(
            "select count(*)::int count from human_approvals where context_data->>'quote_id'=$1",
            [legacy.q.id],
          )
        ).rows[0].count,
      ).toBe(1);
      expect(
        (
          await db().query(
            "select count(*)::int count from command_receipts where scope=$1 and actor_id=$2 and idempotency_key=$3",
            [GUIDED_APPROVAL_REQUEST_SCOPE, salesId, legacyReview.reviewId],
          )
        ).rows[0].count,
      ).toBeLessThanOrEqual(1);
    }, 30000);

    it("replays confirmed evidence before lifecycle and reviewer checks while reporting current decision details", async () => {
      const f = await approvalFixture();
      const prepared = reviewOf(await prepareGuidedApprovalReview(salesId, f.q.id));
      const confirmed = reviewOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId));
      const receipt = confirmed.receipt!;
      const decision = await decideGuidedQuote({
        approvalId: receipt.approvalId,
        actor: managerId,
        decision: "approve",
        notes: "Approved <internally> & recorded",
        expectedVersion: 0,
        expectedDigest: f.digest,
      });
      expect(decision.decision).toBe("approved");
      await db().query("update profiles set status='suspended' where id=$1", [managerId]);
      try {
        const replayed = reviewOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId));
        expect(replayed.receipt).toEqual(receipt);
        expect(replayed.current).toEqual({
          quoteStatus: "approved",
          approvalStatus: "approved",
          approvalId: receipt.approvalId,
          decisionReceiptId: decision.receiptId,
          reviewerNotes: "Approved <internally> & recorded",
        });
        const read = await readGuidedApprovalReview(salesId, prepared.reviewId);
        expect(read).toEqual(replayed);
      } finally {
        await db().query("update profiles set status='active' where id=$1", [managerId]);
      }
    }, 30000);

    it("refuses every changed binding and terminal or unavailable state without writes", async () => {
      const changes: Array<{
        name: string;
        reason: string;
        mutate: (f: Awaited<ReturnType<typeof approvalFixture>>) => Promise<void>;
      }> = [
        {
          name: "quote total",
          reason: "quote_changed",
          mutate: async (f) =>
            void (await db().query("update quotes set total_value=total_value+1 where id=$1", [
              f.q.id,
            ])),
        },
        {
          name: "pricing reason",
          reason: "quote_changed",
          mutate: async (f) =>
            void (await db().query(
              "update sales_quote_reviews set pricing=jsonb_set(pricing,'{0,reason}',to_jsonb($2::text)) where quote_id=$1",
              [f.q.id, "Changed <reason>"],
            )),
        },
        {
          name: "brief version",
          reason: "quote_changed",
          mutate: async (f) =>
            void (await db().query("update sales_briefs set version=version+1 where id=$1", [
              f.brief.id,
            ])),
        },
        {
          name: "currency",
          reason: "quote_changed",
          mutate: async (f) =>
            void (await db().query("update quotes set currency='USD' where id=$1", [f.q.id])),
        },
        {
          name: "validity",
          reason: "quote_changed",
          mutate: async (f) =>
            void (await db().query("update quotes set valid_until='2099-11-01'::date where id=$1", [
              f.q.id,
            ])),
        },
        {
          name: "owner",
          reason: "quote_changed",
          mutate: async (f) =>
            void (await db().query("update quotes set created_by=$2 where id=$1", [
              f.q.id,
              otherId,
            ])),
        },
      ];
      for (const change of changes) {
        const f = await approvalFixture();
        const prepared = reviewOf(await prepareGuidedApprovalReview(salesId, f.q.id));
        await change.mutate(f);
        const blocked = blockedOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId));
        expect(blocked.reason, change.name).toBe(change.reason);
        expect(blocked).not.toHaveProperty("review");
        expect(JSON.stringify(blocked), change.name).not.toContain("Atlas & <Studio>");
        expect(await approvalEvidence(f.q.id, prepared.reviewId), change.name).toMatchObject({
          approvals: 0,
          receipts: 0,
        });
        expect((await pendingReviewRow(prepared.reviewId)).state).toBe("pending");
      }

      const reviewer = await approvalFixture();
      const reviewerPrepared = reviewOf(await prepareGuidedApprovalReview(salesId, reviewer.q.id));
      await db().query(
        "update sales_quote_reviewer_assignments set revoked_at=now() where quote_id=$1",
        [reviewer.q.id],
      );
      try {
        expect(await readGuidedApprovalReview(salesId, reviewerPrepared.reviewId)).toBeNull();
        expect(await getGuidedApprovalReviewForQuote(db(), salesId, reviewer.q.id)).toBeNull();
        const blocked = blockedOf(
          await confirmGuidedApprovalReview(salesId, reviewerPrepared.reviewId),
        );
        expect(blocked.reason).toBe("reviewer_unavailable");
        expect(await approvalEvidence(reviewer.q.id, reviewerPrepared.reviewId)).toMatchObject({
          approvals: 0,
          receipts: 0,
        });
        expect((await pendingReviewRow(reviewerPrepared.reviewId)).state).toBe("pending");
      } finally {
        await db().query(
          "update sales_quote_reviewer_assignments set revoked_at=null where quote_id=$1",
          [reviewer.q.id],
        );
      }
      vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", otherId);
      try {
        expect(await readGuidedApprovalReview(salesId, reviewerPrepared.reviewId)).toBeNull();
        expect(
          blockedOf(await confirmGuidedApprovalReview(salesId, reviewerPrepared.reviewId)).reason,
        ).toBe("reviewer_unavailable");
      } finally {
        vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", managerId);
      }
      expect(
        reviewOf(await confirmGuidedApprovalReview(salesId, reviewerPrepared.reviewId)).state,
      ).toBe("confirmed");

      const existing = await approvalFixture();
      const existingReview = reviewOf(await prepareGuidedApprovalReview(salesId, existing.q.id));
      const legacy = await requestQuoteApprovalCommand(sales, {
        id: existing.q.id,
        assignedTo: managerId,
        expectedDigest: existing.digest,
      });
      const existingBlocked = blockedOf(
        await confirmGuidedApprovalReview(salesId, existingReview.reviewId),
      );
      expect(existingBlocked).toMatchObject({
        reason: "existing_approval",
        approvalId: legacy.id,
      });
      expect(await approvalEvidence(existing.q.id, existingReview.reviewId)).toMatchObject({
        approvals: 1,
        receipts: 0,
      });
      expect((await pendingReviewRow(existingReview.reviewId)).state).toBe("pending");

      for (const decision of ["approve", "reject"] as const) {
        const terminal = await approvalFixture();
        const approval = await requestQuoteApprovalCommand(sales, {
          id: terminal.q.id,
          assignedTo: managerId,
          expectedDigest: terminal.digest,
        });
        await decideGuidedQuote({
          approvalId: approval.id,
          actor: managerId,
          decision,
          notes: decision === "reject" ? "Changes <requested>" : "Approved <internally>",
          expectedVersion: approval.row_version,
          expectedDigest: terminal.digest,
        });
        const terminalBlocked = blockedOf(
          await prepareGuidedApprovalReview(salesId, terminal.q.id),
        );
        expect(terminalBlocked.reason).toBe("existing_approval");
        expect(
          (
            await db().query(
              "select count(*)::int count from guided_quote_approval_reviews where quote_id=$1",
              [terminal.q.id],
            )
          ).rows[0].count,
        ).toBe(0);
      }

      const ordinary = await approvalFixture({ pilotAssignment: false });
      expect(blockedOf(await prepareGuidedApprovalReview(salesId, ordinary.q.id)).reason).toBe(
        "no_reviewer",
      );
      expect(
        (
          await db().query(
            "select count(*)::int count from guided_quote_approval_reviews where quote_id=$1",
            [ordinary.q.id],
          )
        ).rows[0].count,
      ).toBe(0);

      vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", otherId);
      try {
        const configured = await approvalFixture();
        expect(blockedOf(await prepareGuidedApprovalReview(salesId, configured.q.id)).reason).toBe(
          "no_reviewer",
        );
      } finally {
        vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", managerId);
      }

      const conflictingManager = "approval-pilot-" + randomUUID();
      await db().query(
        "insert into profiles(id,email,name,role,status) values($1,$2,$1,'manager','active')",
        [conflictingManager, conflictingManager + "@example.invalid"],
      );
      const reviewerMismatch = await approvalFixture({ pilotAssignment: false });
      await db().query(
        "insert into sales_quote_reviewer_assignments(quote_id,owner_id,reviewer_id,reason) values($1,$2,$3,'Conflicting pilot reviewer UAT test')",
        [reviewerMismatch.q.id, salesId, conflictingManager],
      );
      vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", conflictingManager);
      try {
        expect(
          blockedOf(await prepareGuidedApprovalReview(salesId, reviewerMismatch.q.id)).reason,
        ).toBe("no_reviewer");
        expect(
          (
            await db().query(
              "select count(*)::int count from guided_quote_approval_reviews where quote_id=$1",
              [reviewerMismatch.q.id],
            )
          ).rows[0].count,
        ).toBe(0);
      } finally {
        vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", managerId);
      }

      const plain = await db().query(
        `insert into quotes(lead_id,status,currency,valid_until,line_items,created_by)
         values($1,'draft','HKD','2099-10-01','[]'::jsonb,$2) returning id`,
        [ordinary.leadId, salesId],
      );
      expect(blockedOf(await prepareGuidedApprovalReview(salesId, plain.rows[0].id)).reason).toBe(
        "not_guided",
      );
    }, 30000);

    it("requires current owner access, lead consent, permissions, and renewal ownership", async () => {
      const f = await approvalFixture();
      const prepared = reviewOf(await prepareGuidedApprovalReview(salesId, f.q.id));
      expect(await readGuidedApprovalReview(otherId, prepared.reviewId)).toBeNull();
      const crossOwner = blockedOf(await confirmGuidedApprovalReview(otherId, prepared.reviewId));
      expect(crossOwner.reason).toBe("review_unavailable");
      expect(JSON.stringify(crossOwner)).not.toContain("Atlas & <Studio>");
      vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", otherId);
      const wrongConfig = blockedOf(await prepareGuidedApprovalReview(otherId, f.q.id));
      expect(wrongConfig.reason).toBe("review_unavailable");
      expect(JSON.stringify(wrongConfig)).not.toContain("Internal <reason>");
      vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", salesId);
      expect((await pendingReviewRow(prepared.reviewId)).state).toBe("pending");

      consent.mockResolvedValue("");
      try {
        expect(await readGuidedApprovalReview(salesId, prepared.reviewId)).toBeNull();
        const noConsent = blockedOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId));
        expect(noConsent.reason).toBe("review_unavailable");
        expect((await pendingReviewRow(prepared.reviewId)).state).toBe("pending");
      } finally {
        consent.mockResolvedValue("a".repeat(64));
      }

      const permissionDenied = await approvalFixture();
      const permissionReview = reviewOf(
        await prepareGuidedApprovalReview(salesId, permissionDenied.q.id),
      );
      await db().query(
        `insert into permission_overrides(profile_id,capability,effect,reason,granted_by)
         values($1,'quotes.request_approval','deny','Guided approval test deny',$2)`,
        [salesId, actorId],
      );
      try {
        expect(
          blockedOf(await prepareGuidedApprovalReview(salesId, permissionDenied.q.id)).reason,
        ).toBe("review_unavailable");
        expect(
          blockedOf(await confirmGuidedApprovalReview(salesId, permissionReview.reviewId)).reason,
        ).toBe("review_unavailable");
        expect(
          await approvalEvidence(permissionDenied.q.id, permissionReview.reviewId),
        ).toMatchObject({ approvals: 0, receipts: 0 });
        expect((await pendingReviewRow(permissionReview.reviewId)).state).toBe("pending");
        expect(
          await getGuidedApprovalReviewForQuote(db(), salesId, permissionDenied.q.id),
        ).toBeNull();
      } finally {
        await db().query(
          "delete from permission_overrides where profile_id=$1 and reason='Guided approval test deny'",
          [salesId],
        );
      }
      await db().query(
        `insert into permission_overrides(profile_id,capability,effect,reason,granted_by)
         values($1,'quotes.view','deny','Guided approval test deny',$2)`,
        [salesId, actorId],
      );
      try {
        expect(await readGuidedApprovalReview(salesId, permissionReview.reviewId)).toBeNull();
        const hidden = blockedOf(
          await confirmGuidedApprovalReview(salesId, permissionReview.reviewId),
        );
        expect(JSON.stringify(hidden)).not.toContain("Atlas & <Studio>");
      } finally {
        await db().query(
          "delete from permission_overrides where profile_id=$1 and reason='Guided approval test deny'",
          [salesId],
        );
      }

      const renewal = await renewalApprovalFixture();
      const renewalReview = reviewOf(await prepareGuidedApprovalReview(salesId, renewal.q.id));
      await db().query("update engagements set owner=$2 where id=$1", [
        renewal.engagementId,
        otherId,
      ]);
      try {
        expect(
          blockedOf(await confirmGuidedApprovalReview(salesId, renewalReview.reviewId)).reason,
        ).toBe("quote_changed");
        expect((await pendingReviewRow(renewalReview.reviewId)).state).toBe("pending");
      } finally {
        await db().query("update engagements set owner=$2 where id=$1", [
          renewal.engagementId,
          salesId,
        ]);
      }
      await db().query("update accounts set account_owner=$2 where id=$1", [
        renewal.accountId,
        otherId,
      ]);
      try {
        expect(await readGuidedApprovalReview(salesId, renewalReview.reviewId)).toBeNull();
        expect(
          blockedOf(await confirmGuidedApprovalReview(salesId, renewalReview.reviewId)).reason,
        ).toBe("quote_changed");
      } finally {
        await db().query("update accounts set account_owner=$2 where id=$1", [
          renewal.accountId,
          salesId,
        ]);
      }
      const confirmedRenewal = reviewOf(
        await confirmGuidedApprovalReview(salesId, renewalReview.reviewId),
      );
      expect(confirmedRenewal.state).toBe("confirmed");
      expect(await approvalEvidence(renewal.q.id, renewalReview.reviewId)).toMatchObject({
        approvals: 1,
        receipts: 1,
      });
    }, 30000);

    it("keeps confirmed history readable with the flag off and supports lock-free read-only helpers", async () => {
      const pending = await approvalFixture();
      const pendingReview = reviewOf(await prepareGuidedApprovalReview(salesId, pending.q.id));
      const confirmedFixture = await approvalFixture();
      const confirmedReview = reviewOf(
        await prepareGuidedApprovalReview(salesId, confirmedFixture.q.id),
      );
      const confirmed = reviewOf(
        await confirmGuidedApprovalReview(salesId, confirmedReview.reviewId),
      );
      const receipt = confirmed.receipt!;

      await transaction(async (readDb) => {
        await readDb.query("set transaction isolation level repeatable read, read only");
        const pendingLookup = await getGuidedApprovalReviewForQuote(readDb, salesId, pending.q.id);
        expect(pendingLookup).toMatchObject({
          reviewId: pendingReview.reviewId,
          state: "pending",
          digest: pendingReview.digest,
          reviewerId: managerId,
        });
        const confirmedLookup = await getGuidedApprovalReviewForQuote(
          readDb,
          salesId,
          confirmedFixture.q.id,
        );
        expect(confirmedLookup?.receipt).toEqual(receipt);
        expect(await getGuidedApprovalReceiptForApproval(readDb, receipt.approvalId)).toEqual(
          receipt,
        );
        expect(
          await getGuidedApprovalReviewForQuote(readDb, otherId, confirmedFixture.q.id),
        ).toBeNull();
        expect(await getGuidedApprovalReceiptForApproval(readDb, randomUUID())).toBeNull();
      });

      vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "false");
      expect(blockedOf(await prepareGuidedApprovalReview(salesId, pending.q.id)).reason).toBe(
        "flag_disabled",
      );
      expect(
        blockedOf(await confirmGuidedApprovalReview(salesId, pendingReview.reviewId)).reason,
      ).toBe("flag_disabled");
      expect(
        blockedOf(await confirmGuidedApprovalReview(salesId, confirmedReview.reviewId)).reason,
      ).toBe("flag_disabled");
      const historical = await readGuidedApprovalReview(salesId, confirmedReview.reviewId);
      expect(historical).toMatchObject({
        reviewId: confirmedReview.reviewId,
        state: "confirmed",
        receipt,
        digest: confirmed.digest,
        reviewerId: managerId,
      });
      const pendingRead = await readGuidedApprovalReview(salesId, pendingReview.reviewId);
      expect(pendingRead?.state).toBe("pending");
      expect((await pendingReviewRow(pendingReview.reviewId)).state).toBe("pending");
      expect((await pendingReviewRow(confirmedReview.reviewId)).state).toBe("confirmed");
    }, 30000);

    it("locks renewal ownership rows and revalidates a racing ownership change", async () => {
      async function assertOwnershipRace(table: "accounts" | "engagements", updateSql: string) {
        const f = await renewalApprovalFixture();
        const prepared = reviewOf(await prepareGuidedApprovalReview(salesId, f.q.id));
        const id = table === "accounts" ? f.accountId : f.engagementId;
        const gate = await db().connect();
        let pendingConfirm: ReturnType<typeof confirmGuidedApprovalReview> | null = null;
        let released = false;
        try {
          await gate.query("begin");
          await gate.query(`select id from ${table} where id=$1 for update`, [id]);
          pendingConfirm = confirmGuidedApprovalReview(salesId, prepared.reviewId);
          let waiting = false;
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            const row = (
              await db().query<{ count: number }>(
                `select count(*)::int count
                   from pg_stat_activity
                  where datname=current_database() and pid<>pg_backend_pid()
                    and wait_event_type='Lock'
                    and query ilike $1 and query ilike '%for share%'`,
                [`%from ${table}%`],
              )
            ).rows[0];
            if (row.count > 0) {
              waiting = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          expect(waiting).toBe(true);
          await gate.query(updateSql, [id, otherId]);
          await gate.query("commit");
          released = true;
          const blocked = blockedOf(await pendingConfirm);
          expect(blocked.reason).toBe("quote_changed");
          expect(await approvalEvidence(f.q.id, prepared.reviewId)).toMatchObject({
            approvals: 0,
            receipts: 0,
          });
          expect((await pendingReviewRow(prepared.reviewId)).state).toBe("pending");
        } finally {
          if (!released) await gate.query("rollback").catch(() => undefined);
          gate.release();
          if (!released && pendingConfirm) await pendingConfirm.catch(() => undefined);
        }
      }

      await assertOwnershipRace("accounts", "update accounts set account_owner=$2 where id=$1");
      await assertOwnershipRace("engagements", "update engagements set owner=$2 where id=$1");
    }, 30000);

    it("preserves confirmed receipt and snapshot terms independently of live edits", async () => {
      const f = await approvalFixture();
      const prepared = reviewOf(await prepareGuidedApprovalReview(salesId, f.q.id));
      const confirmed = reviewOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId));
      const receipt = confirmed.receipt!;
      const summary = confirmed.summary;
      const stored = (
        await db().query("select result from command_receipts where id=$1", [receipt.receiptId])
      ).rows[0].result;
      expect(stored).toMatchObject({ ...receipt, snapshot: summary });

      await transaction(async (mutateDb) => {
        await mutateDb.query("alter table quotes disable trigger quote_commercial_integrity_guard");
        try {
          await mutateDb.query(
            `update quotes
                set total_value=9999.50,currency='USD',valid_until='2100-01-15'::date
              where id=$1`,
            [f.q.id],
          );
          await mutateDb.query(
            "update sales_quote_reviews set pricing=jsonb_set(pricing,'{0,reason}',to_jsonb($2::text)) where quote_id=$1",
            [f.q.id, "Live edited reason after confirmation"],
          );
        } finally {
          await mutateDb.query(
            "alter table quotes enable trigger quote_commercial_integrity_guard",
          );
        }
      });
      expect(
        (await db().query("select total_value,currency from quotes where id=$1", [f.q.id])).rows[0],
      ).toMatchObject({ total_value: 9999.5, currency: "USD" });

      expect(await readGuidedApprovalReview(salesId, prepared.reviewId)).toEqual(confirmed);
      expect(await confirmGuidedApprovalReview(salesId, prepared.reviewId)).toEqual({
        state: "review",
        review: confirmed,
      });
      expect(await getGuidedApprovalReceiptForApproval(db(), receipt.approvalId)).toEqual(receipt);
      expect(await getGuidedApprovalReviewForQuote(db(), salesId, f.q.id)).toEqual(confirmed);
      const actionable = await transaction(async (tx) => {
        await tx.query("set transaction isolation level repeatable read, read only");
        return (await guidedApprovalReviewsForQuotes(tx, salesId, [f.q.id])).get(f.q.id);
      });
      expect(actionable?.receipt).toEqual(receipt);
      expect(actionable?.current.managerUrl).toBeUndefined();
    }, 30000);

    it("hides resolved approval details through a closed review without approval-specific access", async () => {
      const f = await approvalFixture();
      const prepared = reviewOf(await prepareGuidedApprovalReview(salesId, f.q.id));
      const approval = await requestQuoteApprovalCommand(sales, {
        id: f.q.id,
        assignedTo: managerId,
        expectedDigest: f.digest,
      });
      const decision = await decideGuidedQuote({
        approvalId: approval.id,
        actor: managerId,
        decision: "approve",
        notes: "Private <reviewer> note after review",
        expectedVersion: approval.row_version,
        expectedDigest: f.digest,
      });
      await db().query(
        "update guided_quote_approval_reviews set state='superseded' where id=$1 and state='pending'",
        [prepared.reviewId],
      );
      const visible = await readGuidedApprovalReview(salesId, prepared.reviewId);
      expect(visible?.state).toBe("superseded");
      expect(visible?.current).toMatchObject({
        quoteStatus: "approved",
        approvalStatus: "approved",
        approvalId: approval.id,
        decisionReceiptId: decision.receiptId,
        reviewerNotes: "Private <reviewer> note after review",
      });

      await db().query(
        `insert into permission_overrides(
           profile_id,capability,effect,resource_type,resource_id,reason,granted_by
         ) values($1,'approvals.view','deny','human_approval',$2,'Hide approval details UAT test',$3)`,
        [salesId, approval.id, actorId],
      );
      try {
        const hidden = await readGuidedApprovalReview(salesId, prepared.reviewId);
        expect(hidden?.state).toBe("superseded");
        expect(hidden?.current).toEqual({
          quoteStatus: "approved",
          approvalStatus: "none",
        });
        expect(JSON.stringify(hidden)).not.toContain(approval.id);
        expect(JSON.stringify(hidden)).not.toContain(decision.receiptId);
        expect(JSON.stringify(hidden)).not.toContain("Private <reviewer> note after review");
      } finally {
        await db().query(
          "delete from permission_overrides where profile_id=$1 and reason='Hide approval details UAT test'",
          [salesId],
        );
      }
    }, 30000);

    it("rolls back approval, quote transition, receipt and confirmation together, then retries once", async () => {
      const f = await approvalFixture();
      const prepared = reviewOf(await prepareGuidedApprovalReview(salesId, f.q.id));
      const commands = await import("@/server/commands/receipts.server");
      const complete = commands.completeCommandReceipt;
      const failure = vi
        .spyOn(commands, "completeCommandReceipt")
        .mockRejectedValueOnce(new Error("Guided approval receipt failed"));
      try {
        await expect(confirmGuidedApprovalReview(salesId, prepared.reviewId)).rejects.toThrow(
          "Guided approval receipt failed",
        );
      } finally {
        failure.mockRestore();
      }
      expect(
        (
          await db().query("select status,approved_by,issued_version_id from quotes where id=$1", [
            f.q.id,
          ])
        ).rows[0],
      ).toEqual({
        status: "draft",
        approved_by: null,
        issued_version_id: null,
      });
      expect(await approvalEvidence(f.q.id, prepared.reviewId)).toEqual({
        approvals: 0,
        receipts: 0,
        versions: 0,
        pdfs: 0,
        issues: 0,
        sends: 0,
        followups: 0,
        jobs: 0,
      });
      expect(await pendingReviewRow(prepared.reviewId)).toMatchObject({
        state: "pending",
        approval_id: null,
        receipt_id: null,
        confirmed_at: null,
      });

      const retried = reviewOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId));
      expect(retried.state).toBe("confirmed");
      expect(retried.receipt?.reviewId).toBe(prepared.reviewId);
      expect(await approvalEvidence(f.q.id, prepared.reviewId)).toEqual({
        approvals: 1,
        receipts: 1,
        versions: 0,
        pdfs: 0,
        issues: 0,
        sends: 0,
        followups: 0,
        jobs: 0,
      });
      expect(complete).toBe(commands.completeCommandReceipt);
    }, 30000);

    describe("guided approval in Sasha readers", () => {
      const origin = "https://clientops-uat-20260930.vercel.app",
        submissionPath = "/api/guided-quote-submission?id=",
        managerPath = "/api/guided-quote-approval?id=",
        readerClient = createHash("sha256").update("grok-uat").digest("hex"),
        consentDigest = "a".repeat(64);

      beforeEach(() => {
        vi.stubEnv("CLIENTOPS_LEAD_DRAFT_CLIENT", readerClient);
        vi.stubEnv("CLIENTOPS_DEAL_FOLLOW_UP", "true");
        vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVISIONS", "false");
        vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_PDFS", "true");
        vi.stubEnv("CLIENTOPS_OFFICIAL_QUOTATIONS", "true");
        vi.stubEnv("CLIENTOPS_QUOTATION_DRAFTS", "true");
        vi.stubEnv("CLIENTOPS_CAMPAIGN_BRIEFS", "true");
        vi.stubEnv("CLIENTOPS_RENEWAL_PLANNER", "true");
        vi.stubEnv("CLIENTOPS_RENEWAL_DRAFTS", "true");
      });

      function familyOf(f: { q: { id: string; sales_brief_id: string | null } }) {
        return f.q.sales_brief_id ?? f.q.id;
      }

      async function reviewRows(quoteId: string) {
        return (
          await db().query(
            "select id,state from guided_quote_approval_reviews where quote_id=$1 order by created_at,id",
            [quoteId],
          )
        ).rows as Array<{ id: string; state: string }>;
      }

      async function briefingByKey(key: string) {
        return rpc(sales, "get_daily_sales_briefing", {
          view: "deals",
          reference: refFor(salesId, key),
        });
      }

      async function measure<T>(read: () => Promise<T>) {
        holder.consents = 0;
        holder.calls = 0;
        holder.verified = [];
        try {
          const result = await read();
          return {
            result,
            calls: holder.calls,
            consents: holder.consents,
            verified: holder.verified,
          };
        } finally {
          holder.calls = undefined;
        }
      }
      async function listedRenewalFixture(prefix = "Listed Renewal") {
        const f = await renewalApprovalFixture(),
          listingCompany = prefix + " <" + randomUUID().slice(0, 8) + "> & Co",
          draft = (
            await db().query(
              "select id,receipt_id,deal_id,quote_id,review_id from sales_renewal_drafts where quote_id=$1",
              [f.q.id],
            )
          ).rows[0] as {
            id: string;
            receipt_id: string;
            deal_id: string;
            quote_id: string;
            review_id: string;
          },
          proposal = {
            company: listingCompany,
            goal: "renew",
            goal_label: "Renew",
            title: "Renewal approval <title>",
            objective: "Continue the monthly CRM operating rhythm",
            audience: "Retention team",
            kpi: "Monthly review delivered on schedule",
            timeline: "Twelve months",
            exclusions: "Paid media",
            dependencies: "Client assets",
            rights: "Internal client use",
            payment_terms: "Monthly in advance",
            valid_until: "2099-10-01",
            business_unit: "fimmick",
            currency: "HKD",
            lines: [],
            total: 1980,
            planned_budget: 2500,
            source_hash: "b".repeat(64),
          };
        await db().query("update sales_renewal_drafts set proposal=$2::jsonb where id=$1", [
          draft.id,
          JSON.stringify(proposal),
        ]);
        const digest = (
          await db().query(
            "select encode(sha256(convert_to(proposal::text,'UTF8')),'hex') digest from sales_renewal_drafts where id=$1",
            [draft.id],
          )
        ).rows[0].digest as string;
        await db().query(
          "update sales_renewal_reviews set client_digest=$2,consent_digest=$3 where id=$1",
          [draft.review_id, readerClient, consentDigest],
        );
        await db().query(
          `update command_receipts set scope='sales.renewal.draft',idempotency_key=$2,result=$3::jsonb where id=$1`,
          [
            draft.receipt_id,
            draft.review_id,
            JSON.stringify({
              id: draft.id,
              quoteId: draft.quote_id,
              dealId: draft.deal_id,
              digest,
            }),
          ],
        );
        return {
          ...f,
          listingCompany,
          renewalDraftId: draft.id,
          receiptId: draft.receipt_id,
          reviewId: draft.review_id,
          dealId: draft.deal_id,
        };
      }

      it("bounds renewal approval verification for one and five listings", async () => {
        const prefix = "Batch " + randomUUID().slice(0, 8);
        const cases = [];
        for (let i = 0; i < 5; i++) {
          const f = await listedRenewalFixture(prefix);
          const prepared = reviewOf(await prepareGuidedApprovalReview(salesId, f.q.id));
          cases.push({ f, prepared });
        }
        const list = (company: string) =>
          measure(() => rpc(sales, "list_my_renewal_drafts", { company }));
        const one = await list(cases[0].f.listingCompany);
        const five = await list(prefix);
        expect(one.result.items).toHaveLength(1);
        expect(five.result.items).toHaveLength(5);
        for (const { prepared } of cases) {
          const item = five.result.items.find(
            (item: { quotation: { quote_id: string } }) =>
              item.quotation.quote_id === prepared.summary.quoteId,
          );
          expect(item?.progress.approval_review_url).toBe(
            origin + submissionPath + prepared.reviewId,
          );
          expect(item?.progress.approval_request_receipt).toBeUndefined();
        }
        const receipts = [];
        for (const { prepared } of cases) {
          receipts.push(
            reviewOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId)).receipt!,
          );
        }
        const approvalId = receipts[0].approvalId;
        const row = (
          await db().query("select row_version from human_approvals where id=$1", [approvalId])
        ).rows[0];
        const decision = await decideGuidedQuote({
          actor: managerId,
          approvalId,
          decision: "approve",
          expectedVersion: row.row_version,
          expectedDigest: cases[0].prepared.digest,
          notes: "Local renewal test",
        });
        const confirmedOne = await list(cases[0].f.listingCompany);
        const confirmedFive = await list(prefix);
        expect(confirmedOne.result.items[0].progress.decision_receipt).toBe(decision.receiptId);
        expect(confirmedFive.result.items).toHaveLength(5);
        for (const receipt of receipts) {
          const item = confirmedFive.result.items.find(
            (item: { quotation: { quote_id: string } }) =>
              item.quotation.quote_id === receipt.quoteId,
          );
          expect(item?.progress.approval_request_receipt).toBe(receipt.receiptId);
          expect(item?.progress.decision_receipt).toBe(
            receipt.approvalId === approvalId ? decision.receiptId : undefined,
          );
        }
        expect(five.calls).toBeLessThanOrEqual(21);
        expect(confirmedFive.calls).toBeLessThanOrEqual(22);
        expect(five.verified.sort()).toEqual(cases.map(({ f }) => f.q.id).sort());
        expect(confirmedFive.verified.sort()).toEqual(cases.map(({ f }) => f.q.id).sort());
        expect.soft(five.calls).toBeLessThanOrEqual(one.calls);
        expect(confirmedFive.calls).toBeLessThanOrEqual(confirmedOne.calls);

        await db().query(
          `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
           values($1,'approvals.view','deny','human_approval',$2,'Renewal budget visibility test',$3)`,
          [salesId, approvalId, actorId],
        );
        try {
          const restricted = await list(prefix);
          const serialized = JSON.stringify(restricted.result);
          expect(restricted.result.items).toHaveLength(5);
          expect(serialized).not.toContain(receipts[0].receiptId);
          expect(serialized).not.toContain(approvalId);
          expect(serialized).not.toContain(decision.receiptId);
          expect(serialized).toContain(receipts[1].receiptId);
        } finally {
          await db().query(
            "delete from permission_overrides where profile_id=$1 and resource_id=$2 and reason='Renewal budget visibility test'",
            [salesId, approvalId],
          );
        }
      }, 60000);

      // Charge the registered MCP dispatch for every PostgreSQL round trip,
      // including BEGIN/COMMIT and the single query replaced by the consent fixture.
      async function timedRead(
        auth: RequestAuthorization,
        name: string,
        args: Record<string, unknown>,
        deadline: number,
      ) {
        const baseline = await measure(() => rpc(auth, name, args));
        const trips = baseline.calls + 2 + baseline.consents;
        expect(trips * 450).toBeLessThan(deadline);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const timers = vi.spyOn(globalThis, "setTimeout");
        try {
          holder.charge = () => vi.advanceTimersByTime(450);
          const timed = await measure(() => rpc(auth, name, args));
          expect(timers.mock.calls.map(([, ms]) => ms)).toContain(deadline);
          expect(timed.calls).toBe(baseline.calls);
          expect(timed.consents).toBe(baseline.consents);
          return timed.result;
        } finally {
          holder.charge = undefined;
          timers.mockRestore();
          vi.useRealTimers();
        }
      }
      it("withholds revoked submission actions across exact, renewal and briefing reads", async () => {
        const f = await listedRenewalFixture();
        const prepared = reviewOf(await prepareGuidedApprovalReview(salesId, f.q.id));
        const lookup = () =>
          rpc(sales, "get_quotation_approval_status", { quote_number: f.q.number });
        expect((await lookup()).stage).toBe("awaiting_browser");
        await db().query(
          `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
          values($1,'quotes.request_approval','deny','quote',$2,'Temporary reader denial',$3)`,
          [salesId, f.q.id, actorId],
        );
        try {
          const exact = await lookup();
          expect.soft(exact.stage).toBe("unavailable");
          expect.soft(exact.approval_review_url).toBeUndefined();
          const progress = (
            await rpc(sales, "list_my_renewal_drafts", { company: f.listingCompany })
          ).items[0].progress;
          expect.soft(progress.approval_review_url).toBeUndefined();
          expect.soft(progress.next_action).not.toMatch(/prepare|submit|request approval/i);
          const listing = await briefingByKey("quote:" + familyOf(f) + ":routing");
          expect
            .soft(JSON.stringify(listing))
            .not.toMatch(/approval_review_url|prepare the approval|submit for approval/i);
          expect((await pendingReviewRow(prepared.reviewId)).state).toBe("pending");
        } finally {
          await db().query(
            "delete from permission_overrides where profile_id=$1 and resource_id=$2 and reason='Temporary reader denial'",
            [salesId, f.q.id],
          );
        }
        expect((await lookup()).stage).toBe("awaiting_browser");
      }, 60000);

      it("enforces manager readiness for denial, Singapore midnight and withdrawal in all readers", async () => {
        const f = await listedRenewalFixture();
        const prepared = reviewOf(await prepareGuidedApprovalReview(salesId, f.q.id));
        const confirmed = reviewOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId));
        const receipt = confirmed.receipt!;
        async function check(actionable: boolean, stage: string) {
          const exact = await rpc(sales, "get_quotation_approval_status", {
            quote_number: f.q.number,
          });
          const briefing = await briefingByKey("quote:" + familyOf(f) + ":review");
          const renewal = (
            await rpc(sales, "list_my_renewal_drafts", { company: f.listingCompany })
          ).items[0].progress;
          expect(briefing.partial).toBe(false);
          expect.soft(exact.stage).toBe(stage);
          for (const entry of [exact, briefing.items[0], renewal]) {
            expect
              .soft(entry?.manager_url)
              .toBe(actionable ? origin + managerPath + receipt.approvalId : undefined);
          }
          expect.soft(renewal.approval_request_receipt).toBe(receipt.receiptId);
          if (!actionable) expect(renewal.next_action).not.toMatch(/sign in separately/);
          expect(
            (await readGuidedApprovalReview(salesId, prepared.reviewId))?.receipt?.receiptId,
          ).toBe(receipt.receiptId);
        }
        await check(true, "pending_manager");
        await db().query(
          `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
          values($1,'approvals.decide','deny','human_approval',$2,'Scoped manager denial',$3)`,
          [managerId, receipt.approvalId, actorId],
        );
        try {
          await check(false, "unavailable");
        } finally {
          await db().query(
            "delete from permission_overrides where profile_id=$1 and resource_id=$2 and reason='Scoped manager denial'",
            [managerId, receipt.approvalId],
          );
        }
        const midnight = Date.parse(confirmed.summary.validUntil + "T00:00:00+08:00") + 86400000;
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          vi.setSystemTime(midnight - 1);
          await check(true, "pending_manager");
          vi.setSystemTime(midnight);
          await check(false, "expired");
        } finally {
          vi.useRealTimers();
        }
        const other = await listedRenewalFixture();
        const otherReview = reviewOf(await prepareGuidedApprovalReview(salesId, other.q.id));
        const otherReceipt = reviewOf(
          await confirmGuidedApprovalReview(salesId, otherReview.reviewId),
        ).receipt!;
        await db().query(
          "update human_approvals set status='superseded',superseded_by=$2 where id=$1",
          [receipt.approvalId, otherReceipt.approvalId],
        );
        await check(false, "unavailable");
        expect(
          (await rpc(sales, "list_my_renewal_drafts", { company: f.listingCompany })).items[0]
            .progress.stage,
        ).toBe("reconcile");
      }, 90000);

      it.each([false, true])(
        "bounds pending approval verification as the number of quotations grows (all revised %s)",
        async (allRevised) => {
          const owner = "bounded-" + randomUUID(),
            auth = context(owner, "sales");
          await db().query(
            "insert into profiles(id,email,name,role,status,manager_profile_id) values ($1,$2,$1,'sales','active',$3)",
            [owner, owner + "@example.invalid", managerId],
          );
          vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", owner);

          const page = (page = 1) => rpc(auth, "get_daily_sales_briefing", { view: "deals", page });
          async function first(revisions: boolean) {
            vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVISIONS", String(revisions));
            const measured = await measure(() => page());
            expect(measured.result.partial).toBe(false);
            expect(
              measured.verified.filter((id) => id === pending[0].summary.quoteId),
            ).toHaveLength(1);
            return measured;
          }
          const counts = new Map<boolean, number>();
          const pending: ReviewView[] = [];
          for (let i = 0; i < 6; i++) {
            const f = await approvalFixture({ pilotAssignment: !allRevised && i !== 0 }, auth);
            let id = f.q.id;
            if (allRevised || i === 0) {
              const approval = await requestQuoteApprovalCommand(auth, {
                id,
                assignedTo: managerId,
                expectedDigest: f.digest,
              });
              await decideQuoteSendCommand(
                { ...manager, actor: { ...manager.actor, directReportIds: [owner] } },
                {
                  id,
                  decision: "approved",
                  approvalId: approval.id,
                  expectedVersion: approval.row_version,
                  notes: "Local revision source",
                },
              );
              await issueQuoteCommand(issuer, { id });
              await db().query(
                "insert into sales_quote_reviewer_assignments(quote_id,owner_id,reviewer_id,reason) values($1,$2,$3,'Revision pilot')",
                [id, owner, managerId],
              );
              id = (
                await saveSalesQuote(auth, {
                  briefId: f.brief.id,
                  version: 1,
                  templateId: f.templateId,
                  previousId: id,
                  prices: [
                    { rateId: null, unitPrice: 1050, discount: 10, reason: "Revised package" },
                  ],
                  paymentTerms: "30 days",
                  validUntil: "2099-10-01",
                  overBudget: false,
                  receiptId: randomUUID(),
                })
              ).id;
            }
            pending.push(reviewOf(await prepareGuidedApprovalReview(owner, id)));
            if (i === 0) {
              for (const flag of [false, true]) {
                const one = await first(flag);
                expect(one.result.items[0]?.approval_review_url).toBe(
                  origin + submissionPath + pending[0].reviewId,
                );
                counts.set(flag, one.calls);
              }
            }
          }
          for (const flag of [false, true]) {
            const six = await first(flag);
            expect(six.calls).toBeLessThanOrEqual(counts.get(flag)!);
            expect(six.calls).toBeLessThanOrEqual(flag ? 22 : 18);
            expect(six.result.items).toHaveLength(5);
            expect(six.result.next_page).toBe(2);
            const items = [...six.result.items, ...(await page(2)).items];
            expect(items).toHaveLength(6);
            for (const view of pending) {
              const item = items.find(
                (item) => item.approval_review_url === origin + submissionPath + view.reviewId,
              );
              expect(item?.approval_summary?.quoteId).toBe(view.summary.quoteId);
              expect(item).not.toHaveProperty("approval_request_receipt");
            }
          }
          const confirmed = reviewOf(await confirmGuidedApprovalReview(owner, pending[5].reviewId));
          const receipt = confirmed.receipt!;
          const version = (
            await db().query("select row_version from human_approvals where id=$1", [
              receipt.approvalId,
            ])
          ).rows[0].row_version;
          const decision = await decideGuidedQuote({
            actor: managerId,
            approvalId: receipt.approvalId,
            decision: "approve",
            expectedVersion: version,
            expectedDigest: confirmed.digest,
            notes: "Local approval",
          });
          for (const flag of [false, true]) {
            const mixed = await first(flag);
            expect(mixed.calls).toBeLessThanOrEqual(flag ? 65 : 36);
            const items = [...mixed.result.items, ...(await page(2)).items];
            expect(
              items.some(
                (item) =>
                  item.approval_request_receipt === receipt.receiptId &&
                  item.decision_receipt === decision.receiptId,
              ),
            ).toBe(true);
            for (const view of pending.slice(0, 5))
              expect(
                items.some(
                  (item) => item.approval_review_url === origin + submissionPath + view.reviewId,
                ),
              ).toBe(true);
          }
          const ids = pending.map((view) => view.summary.quoteId);
          await db().query("update quotes set payment_terms='Stale' where id=any($1::uuid[])", [
            ids.slice(0, 5),
          ]);
          vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", salesId);
          const foreign = await approvalFixture();
          reviewOf(await prepareGuidedApprovalReview(salesId, foreign.q.id));
          vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", owner);
          const lookup = (quoteIds: string[]) =>
            measure(() =>
              transaction(async (db) => {
                await db.query("set transaction isolation level repeatable read, read only");
                return guidedApprovalReviewsForQuotes(db, owner, quoteIds);
              }),
            );
          const single = await lookup([ids[5]]);
          const seven = await lookup([...ids, foreign.q.id]);
          expect([...seven.result.keys()]).toEqual([ids[5]]);
          expect(seven.result.get(ids[5])?.receipt).toEqual(receipt);
          expect(seven.calls).toBeLessThanOrEqual(single.calls);
          expect(seven.calls).toBeLessThanOrEqual(13);

          // Keep the revision and decision in the same briefing while several
          // other requests move from prepared to awaiting manager review.
          await db().query("update quotes set payment_terms='30 days' where id=any($1::uuid[])", [
            ids.slice(0, 5),
          ]);
          const waiting: NonNullable<ReviewView["receipt"]>[] = [];
          let firstManager = 0;
          for (const review of pending.slice(1, 5)) {
            waiting.push(
              reviewOf(await confirmGuidedApprovalReview(owner, review.reviewId)).receipt!,
            );
            if (waiting.length === 1) firstManager = (await first(true)).calls;
          }
          const multiple = await first(true);
          const managerItems = [...multiple.result.items, ...(await page(2)).items];
          for (const request of waiting) {
            expect(
              managerItems.some(
                (item) =>
                  item.manager_url === origin + managerPath + request.approvalId &&
                  item.approval_request_receipt === request.receiptId,
              ),
            ).toBe(true);
          }
          expect(multiple.calls).toBeLessThanOrEqual(firstManager);
          expect(multiple.calls).toBeLessThanOrEqual(76);

          // Include a genuine legacy request so both pages stay populated
          // after filtering. It has no guided submission receipt.
          const legacy = await approvalFixture({}, auth);
          const legacyApproval = await requestQuoteApprovalCommand(auth, {
            id: legacy.q.id,
            assignedTo: managerId,
            expectedDigest: legacy.digest,
          });
          expect(await reviewRows(legacy.q.id)).toEqual([]);

          // An approval-specific denial must not hide a peer with the same
          // manager, or reuse a result from the previous authorized request.
          await db().query(
            `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
           values($1,'approvals.view','deny','human_approval',$2,'Bounded reader visibility test',$3)`,
            [owner, waiting[0].approvalId, actorId],
          );
          const restricted = await lookup(ids);
          expect(restricted.result.has(ids[1])).toBe(false);
          expect(restricted.result.get(ids[2])?.receipt).toEqual(waiting[1]);
          expect(restricted.result.get(ids[5])?.receipt).toEqual(receipt);

          // Reuse the pre-denial OAuth context. Check the public response on
          // both pages, including the per-quotation reviewer action text.
          const hidden = waiting[0];
          const hiddenReference = managerItems.find(
            (item) => item.approval_id === hidden.approvalId,
          )?.reference;
          expect(hiddenReference).toBeTruthy();
          const checkPages = async (firstPage: Awaited<ReturnType<typeof page>>) => {
            expect(firstPage.next_page).toBe(2);
            const secondPage = await page(2);
            expect(secondPage.next_page).toBeNull();
            for (const response of [firstPage, secondPage]) {
              expect(response.partial).toBe(false);
              const body = JSON.stringify(response);
              for (const value of [
                origin + managerPath + hidden.approvalId,
                hidden.approvalId,
                hidden.receiptId,
                hidden.reviewId,
              ]) {
                expect.soft(body.includes(value)).toBe(false);
              }
              expect
                .soft(
                  response.items.some(
                    (item: { label: string; action_url?: string; reference: string }) =>
                      item.reference === hiddenReference ||
                      item.label === hidden.quoteNumber ||
                      item.action_url === origin + "/quotes/" + hidden.quoteId,
                  ),
                )
                .toBe(false);
            }
            const items = [...firstPage.items, ...secondPage.items];
            expect(
              items.some(
                (item) =>
                  item.manager_url === origin + managerPath + waiting[2].approvalId &&
                  item.approval_request_receipt === waiting[2].receiptId,
              ),
            ).toBe(true);
            const fallback = items.find(
              (item) => item.manager_url === origin + managerPath + legacyApproval.id,
            );
            expect(fallback?.reason).toBe("Pending review");
            expect(fallback).not.toHaveProperty("approval_request_receipt");
            return items;
          };
          const exact = await rpc(auth, "get_quotation_approval_status", {
            quote_number: hidden.quoteNumber,
          });
          expect(exact.stage).toBe("unavailable");
          expect(exact).not.toHaveProperty("manager_url");
          expect(exact).not.toHaveProperty("approval_id");
          expect(exact).not.toHaveProperty("approval_request_receipt");
          await checkPages(await page());
          // A rollback still offers authorized legacy history, but cannot
          // revive an explicitly denied manager action.
          vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "false");
          try {
            await checkPages(await page());
          } finally {
            vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "true");
          }

          if (allRevised) {
            const request = waiting[1];
            const version = (
              await db().query("select row_version from human_approvals where id=$1", [
                request.approvalId,
              ])
            ).rows[0].row_version;
            const rejected = await decideGuidedQuote({
              actor: managerId,
              approvalId: request.approvalId,
              decision: "reject",
              expectedDigest: request.digest,
              expectedVersion: version,
              notes: "Revise scope",
            });
            const mixed = await timedRead(
              auth,
              "get_daily_sales_briefing",
              { view: "deals" },
              20000,
            );
            expect(mixed.partial).toBe(false);
            const items = await checkPages(mixed);
            expect(
              items.some(
                (item) =>
                  item.decision_receipt === rejected.receiptId &&
                  item.reviewer_notes === "Revise scope",
              ),
            ).toBe(true);
            expect(items.some((item) => item.decision_receipt === decision.receiptId)).toBe(true);
            expect(
              items.some(
                (item) => item.manager_url === origin + managerPath + waiting[2].approvalId,
              ),
            ).toBe(true);
            expect(
              items.some(
                (item) =>
                  item.approval_review_url === origin + submissionPath + pending[0].reviewId,
              ),
            ).toBe(true);
          }
          // A later lifecycle status alone is not proof of a recorded issue.
          vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_ISSUANCE", "true");
          await db().query("update quotes set status='sent' where id=$1", [ids[5]]);
          const later = await lookup(ids);
          expect(later.result.get(ids[5])?.receipt).toEqual(receipt);
          expect(later.result.get(ids[5])?.current).toMatchObject({
            quoteStatus: "sent",
            decisionReceiptId: decision.receiptId,
          });
          expect(later.result.get(ids[5])?.current.issued).toBeUndefined();
          expect(later.calls).toBeLessThanOrEqual(single.calls + 1);
        },
        60000,
      );

      it("preserves the verified approval receipt as an issued quotation progresses", async () => {
        vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_ISSUANCE", "true");
        vi.stubEnv("CLIENTOPS_QUOTE_FOLLOWTHROUGH", "true");
        const f = await approvalFixture(),
          id = f.q.id;
        const pending = reviewOf(await prepareGuidedApprovalReview(salesId, id));
        const confirmed = reviewOf(await confirmGuidedApprovalReview(salesId, pending.reviewId));
        const receipt = confirmed.receipt!;
        const exact = () =>
          timedRead(sales, "get_quotation_approval_status", { quote_number: f.q.number }, 5000);
        expect(await exact()).toMatchObject({
          stage: "pending_manager",
          approval_request_receipt: receipt.receiptId,
          manager_url: origin + managerPath + receipt.approvalId,
        });
        const row = (
          await db().query("select row_version from human_approvals where id=$1", [
            receipt.approvalId,
          ])
        ).rows[0];
        const decision = await decideGuidedQuote({
          actor: managerId,
          approvalId: receipt.approvalId,
          decision: "approve",
          expectedVersion: row.row_version,
          expectedDigest: f.digest,
          notes: "Local issue test",
        });
        const expires = Date.now() + 3600000;
        const pdf = await guidedQuotationPdf(salesId, id, { digest: f.digest, expires });
        await db().query(
          `insert into guided_quotation_issue_grants(owner_id,quote_id,decision_receipt,pdf_receipt,granted_by,reason)
           values($1,$2,$3,$4,$5,'Disposable reader test')`,
          [salesId, id, decision.receiptId, pdf.receipt, actorId],
        );
        const { guidedQuotationIssue } =
          await import("@/server/commands/guided-quotation-issue.server");
        const ready = await guidedQuotationIssue(salesId, id);
        if (ready.status !== "ready") throw Error("Expected ready issue");
        const issued = await guidedQuotationIssue(salesId, id, { digest: ready.digest, expires });
        if (issued.status !== "issued") throw Error("Expected recorded issue");
        expect(await exact()).toMatchObject({
          stage: "issued",
          issued_version: issued.version,
          approval_request_receipt: receipt.receiptId,
          decision_receipt: decision.receiptId,
        });
        async function check(sendRecorded: boolean) {
          const views = await transaction(async (tx) => {
            await tx.query("set transaction isolation level repeatable read, read only");
            return guidedApprovalReviewsForQuotes(tx, salesId, [id]);
          });
          expect(views.get(id)?.receipt).toEqual(receipt);
          expect(views.get(id)?.current).toMatchObject({
            issued: true,
            currentIssued: true,
            sendRecorded,
            decisionReceiptId: decision.receiptId,
          });
        }
        await check(false);
        const { recordManualSend } =
          await import("@/server/commands/guided-quotation-followthrough.server");
        await recordManualSend(salesId, id, {
          channel: "email",
          reportedSentAt: new Date().toISOString(),
          followUpDate: issued.validUntil,
          expectedSendId: "none",
          review: { digest: issued.reviewDigest, expires },
          idempotencyKey: randomUUID(),
        });
        await check(true);
      }, 60000);

      it.each([
        "disabled renewal",
        "nonpilot owner",
        "ambiguous approvals",
        "invalid document",
      ] as const)(
        "matches browser PDF eligibility for %s",
        async (variant) => {
          const f = await listedRenewalFixture("PDF eligibility");
          const id = f.q.id;
          if (variant === "invalid document") {
            // Keep the approved digest consistent while the line extension
            // no longer adds up to the stored document total.
            await db().query(
              "update quotes set line_items=jsonb_set(line_items,'{0,unit_price}','1'::jsonb) where id=$1",
              [id],
            );
            const digest = await salesDigest(db(), id);
            await db().query("update sales_quote_reviews set digest=$2 where quote_id=$1", [
              id,
              digest,
            ]);
          }
          const digest = await salesDigest(db(), id);
          const approval = await requestQuoteApprovalCommand(sales, {
            id,
            assignedTo: managerId,
            expectedDigest: digest,
          });
          const decision = await decideGuidedQuote({
            actor: managerId,
            approvalId: approval.id,
            decision: "approve",
            expectedVersion: approval.row_version,
            expectedDigest: digest,
            notes: "Local PDF eligibility",
          });
          if (variant === "disabled renewal")
            vi.stubEnv("CLIENTOPS_RENEWAL_FOLLOWTHROUGH", "false");
          if (variant === "nonpilot owner") vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", otherId);
          if (variant === "ambiguous approvals") {
            const duplicate = randomUUID();
            await db().query(
              `insert into human_approvals(id,approval_type,requested_by,assigned_to,status,context_data,decided_at)
            select $2,approval_type,requested_by,assigned_to,status,context_data,now() from human_approvals where id=$1`,
              [approval.id, duplicate],
            );
            await db().query(
              `insert into command_receipts(scope,actor_id,idempotency_key,request_hash,result)
            select scope,actor_id,$2,request_hash,jsonb_set(result,'{approvalId}',to_jsonb($2::text)) from command_receipts where id=$1`,
              [decision.receiptId, duplicate],
            );
          }
          const { guidedDecisions } = await import("@/server/native-ops/briefing-deals.server");
          const { briefingDay } = await import("@/lib/sales-briefing");
          const { catalogActionCandidates } =
            await import("@/server/native-ops/sales-action-catalog.server");
          const now = new Date().toISOString(),
            day = { now, ...briefingDay(now, "Asia/Singapore") };
          const rows = await transaction(async (tx) => {
            await tx.query("set transaction isolation level repeatable read, read only");
            return guidedDecisions(sales, day, tx);
          });
          const signal = rows.find((row) => row.key === "quote:" + familyOf(f) + ":decision")!;
          expect(signal.conversion_url).toBe(origin + "/api/guided-quotation-conversion?id=" + id);
          const { guidedQuotationPdfRequest } =
            await import("../guided-quotation-pdf-request.server");
          const session = vi
            .spyOn(await import("@/lib/auth/neon-auth.server"), "getNeonAuthSession")
            .mockResolvedValue(sales.session);
          try {
            const browser = guidedQuotationPdfRequest(
              new Request(signal.conversion_url!),
              "conversion",
            );
            if (variant === "nonpilot owner") await expect(browser).rejects.toThrow();
            else {
              await expect(browser).resolves.toMatchObject({ owner: salesId });
              await expect(guidedQuotationPdf(salesId, id)).rejects.toThrow();
            }
          } finally {
            session.mockRestore();
          }
          expect(catalogActionCandidates(sales, day, [signal], refFor)[0]?.link).toBeUndefined();
        },
        30000,
      );

      it("attaches sales action evidence inside the briefing snapshot only", async () => {
        const { commercialWithGuidedApproval } =
          await import("@/server/native-ops/briefing-sales.server");
        const { guidedDecisions } = await import("@/server/native-ops/briefing-deals.server");
        const { briefingApprovalLoader } =
          await import("@/server/native-ops/guided-approval-signals.server");
        const { catalogActionCandidates } =
          await import("@/server/native-ops/sales-action-catalog.server");
        vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_ISSUANCE", "true");
        vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
        vi.stubEnv("CLIENTOPS_QUOTE_FOLLOWTHROUGH", "true");
        const ownerId = salesId,
          owner = sales;
        const f = await listedRenewalFixture("Disposable action catalogue"),
          family = familyOf(f);
        const reference = refFor(ownerId, "quote:" + family + ":routing");
        const actionPage = () => getSalesActionCentre(owner, { view: "actions", reference });
        const check = async (label?: string, route?: string) => {
          const commercial = commercialWithGuidedApproval(briefingApprovalLoader());
          const matches: import("@/lib/sales-actions").ActionCandidate[] = [];
          const observe =
            (read: typeof commercial): typeof commercial =>
            async (ctx, day, tx, snapshot) => {
              const rows = await read(ctx, day, tx, snapshot);
              matches.push(
                ...catalogActionCandidates(ctx, day, rows, refFor).filter(
                  (item) => item.family === family,
                ),
              );
              return rows;
            };
          const output = await getBriefing(
            owner,
            { view: "deals", reference: refFor(ownerId, "quote:" + family + ":routing") },
            {
              commercial: observe(commercial),
              guidedDecisions: observe(guidedDecisions),
            },
          );
          expect(output.partial).toBe(false);
          expect(output.items).toHaveLength(1);
          expect(output.items[0]).not.toHaveProperty("sales_action");
          expect(output.items[0]).not.toHaveProperty("action_evidence_at");
          expect(output.items[0]).not.toHaveProperty("amount");
          expect(matches).toHaveLength(1);
          expect(matches[0].amount).toEqual({
            value: Number(f.q.total_value),
            currency: f.q.currency,
          });
          expect(matches[0].link?.label).toBe(label);
          expect(matches[0].link?.url).toBe(route);
          const centre = await actionPage();
          expect(centre).toMatchObject({ partial: false, total: 1 });
          expect(centre.items).toHaveLength(1);
          expect(centre.items[0].link).toEqual(matches[0].link);
          expect(centre.items[0].amount).toEqual(matches[0].amount);
          return centre.items[0];
        };
        const prepared = reviewOf(await prepareGuidedApprovalReview(ownerId, f.q.id));
        await check("Review and submit for approval", origin + submissionPath + prepared.reviewId);
        const confirmed = reviewOf(await confirmGuidedApprovalReview(ownerId, prepared.reviewId));
        const receipt = confirmed.receipt!;
        await check("Manager review", origin + managerPath + receipt.approvalId);
        const version = (
          await db().query("select row_version from human_approvals where id=$1", [
            receipt.approvalId,
          ])
        ).rows[0].row_version;
        const decision = await decideGuidedQuote({
          actor: managerId,
          approvalId: receipt.approvalId,
          decision: "approve",
          expectedVersion: version,
          expectedDigest: f.digest,
          notes: "Local action catalogue test",
        });
        await check(
          "Review official quotation",
          origin + "/api/guided-quotation-conversion?id=" + f.q.id,
        );
        await db().query("update sales_quote_reviews set digest=$2 where quote_id=$1", [
          f.q.id,
          "0".repeat(64),
        ]);
        // The detailed reader preserves its original fields, but stale terms
        // must not qualify for an action-centre conversion button.
        const stale = await transaction(async (tx) => {
          await tx.query("set transaction isolation level repeatable read, read only");
          const now = new Date().toISOString();
          const { briefingDay } = await import("@/lib/sales-briefing");
          return guidedDecisions(owner, { now, ...briefingDay(now, "Asia/Singapore") }, tx);
        });
        const staleDecision = stale.find((row) => row.key === "quote:" + family + ":decision")!;
        expect(staleDecision.conversion_url).toBe(
          origin + "/api/guided-quotation-conversion?id=" + f.q.id,
        );
        expect(staleDecision.sales_action?.stage).not.toBe("pdf_review");
        expect((await actionPage()).items[0]?.link).toBeUndefined();
        await db().query("update sales_quote_reviews set digest=$2 where quote_id=$1", [
          f.q.id,
          f.digest,
        ]);
        const expires = Date.now() + 3600000;
        const pdf = await guidedQuotationPdf(ownerId, f.q.id, { digest: f.digest, expires });
        await db().query(
          `insert into guided_quotation_issue_grants(owner_id,quote_id,decision_receipt,pdf_receipt,granted_by,reason)
           values($1,$2,$3,$4,$5,'Disposable action catalogue')`,
          [ownerId, f.q.id, decision.receiptId, pdf.receipt, actorId],
        );
        const { guidedQuotationIssue } =
          await import("@/server/commands/guided-quotation-issue.server");
        const ready = await guidedQuotationIssue(ownerId, f.q.id);
        if (ready.status !== "ready") throw Error("Expected ready issue");
        await check("Review and issue quotation", ready.reviewUrl);
        const issued = await guidedQuotationIssue(ownerId, f.q.id, {
          digest: ready.digest,
          expires,
        });
        if (issued.status !== "issued") throw Error("Expected issued version");
        await check("Record manual send", origin + "/api/guided-quotation-send?id=" + f.q.id);
        const { recordManualSend, recordQuotationOutcome } =
          await import("@/server/commands/guided-quotation-followthrough.server");
        const review = { digest: issued.reviewDigest, expires };
        const send = await recordManualSend(ownerId, f.q.id, {
          review,
          channel: "email",
          reportedSentAt: new Date().toISOString(),
          followUpDate: issued.validUntil,
          expectedSendId: "none",
          idempotencyKey: randomUUID(),
        });
        expect(await check()).toMatchObject({
          owner: "Client",
          due: issued.validUntil,
          urgency: "waiting",
        });
        // Same persisted deadline and instant, different profile calendars.
        const { briefingDay } = await import("@/lib/sales-briefing");
        const due = addLocalDays(localDay(new Date(), "Asia/Singapore"), 1);
        const scheduled = await recordQuotationOutcome(ownerId, f.q.id, {
          review,
          kind: "interested",
          nextFollowUpDate: due,
          expectedSendId: send.sendId,
          expectedOutcomeId: "none",
          idempotencyKey: randomUUID(),
        });
        async function localFollowup(zone: string, instant: string, actor = owner) {
          vi.useFakeTimers({ toFake: ["Date"] });
          try {
            vi.setSystemTime(new Date(instant));
            const day = { now: instant, ...briefingDay(instant, zone) };
            return await transaction(async (tx) => {
              await tx.query("set transaction isolation level repeatable read, read only");
              const signal = (await guidedDecisions(actor, day, tx)).find(
                (row) => row.key === "quote:" + family + ":decision",
              )!;
              const [action] = catalogActionCandidates(actor, day, [signal], refFor);
              return { action, signal };
            });
          } finally {
            vi.useRealTimers();
          }
        }
        const previousDay = localDay(new Date(), "Asia/Singapore");
        const ahead = await localFollowup("Asia/Tokyo", previousDay + "T15:00:00Z");
        expect(ahead.signal.owner).toBe("Client");
        expect.soft(ahead.action).toMatchObject({
          owner: "You",
          urgency: "due_now",
          due,
          link: { label: "Record client outcome", url: ahead.signal.outcome_url },
        });
        const behind = await localFollowup("America/Los_Angeles", previousDay + "T16:00:00Z");
        expect(behind.signal.owner).toBe("You");
        expect(behind.action).toMatchObject({ owner: "Client", urgency: "waiting", due });
        expect(behind.action.link).toBeUndefined();
        const deniedTask: RequestAuthorization = {
          ...owner,
          overrides: [
            {
              profileId: ownerId,
              capability: "tasks.update",
              effect: "deny",
              resourceType: "task",
              resourceId: send.followUpTaskId,
              departmentId: null,
              teamId: null,
              expiresAt: null,
              revokedAt: null,
            },
          ],
        };
        const restricted = await localFollowup(
          "Asia/Tokyo",
          previousDay + "T15:00:00Z",
          deniedTask,
        );
        expect(restricted.action.link).toBeUndefined();
        expect(restricted.action).toMatchObject({ owner: "You", urgency: "due_now", due });
        await db().query("update tasks set assigned_to=$1 where id=$2", [
          otherId,
          send.followUpTaskId,
        ]);
        try {
          const moved = await localFollowup("Asia/Tokyo", previousDay + "T15:00:00Z");
          expect(moved.action.link).toBeUndefined();
        } finally {
          await db().query("update tasks set assigned_to=$1 where id=$2", [
            ownerId,
            send.followUpTaskId,
          ]);
        }
        const outcome = await recordQuotationOutcome(ownerId, f.q.id, {
          review,
          kind: "interested",
          nextFollowUpDate: localDay(new Date(), "Asia/Singapore"),
          expectedSendId: send.sendId,
          expectedOutcomeId: scheduled.outcomeId,
          idempotencyKey: randomUUID(),
        });
        expect(
          await check(
            "Record client outcome",
            origin + "/api/guided-quotation-outcome?id=" + f.q.id,
          ),
        ).toMatchObject({ owner: "You", urgency: "due_now" });
        await db().query("update tasks set assigned_to=$1 where id=$2", [
          otherId,
          send.followUpTaskId,
        ]);
        try {
          await check();
        } finally {
          await db().query("update tasks set assigned_to=$1 where id=$2", [
            ownerId,
            send.followUpTaskId,
          ]);
        }
        const indicated = await recordQuotationOutcome(ownerId, f.q.id, {
          review,
          kind: "client_indicated_acceptance",
          summary: "Disposable client outcome",
          expectedSendId: send.sendId,
          expectedOutcomeId: outcome.outcomeId,
          idempotencyKey: randomUUID(),
        });
        expect(
          await check(
            "Accounting review",
            origin + "/api/renewal-acceptance?id=" + f.q.id + "&version=" + issued.versionId,
          ),
        ).toMatchObject({ owner: "Accounting", link: { audience: "accounting" } });
        vi.stubEnv("CLIENTOPS_RENEWAL_DRAFTS", "false");
        expect(await check()).toMatchObject({ owner: "Accounting", urgency: "waiting" });

        vi.stubEnv("CLIENTOPS_RENEWAL_DRAFTS", "true");
        await recordQuotationOutcome(ownerId, f.q.id, {
          review,
          kind: "declined",
          summary: "Disposable corrected client response",
          correction: true,
          previousOutcomeId: indicated.outcomeId,
          expectedSendId: send.sendId,
          expectedOutcomeId: indicated.outcomeId,
          idempotencyKey: randomUUID(),
        });
        expect(await actionPage()).toMatchObject({
          total: 0,
          items: [],
          notice: "This item is no longer available. Refresh your briefing.",
        });
      }, 60000);

      it("prepares a selected draft explicitly and returns the same review through the read-only briefing", async () => {
        const f = await approvalFixture(),
          family = familyOf(f),
          routeKey = "quote:" + family + ":routing";

        const ordinary = await briefingByKey(routeKey);
        expect(ordinary.items).toHaveLength(1);
        expect(ordinary.items[0]).toMatchObject({
          kind: "quote",
          reason: "Draft ready for manager review",
          group: "my_actions",
          owner: "You",
        });
        expect(ordinary.items[0].approval_review_url).toBeUndefined();
        expect(ordinary.items[0].approval_summary).toBeUndefined();
        expect(ordinary.items[0].next).toMatch(/prepare/i);
        expect(await reviewRows(f.q.id)).toEqual([]);

        expect(
          await rpc(sales, "prepare_quotation_draft", {
            approval_quote_number: f.q.number,
            currency: "HKD",
          }),
        ).toEqual({ error: true });
        expect(
          await rpc(sales, "prepare_quotation_draft", { approval_quote_number: "not-a-quote" }),
        ).toEqual({ error: true });
        expect(await reviewRows(f.q.id)).toEqual([]);

        const prepared = await rpc(sales, "prepare_quotation_draft", {
          approval_quote_number: f.q.number,
        });
        expect(prepared).toMatchObject({
          status: "awaiting_browser",
          saved: false,
          review_state: "pending",
        });
        const reviewId = new URL(prepared.approval_review_url).searchParams.get("id")!;
        expect(prepared.approval_review_url).toBe(origin + submissionPath + reviewId);
        expect(prepared.approval_review_url).not.toContain("/api/guided-quote-approval");
        expect(prepared).not.toHaveProperty("digest");
        expect(prepared).not.toHaveProperty("binding");
        expect(prepared).not.toHaveProperty("reviewerId");
        expect(JSON.stringify(prepared)).not.toContain(f.digest);
        expect(prepared.approval_summary).toEqual({
          quoteId: f.q.id,
          quoteNumber: f.q.number,
          company: "Atlas & <Studio>",
          businessUnit: "fimmick",
          briefTitle: "Launch <Plan>",
          briefVersion: 1,
          currency: "HKD",
          total: 1980,
          validUntil: "2099-10-01",
          reviewer: { id: managerId, name: managerId },
          pricing: [
            {
              service: "Creative",
              description: "Launch video",
              quantity: 2,
              standard: null,
              gross: 1100,
              discount: 10,
              net: 990,
              total: 1980,
              exception: true,
              reason: "Internal <reason> & margin",
            },
          ],
          budget: 2000,
          budgetVariance: 20,
          scope: {
            objective: "Grow <enquiries> & win",
            audience: "Retail teams",
            timeline: "Two weeks",
            kpi: "300 enquiries",
            dependencies: "Client's assets & <links>",
            exclusions: "Paid media",
          },
        });
        expect(JSON.stringify(prepared)).toContain("Atlas & <Studio>");
        expect(JSON.stringify(prepared)).toContain("Internal <reason> & margin");
        expect(JSON.stringify(prepared)).not.toMatch(/&lt;|&gt;|&amp;/);

        const regular = await rpc(sales, "get_daily_sales_briefing", {});
        expect(JSON.stringify(regular)).not.toContain("approval_review_url");
        expect(JSON.stringify(regular)).not.toContain("approval_summary");
        expect(JSON.stringify(regular)).not.toContain("Internal <reason> & margin");
        expect(JSON.stringify(regular)).not.toContain("1980");
        for (const item of regular.items) {
          expect(item.approval_review_url).toBeUndefined();
          expect(item.approval_summary).toBeUndefined();
        }

        for (let attempt = 0; attempt < 2; attempt++) {
          const rechecked = await briefingByKey(routeKey);
          expect(rechecked.items).toHaveLength(1);
          expect(rechecked.items[0]).toMatchObject({
            reason: "Draft ready for manager review",
            approval_review_url: prepared.approval_review_url,
            approval_review_expires_at: prepared.approval_review_expires_at,
            approval_summary: prepared.approval_summary,
          });
          expect(rechecked.items[0].approval_request_receipt).toBeUndefined();
          expect(rechecked.items[0].next).toMatch(/Review and submit for approval/);
        }
        expect(await reviewRows(f.q.id)).toEqual([{ id: reviewId, state: "pending" }]);
        expect(await approvalEvidence(f.q.id, reviewId)).toEqual({
          approvals: 0,
          receipts: 0,
          versions: 0,
          pdfs: 0,
          issues: 0,
          sends: 0,
          followups: 0,
          jobs: 0,
        });

        const replay = await rpc(sales, "prepare_quotation_draft", {
          approval_quote_number: f.q.number,
        });
        expect(replay.approval_review_url).toBe(prepared.approval_review_url);
        expect(await reviewRows(f.q.id)).toEqual([{ id: reviewId, state: "pending" }]);
      }, 60000);

      it("reports the matching receipt while pending, then manager approval or rejection without extra claims", async () => {
        const f = await approvalFixture(),
          family = familyOf(f),
          initialReference = (await briefingByKey("quote:" + family + ":routing")).items[0]
            .reference as string,
          prepared = await rpc(sales, "prepare_quotation_draft", {
            approval_quote_number: f.q.number,
          }),
          reviewId = new URL(prepared.approval_review_url).searchParams.get("id")!,
          confirmed = reviewOf(await confirmGuidedApprovalReview(salesId, reviewId)),
          receipt = confirmed.receipt!;
        expect(confirmed.state).toBe("confirmed");

        const pending = await rpc(sales, "get_daily_sales_briefing", {
          view: "deals",
          reference: initialReference,
        });
        expect(pending.items).toHaveLength(1);
        expect(pending.items[0]).toMatchObject({
          kind: "review",
          reason: "Pending review",
          group: "waiting_on_others",
          approval_id: receipt.approvalId,
          approval_request_receipt: receipt.receiptId,
          reviewer_name: managerId,
          manager_url: origin + managerPath + receipt.approvalId,
        });
        const pendingReference = pending.items[0].reference as string;
        expect(pending.items[0].approval_review_url).toBeUndefined();
        expect(JSON.stringify(pending)).not.toContain(f.digest);
        const pendingReplay = await rpc(sales, "prepare_quotation_draft", {
          approval_quote_number: f.q.number,
        });
        expect(pendingReplay).toMatchObject({
          status: "pending_approval",
          review_state: "confirmed",
          approval_status: "pending",
          approval_id: receipt.approvalId,
          approval_request_receipt: receipt.receiptId,
          reviewer_name: managerId,
          manager_url: origin + managerPath + receipt.approvalId,
        });
        expect(pendingReplay.approval_review_url).toBeUndefined();
        const approvalRow = (
          await db().query("select row_version from human_approvals where id=$1", [
            receipt.approvalId,
          ])
        ).rows[0];
        const decision = await decideGuidedQuote({
          approvalId: receipt.approvalId,
          actor: managerId,
          decision: "approve",
          notes: "Approved <internally> & UAT",
          expectedVersion: approvalRow.row_version,
          expectedDigest: f.digest,
        });
        const approved = await rpc(sales, "get_daily_sales_briefing", {
          view: "deals",
          reference: pendingReference,
        });
        expect(approved.items).toHaveLength(1);
        expect(approved.items[0]).toMatchObject({
          kind: "quote",
          reason: "Approved internally",
          decision: "approved",
          decision_receipt: decision.receiptId,
          approval_id: receipt.approvalId,
          approval_request_receipt: receipt.receiptId,
          reviewer_name: managerId,
          conversion_url: origin + "/api/guided-quotation-conversion?id=" + f.q.id,
        });
        expect(approved.items[0].reason).not.toMatch(/issued|sent/i);
        expect(approved.items[0].issue_url).toBeUndefined();
        expect(approved.items[0].issued_version).toBeUndefined();
        expect(approved.items[0].send_url).toBeUndefined();
        const approvedViaOriginal = await rpc(sales, "get_daily_sales_briefing", {
          view: "deals",
          reference: initialReference,
        });
        expect(approvedViaOriginal.items).toHaveLength(1);
        expect(approvedViaOriginal.items[0]).toMatchObject({
          reason: "Approved internally",
          decision_receipt: decision.receiptId,
        });
        const approvedReplay = await rpc(sales, "prepare_quotation_draft", {
          approval_quote_number: f.q.number,
        });
        expect(approvedReplay).toMatchObject({
          status: "approved",
          review_state: "confirmed",
          approval_status: "approved",
          approval_id: receipt.approvalId,
          approval_request_receipt: receipt.receiptId,
          reviewer_name: managerId,
          decision_receipt: decision.receiptId,
        });
        expect(approvedReplay.approval_review_url).toBeUndefined();
        await db().query("update quotes set status='sent' where id=$1", [f.q.id]);
        const issuedReplay = await rpc(sales, "prepare_quotation_draft", {
          approval_quote_number: f.q.number,
        });
        expect(issuedReplay).toMatchObject({
          status: "issued",
          quote_status: "sent",
          approval_id: receipt.approvalId,
          approval_request_receipt: receipt.receiptId,
        });
        expect(issuedReplay.message).toMatch(/Issued · Sending unconfirmed/);
        expect(issuedReplay.approval_review_url).toBeUndefined();
        await db().query("update quotes set status='expired' where id=$1", [f.q.id]);
        const expiredReplay = await rpc(sales, "prepare_quotation_draft", {
          approval_quote_number: f.q.number,
        });
        expect(expiredReplay).toMatchObject({
          status: "expired",
          quote_status: "expired",
          approval_id: receipt.approvalId,
          approval_request_receipt: receipt.receiptId,
        });
        expect(expiredReplay.message).toMatch(/expired/i);
        await db().query("update quotes set status='accepted' where id=$1", [f.q.id]);
        const decisionReference = approved.items[0].reference as string;
        const handoff = await rpc(sales, "get_daily_sales_briefing", {
          view: "deals",
          reference: decisionReference,
        });
        expect(handoff.partial).toBe(false);
        expect(handoff.items).toHaveLength(1);
        expect(handoff.items[0]).toMatchObject({
          kind: "handoff",
          reason: "Version review needed",
          reference: refFor(salesId, "quote:" + family + ":handoff"),
        });
        expect(
          await transaction((tx) =>
            resolveBriefingSubject(
              sales,
              tx,
              {
                now: new Date().toISOString(),
                date: "2026-12-17",
                zone: "Asia/Singapore",
                since: "2026-12-16",
              },
              decisionReference,
            ),
          ),
        ).toMatchObject({ lead_id: f.leadId });

        const rejectedFixture = await approvalFixture(),
          rejectedFamily = familyOf(rejectedFixture),
          rejectedInitialReference = (await briefingByKey("quote:" + rejectedFamily + ":routing"))
            .items[0].reference as string,
          rejectedPrepared = reviewOf(
            await prepareGuidedApprovalReview(salesId, rejectedFixture.q.id),
          ),
          rejectedConfirmed = reviewOf(
            await confirmGuidedApprovalReview(salesId, rejectedPrepared.reviewId),
          ),
          rejectedApprovalId = rejectedConfirmed.receipt!.approvalId,
          rejectedRow = (
            await db().query("select row_version from human_approvals where id=$1", [
              rejectedApprovalId,
            ])
          ).rows[0],
          notes = "Add the confirmed <registration> link & resend";
        const rejected = await decideGuidedQuote({
          approvalId: rejectedApprovalId,
          actor: managerId,
          decision: "reject",
          notes,
          expectedVersion: rejectedRow.row_version,
          expectedDigest: rejectedFixture.digest,
        });
        expect(
          (
            await db().query("select status,approved_by from quotes where id=$1", [
              rejectedFixture.q.id,
            ])
          ).rows[0],
        ).toEqual({ status: "rejected", approved_by: null });
        const changed = await rpc(sales, "get_daily_sales_briefing", {
          view: "deals",
          reference: rejectedInitialReference,
        });
        expect(changed.items).toHaveLength(1);
        expect(changed.items[0]).toMatchObject({
          reason: "Changes requested",
          decision: "rejected",
          decision_receipt: rejected.receiptId,
          approval_id: rejectedApprovalId,
          approval_request_receipt: rejectedConfirmed.receipt!.receiptId,
          reviewer_name: managerId,
          reviewer_notes: notes,
          action_url: origin + "/leads/" + rejectedFixture.leadId + "?tab=quotes",
        });
        expect(changed.items[0].issue_url).toBeUndefined();
        expect(changed.items[0].send_url).toBeUndefined();
        expect(JSON.stringify(changed)).not.toContain(rejectedFixture.digest);
        const rejectedReplay = await rpc(sales, "prepare_quotation_draft", {
          approval_quote_number: rejectedFixture.q.number,
        });
        expect(rejectedReplay).toMatchObject({
          status: "rejected",
          review_state: "confirmed",
          approval_status: "rejected",
          approval_id: rejectedApprovalId,
          approval_request_receipt: rejectedConfirmed.receipt!.receiptId,
          reviewer_name: managerId,
          decision_receipt: rejected.receiptId,
          reviewer_notes: notes,
        });
        expect(rejectedReplay.approval_review_url).toBeUndefined();
      }, 60000);

      it("withholds submission links from other owners, existing approvals and blocked reviewers", async () => {
        const foreign = await approvalFixture();
        await db().query("update leads set assigned_to=$2 where id=$1", [foreign.leadId, otherId]);
        await db().query("update sales_briefs set created_by=$2 where id=$1", [
          foreign.brief.id,
          otherId,
        ]);
        await db().query("update quotes set created_by=$2 where id=$1", [foreign.q.id, otherId]);
        const foreignAttempt = await rpc(sales, "prepare_quotation_draft", {
          approval_quote_number: foreign.q.number,
        });
        expect(foreignAttempt).toMatchObject({ status: "blocked", saved: false });
        expect(foreignAttempt.approval_review_url).toBeUndefined();
        expect(await reviewRows(foreign.q.id)).toEqual([]);
        const foreignBriefing = await briefingByKey("quote:" + familyOf(foreign) + ":routing");
        expect(foreignBriefing.items).toEqual([]);

        const legacy = await approvalFixture();
        const legacyApproval = await requestQuoteApprovalCommand(sales, {
          id: legacy.q.id,
          assignedTo: managerId,
          expectedDigest: legacy.digest,
        });
        const legacyAttempt = await rpc(sales, "prepare_quotation_draft", {
          approval_quote_number: legacy.q.number,
        });
        expect(legacyAttempt.approval_review_url).toBeUndefined();
        expect(await reviewRows(legacy.q.id)).toEqual([]);
        const legacySignal = await briefingByKey("quote:" + familyOf(legacy) + ":review");
        expect(legacySignal.items).toHaveLength(1);
        expect(legacySignal.items[0]).toMatchObject({
          reason: "Pending review",
          manager_url: origin + managerPath + legacyApproval.id,
        });
        expect(legacySignal.items[0].approval_id).toBeUndefined();
        expect(legacySignal.items[0].approval_request_receipt).toBeUndefined();
        expect(legacySignal.items[0].approval_review_url).toBeUndefined();
        const legacyRow = (
          await db().query("select row_version from human_approvals where id=$1", [
            legacyApproval.id,
          ])
        ).rows[0];
        const legacyDecision = await decideGuidedQuote({
          approvalId: legacyApproval.id,
          actor: managerId,
          decision: "reject",
          notes: "Legacy <rejection> feedback",
          expectedVersion: legacyRow.row_version,
          expectedDigest: legacy.digest,
        });
        const legacyChanged = await briefingByKey("quote:" + familyOf(legacy) + ":decision");
        expect(legacyChanged.items[0]).toMatchObject({
          reason: "Changes requested",
          decision_receipt: legacyDecision.receiptId,
          reviewer_notes: "Legacy <rejection> feedback",
        });
        expect(legacyChanged.items[0].approval_id).toBeUndefined();
        expect(legacyChanged.items[0].approval_request_receipt).toBeUndefined();

        const approvedQuote = await approvalFixture();
        const approvedReview = reviewOf(
          await prepareGuidedApprovalReview(salesId, approvedQuote.q.id),
        );
        const approvedConfirmed = reviewOf(
          await confirmGuidedApprovalReview(salesId, approvedReview.reviewId),
        );
        const approvedApprovalId = approvedConfirmed.receipt!.approvalId;
        const approvedRow = (
          await db().query("select row_version from human_approvals where id=$1", [
            approvedApprovalId,
          ])
        ).rows[0];
        await decideGuidedQuote({
          approvalId: approvedApprovalId,
          actor: managerId,
          decision: "approve",
          notes: "Approved before checking readers.",
          expectedVersion: approvedRow.row_version,
          expectedDigest: approvedQuote.digest,
        });
        const approvedAttempt = await rpc(sales, "prepare_quotation_draft", {
          approval_quote_number: approvedQuote.q.number,
        });
        expect(approvedAttempt).toMatchObject({
          status: "approved",
          review_state: "confirmed",
          approval_id: approvedApprovalId,
          approval_request_receipt: approvedConfirmed.receipt!.receiptId,
          reviewer_name: managerId,
        });
        expect(approvedAttempt.approval_review_url).toBeUndefined();
        expect(await reviewRows(approvedQuote.q.id)).toEqual([
          { id: approvedReview.reviewId, state: "confirmed" },
        ]);

        const blocked = await approvalFixture(),
          blockedReview = reviewOf(await prepareGuidedApprovalReview(salesId, blocked.q.id));
        const offered = await briefingByKey("quote:" + familyOf(blocked) + ":routing");
        expect(offered.items[0].approval_review_url).toBe(
          origin + submissionPath + blockedReview.reviewId,
        );
        await db().query(
          "update sales_quote_reviewer_assignments set revoked_at=now() where quote_id=$1",
          [blocked.q.id],
        );
        const hidden = await briefingByKey("quote:" + familyOf(blocked) + ":routing");
        expect(hidden.items).toHaveLength(1);
        expect(hidden.items[0].approval_review_url).toBeUndefined();
        expect(hidden.items[0].approval_summary).toBeUndefined();
        const blockedAttempt = await rpc(sales, "prepare_quotation_draft", {
          approval_quote_number: blocked.q.number,
        });
        expect(blockedAttempt).toMatchObject({ status: "blocked", saved: false });
        expect(blockedAttempt.approval_review_url).toBeUndefined();
        expect(await reviewRows(blocked.q.id)).toEqual([
          { id: blockedReview.reviewId, state: "pending" },
        ]);
      }, 90000);

      it("lists the same prepared review and verified receipt for a saved renewal draft", async () => {
        const f = await listedRenewalFixture(),
          listed = async () => rpc(sales, "list_my_renewal_drafts", { company: f.listingCompany });
        const initial = await listed();
        expect(initial.items).toHaveLength(1);
        expect(initial.items[0].progress).toMatchObject({
          stage: "draft",
          label: "Draft saved",
          quote_url: origin + "/quotes/" + f.q.id,
        });
        expect(initial.items[0].progress.approval_review_url).toBeUndefined();
        expect(initial.items[0].progress.next_action).toMatch(/prepare/i);
        expect(initial.items[0].progress.next_action).toMatch(/Review and submit for approval/);

        const prepared = await rpc(sales, "prepare_quotation_draft", {
          approval_quote_number: f.q.number,
        });
        const reviewId = new URL(prepared.approval_review_url).searchParams.get("id")!;
        const drafted = await listed();
        expect(drafted.items[0].progress).toMatchObject({
          stage: "draft",
          approval_review_url: prepared.approval_review_url,
          approval_review_expires_at: prepared.approval_review_expires_at,
          approval_summary: prepared.approval_summary,
        });
        expect(drafted.items[0].progress.approval_request_receipt).toBeUndefined();

        const confirmed = reviewOf(await confirmGuidedApprovalReview(salesId, reviewId));
        const receipt = confirmed.receipt!;
        const pending = await listed();
        expect(pending.items[0].progress).toMatchObject({
          stage: "awaiting_manager",
          label: "Awaiting assigned manager",
          approval_id: receipt.approvalId,
          approval_request_receipt: receipt.receiptId,
          reviewer_name: managerId,
          manager_url: origin + managerPath + receipt.approvalId,
        });

        vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "false");
        const archived = await listed();
        expect(archived.items[0].progress).toMatchObject({
          stage: "awaiting_manager",
          approval_id: receipt.approvalId,
          approval_request_receipt: receipt.receiptId,
          reviewer_name: managerId,
          manager_url: origin + managerPath + receipt.approvalId,
        });
        expect(archived.items[0].progress.approval_review_url).toBeUndefined();
        vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "true");

        const refusedFixture = await listedRenewalFixture(),
          refusedPrepared = reviewOf(
            await prepareGuidedApprovalReview(salesId, refusedFixture.q.id),
          ),
          refusedConfirmed = reviewOf(
            await confirmGuidedApprovalReview(salesId, refusedPrepared.reviewId),
          ),
          refusedApprovalId = refusedConfirmed.receipt!.approvalId,
          refusedRow = (
            await db().query("select row_version from human_approvals where id=$1", [
              refusedApprovalId,
            ])
          ).rows[0],
          notes = "Revise the <renewal> scope & rates";
        const rejected = await decideGuidedQuote({
          approvalId: refusedApprovalId,
          actor: managerId,
          decision: "reject",
          notes,
          expectedVersion: refusedRow.row_version,
          expectedDigest: refusedFixture.digest,
        });
        expect(
          (
            await db().query("select status,approved_by from quotes where id=$1", [
              refusedFixture.q.id,
            ])
          ).rows[0],
        ).toEqual({ status: "rejected", approved_by: null });
        const refusedList = await rpc(sales, "list_my_renewal_drafts", {
          company: refusedFixture.listingCompany,
        });
        expect(refusedList.items).toHaveLength(1);
        expect(refusedList.items[0].progress).toMatchObject({
          stage: "changes_requested",
          label: "Changes requested",
          decision_receipt: rejected.receiptId,
          approval_id: refusedApprovalId,
          approval_request_receipt: refusedConfirmed.receipt!.receiptId,
          reviewer_name: managerId,
          reviewer_notes: notes,
          quote_url: origin + "/quotes/" + refusedFixture.q.id,
        });
        expect(refusedList.items[0].progress.next_action).toMatch(/revise/i);
        expect(refusedList.items[0].progress.revision_url).toBe(
          origin + "/clients/" + refusedFixture.clientId + "?tab=quotes",
        );
        expect(JSON.stringify(refusedList)).not.toContain(refusedFixture.digest);
      }, 90000);

      it("stops new reviews and links when the submission flag is off while keeping approval history readable", async () => {
        const confirmedFixture = await approvalFixture(),
          confirmedPrepared = reviewOf(
            await prepareGuidedApprovalReview(salesId, confirmedFixture.q.id),
          ),
          confirmed = reviewOf(
            await confirmGuidedApprovalReview(salesId, confirmedPrepared.reviewId),
          ),
          receipt = confirmed.receipt!,
          preparedOnly = await approvalFixture(),
          preparedReview = reviewOf(await prepareGuidedApprovalReview(salesId, preparedOnly.q.id)),
          untouched = await approvalFixture();
        vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "false");

        const refused = await rpc(sales, "prepare_quotation_draft", {
          approval_quote_number: untouched.q.number,
        });
        expect(refused).toEqual({ error: true });
        expect(await reviewRows(untouched.q.id)).toEqual([]);
        const offTools = (await rpc(sales)) as Array<{
          name: string;
          description: string;
          inputSchema: { properties?: Record<string, unknown>; required?: string[] };
        }>;
        const offPrepare = offTools.find((tool) => tool.name === "prepare_quotation_draft")!;
        expect(offPrepare.inputSchema.properties).not.toHaveProperty("approval_quote_number");
        expect(offPrepare.inputSchema.properties).toHaveProperty("campaign_receipt");
        expect(offPrepare.inputSchema.required).toEqual(
          expect.arrayContaining([
            "campaign_receipt",
            "business_unit",
            "currency",
            "valid_days",
            "payment_terms",
            "rights",
            "exclusions",
            "lines",
          ]),
        );
        expect(offPrepare.description).not.toContain("approval_review_url");
        expect(offPrepare.description).not.toContain("approval_quote_number");
        const offBriefing = offTools.find((tool) => tool.name === "get_daily_sales_briefing")!;
        expect(offBriefing.description).not.toContain("approval_review_url");
        expect(offBriefing.description).not.toContain("approval_request_receipt");
        const offRenewalList = offTools.find((tool) => tool.name === "list_my_renewal_drafts")!;
        expect(offRenewalList.description).not.toContain("approval_review_url");
        expect(offRenewalList.description).not.toContain("approval_request_receipt");

        const draftSignal = await briefingByKey("quote:" + familyOf(preparedOnly) + ":routing");
        expect(draftSignal.items).toHaveLength(1);
        expect(draftSignal.items[0].approval_review_url).toBeUndefined();
        expect(draftSignal.items[0].approval_review_expires_at).toBeUndefined();
        expect(draftSignal.items[0].approval_summary).toBeUndefined();
        expect(await reviewRows(preparedOnly.q.id)).toEqual([
          { id: preparedReview.reviewId, state: "pending" },
        ]);

        const pendingSignal = await briefingByKey(
          "quote:" + familyOf(confirmedFixture) + ":review",
        );
        expect(pendingSignal.items[0]).toMatchObject({
          reason: "Pending review",
          approval_id: receipt.approvalId,
          approval_request_receipt: receipt.receiptId,
          reviewer_name: managerId,
          manager_url: origin + managerPath + receipt.approvalId,
        });
        expect(pendingSignal.items[0].approval_review_url).toBeUndefined();
        const pendingRow = (
          await db().query("select row_version from human_approvals where id=$1", [
            receipt.approvalId,
          ])
        ).rows[0];
        const decided = await decideGuidedQuote({
          approvalId: receipt.approvalId,
          actor: managerId,
          decision: "approve",
          notes: "Approved while the submission flag is off.",
          expectedVersion: pendingRow.row_version,
          expectedDigest: confirmedFixture.digest,
        });
        const decidedSignal = await briefingByKey(
          "quote:" + familyOf(confirmedFixture) + ":decision",
        );
        expect(decidedSignal.items[0]).toMatchObject({
          reason: "Approved internally",
          decision_receipt: decided.receiptId,
          approval_id: receipt.approvalId,
          approval_request_receipt: receipt.receiptId,
          reviewer_name: managerId,
        });
        expect(decidedSignal.items[0].approval_review_url).toBeUndefined();
        vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "true");
        const readable = await briefingByKey("quote:" + familyOf(confirmedFixture) + ":decision");
        expect(readable.items[0]).toMatchObject({
          approval_id: receipt.approvalId,
          approval_request_receipt: receipt.receiptId,
          reviewer_name: managerId,
        });
      }, 90000);

      it("uses the conversion next step for approved renewals and withholds revoked approval details", async () => {
        const approved = await listedRenewalFixture(),
          approvedPrepared = reviewOf(await prepareGuidedApprovalReview(salesId, approved.q.id)),
          approvedConfirmed = reviewOf(
            await confirmGuidedApprovalReview(salesId, approvedPrepared.reviewId),
          ),
          approvedReceipt = approvedConfirmed.receipt!,
          approvedRow = (
            await db().query("select row_version from human_approvals where id=$1", [
              approvedReceipt.approvalId,
            ])
          ).rows[0],
          approvedDecision = await decideGuidedQuote({
            approvalId: approvedReceipt.approvalId,
            actor: managerId,
            decision: "approve",
            notes: "Approved renewal.",
            expectedVersion: approvedRow.row_version,
            expectedDigest: approved.digest,
          });
        const listedApproved = await rpc(sales, "list_my_renewal_drafts", {
          company: approved.listingCompany,
        });
        expect(listedApproved.items[0].progress).toMatchObject({
          stage: "approved_pdf_needed",
          conversion_url: origin + "/api/guided-quotation-conversion?id=" + approved.q.id,
          decision_receipt: approvedDecision.receiptId,
          approval_id: approvedReceipt.approvalId,
          approval_request_receipt: approvedReceipt.receiptId,
          reviewer_name: managerId,
        });
        expect(listedApproved.items[0].progress.pdf_url).toBeUndefined();

        const refused = await listedRenewalFixture(),
          refusedPrepared = reviewOf(await prepareGuidedApprovalReview(salesId, refused.q.id)),
          refusedConfirmed = reviewOf(
            await confirmGuidedApprovalReview(salesId, refusedPrepared.reviewId),
          ),
          refusedReceipt = refusedConfirmed.receipt!,
          hideApproval = async () =>
            db().query(
              `insert into permission_overrides(
                 profile_id,capability,effect,resource_type,resource_id,reason,granted_by
               ) values($1,'approvals.view','deny','human_approval',$2,'Hide renewal approval details',$3)`,
              [salesId, refusedReceipt.approvalId, actorId],
            ),
          restoreApproval = async () =>
            db().query(
              "delete from permission_overrides where profile_id=$1 and reason='Hide renewal approval details'",
              [salesId],
            );
        await hideApproval();
        try {
          const hiddenPending = await rpc(sales, "list_my_renewal_drafts", {
            company: refused.listingCompany,
          });
          expect(hiddenPending.items[0].progress).toMatchObject({ stage: "awaiting_manager" });
          expect(hiddenPending.items[0].progress).not.toHaveProperty("manager_url");
          expect(hiddenPending.items[0].progress.next_action).toBe(
            "Check the approval status and reviewer assignment with an administrator.",
          );
          const hiddenExact = await rpc(sales, "get_quotation_approval_status", {
            quote_number: refused.q.number,
          });
          expect(hiddenExact.stage).toBe("unavailable");
          const hiddenBrief = await briefingByKey("quote:" + familyOf(refused) + ":review");
          expect(hiddenBrief.partial).toBe(false);
          expect.soft(hiddenBrief.items).toHaveLength(0);
          for (const response of [hiddenBrief, hiddenExact]) {
            const body = JSON.stringify(response);
            expect.soft(body.includes(refusedReceipt.approvalId)).toBe(false);
            expect.soft(body.includes(refusedReceipt.receiptId)).toBe(false);
          }
          expect(hiddenPending.items[0].progress).not.toHaveProperty("approval_id");
          expect(hiddenPending.items[0].progress).not.toHaveProperty("approval_request_receipt");
          expect(hiddenPending.items[0].progress).not.toHaveProperty("reviewer_name");
          expect(hiddenPending.items[0].quotation).not.toHaveProperty("approval_id");
          expect(hiddenPending.items[0].quotation.approval_status).toBe("unavailable");
          expect(JSON.stringify(hiddenPending)).not.toContain(refusedReceipt.approvalId);
          expect(JSON.stringify(hiddenPending)).not.toContain(refusedReceipt.receiptId);
        } finally {
          await restoreApproval();
        }
        const restoredBrief = await briefingByKey("quote:" + familyOf(refused) + ":review");
        expect(restoredBrief.items[0]).toMatchObject({
          manager_url: origin + managerPath + refusedReceipt.approvalId,
          approval_request_receipt: refusedReceipt.receiptId,
        });
        const refusedRow = (
            await db().query("select row_version from human_approvals where id=$1", [
              refusedReceipt.approvalId,
            ])
          ).rows[0],
          refusedDecision = await decideGuidedQuote({
            approvalId: refusedReceipt.approvalId,
            actor: managerId,
            decision: "reject",
            notes: "Private <feedback> for denied view",
            expectedVersion: refusedRow.row_version,
            expectedDigest: refused.digest,
          });
        await hideApproval();
        try {
          const hiddenRejected = await rpc(sales, "list_my_renewal_drafts", {
            company: refused.listingCompany,
          });
          expect(hiddenRejected.items[0].progress).toMatchObject({
            stage: "changes_requested",
            label: "Changes requested",
          });
          expect(hiddenRejected.items[0].progress).not.toHaveProperty("decision_receipt");
          expect(hiddenRejected.items[0].progress).not.toHaveProperty("reviewer_notes");
          expect(hiddenRejected.items[0].progress).not.toHaveProperty("approval_id");
          expect(hiddenRejected.items[0].progress).not.toHaveProperty("approval_request_receipt");
          expect(hiddenRejected.items[0].progress).not.toHaveProperty("reviewer_name");
          expect(hiddenRejected.items[0].quotation).not.toHaveProperty("approval_id");
          expect(hiddenRejected.items[0].quotation.approval_status).toBe("unavailable");
          expect(JSON.stringify(hiddenRejected)).not.toContain(refusedReceipt.approvalId);
          expect(JSON.stringify(hiddenRejected)).not.toContain(refusedReceipt.receiptId);
          expect(JSON.stringify(hiddenRejected)).not.toContain(refusedDecision.receiptId);
          expect(JSON.stringify(hiddenRejected)).not.toContain(
            "Private <feedback> for denied view",
          );
        } finally {
          await restoreApproval();
        }
      }, 90000);

      it("revalidates the linked renewal opportunity ownership and open stage during confirmation", async () => {
        const renewal = await listedRenewalFixture(),
          prepared = reviewOf(await prepareGuidedApprovalReview(salesId, renewal.q.id));
        await db().query("update deals set owner=$2 where id=$1", [renewal.dealId, otherId]);
        try {
          expect(
            blockedOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId)).reason,
          ).toBe("quote_changed");
          expect((await pendingReviewRow(prepared.reviewId)).state).toBe("pending");
        } finally {
          await db().query("update deals set owner=$2 where id=$1", [renewal.dealId, salesId]);
        }
        await db().query("update deals set status='won' where id=$1", [renewal.dealId]);
        try {
          expect(
            blockedOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId)).reason,
          ).toBe("quote_changed");
        } finally {
          await db().query("update deals set status='open' where id=$1", [renewal.dealId]);
        }
        await db().query("update deals set currency='USD' where id=$1", [renewal.dealId]);
        try {
          expect(
            blockedOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId)).reason,
          ).toBe("quote_changed");
        } finally {
          await db().query("update deals set currency='HKD' where id=$1", [renewal.dealId]);
        }
        expect(reviewOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId)).state).toBe(
          "confirmed",
        );
      }, 60000);

      it("requires decision enablement and a valid signer and reviewer for new submissions while keeping history readable", async () => {
        const f = await approvalFixture(),
          prepared = reviewOf(await prepareGuidedApprovalReview(salesId, f.q.id)),
          confirmed = reviewOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId)),
          receipt = confirmed.receipt!,
          history = await readGuidedApprovalReview(salesId, prepared.reviewId);
        expect(history?.state).toBe("confirmed");
        for (const [key, value, restore] of [
          ["CLIENTOPS_GUIDED_QUOTE_DECISIONS", "false", "true"],
          ["CLIENTOPS_GUIDED_QUOTE_SIGNER", "not-a-hex-signer", "ab".repeat(32)],
          ["CLIENTOPS_GUIDED_QUOTE_SIGNER", "", "ab".repeat(32)],
          ["CLIENTOPS_GUIDED_QUOTE_REVIEWER", "", managerId],
        ] as const) {
          vi.stubEnv(key, value);
          try {
            const untouched = await approvalFixture();
            expect(
              blockedOf(await prepareGuidedApprovalReview(salesId, untouched.q.id)).reason,
            ).toBe("flag_disabled");
            expect(
              blockedOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId)).reason,
            ).toBe("flag_disabled");
            expect(await readGuidedApprovalReview(salesId, prepared.reviewId)).toMatchObject({
              reviewId: history!.reviewId,
              state: "confirmed",
              expiresAt: history!.expiresAt,
              digest: history!.digest,
              reviewerId: history!.reviewerId,
              summary: history!.summary,
              receipt: history!.receipt,
              current: {
                quoteStatus: "pending_approval",
                approvalStatus: "pending",
                approvalId: receipt.approvalId,
              },
            });
            expect(await getGuidedApprovalReceiptForApproval(db(), receipt.approvalId)).toEqual(
              receipt,
            );
          } finally {
            vi.stubEnv(key, restore);
          }
        }
      }, 90000);

      it("keeps existing briefing and renewal readers available before migration 059 is applied", async () => {
        const pending = await approvalFixture(),
          pendingApproval = await requestQuoteApprovalCommand(sales, {
            id: pending.q.id,
            assignedTo: managerId,
            expectedDigest: pending.digest,
          }),
          decided = await approvalFixture(),
          decidedApproval = await requestQuoteApprovalCommand(sales, {
            id: decided.q.id,
            assignedTo: managerId,
            expectedDigest: decided.digest,
          }),
          decidedRow = (
            await db().query("select row_version from human_approvals where id=$1", [
              decidedApproval.id,
            ])
          ).rows[0],
          decision = await decideGuidedQuote({
            approvalId: decidedApproval.id,
            actor: managerId,
            decision: "approve",
            notes: "Approved before migration 059.",
            expectedVersion: decidedRow.row_version,
            expectedDigest: decided.digest,
          }),
          renewal = await listedRenewalFixture(),
          renewalApproval = await requestQuoteApprovalCommand(sales, {
            id: renewal.q.id,
            assignedTo: managerId,
            expectedDigest: renewal.digest,
          });
        try {
          await db().query(
            "alter table guided_quote_approval_reviews rename to guided_quote_approval_reviews_pre059",
          );
          vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "false");
          const pendingBrief = await briefingByKey("quote:" + familyOf(pending) + ":review");
          expect(pendingBrief.partial).toBe(false);
          expect(pendingBrief.items).toHaveLength(1);
          expect(pendingBrief.items[0]).toMatchObject({
            reason: "Pending review",
            manager_url: origin + managerPath + pendingApproval.id,
          });
          expect(pendingBrief.items[0].approval_request_receipt).toBeUndefined();

          const decidedBrief = await briefingByKey("quote:" + familyOf(decided) + ":decision");
          expect(decidedBrief.partial).toBe(false);
          expect(decidedBrief.items[0]).toMatchObject({
            reason: "Approved internally",
            decision_receipt: decision.receiptId,
          });
          expect(decidedBrief.items[0].approval_request_receipt).toBeUndefined();

          const renewalList = await rpc(sales, "list_my_renewal_drafts", {
            company: renewal.listingCompany,
          });
          expect(renewalList.items).toHaveLength(1);
          expect(renewalList.items[0].progress).toMatchObject({
            stage: "awaiting_manager",
            manager_url: origin + managerPath + renewalApproval.id,
          });
          expect(renewalList.items[0].progress.approval_request_receipt).toBeUndefined();
          expect(renewalList.items[0].quotation).toMatchObject({ approval_status: "pending" });
        } finally {
          await db().query(
            "alter table guided_quote_approval_reviews_pre059 rename to guided_quote_approval_reviews",
          );
          vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "true");
        }
      }, 90000);

      it("sales action centre advertises actions only to the original read-scoped Sales OAuth connection", async () => {
        const name = "get_daily_sales_briefing";
        const readTool = async (
          kind: "oauth" | "personal" = "oauth",
          client = "grok-uat",
          scopes: ("read" | "write")[] = ["read"],
        ) =>
          (await rpc(sales, undefined, {}, kind, client, scopes)).find(
            (tool: { name: string }) => tool.name === name,
          );
        vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "false");
        const off = await readTool();
        expect(off.inputSchema.properties.view).toMatchObject({ const: "deals" });
        expect(off.description).not.toContain("view=actions");
        expect(await rpc(sales, name, { view: "actions" })).toEqual({ error: true });
        expect(off.description).not.toContain("view=guide");
        expect(off.inputSchema.properties).not.toHaveProperty("continuation");
        expect(await rpc(sales, name, { view: "guide" })).toEqual({ error: true });
        const noView = await rpc(sales, name);
        const deals = await rpc(sales, name, { view: "deals" });
        expect(noView.read_only).toBe(true);
        expect(deals.read_only).toBe(true);

        vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
        const enabled = await readTool();
        expect(enabled.inputSchema.properties.view).toMatchObject({
          enum: ["deals", "actions", "guide"],
        });
        expect(enabled.description).toContain(
          "Use view=guide by default for general what next questions and top priorities.",
        );
        expect(enabled.inputSchema.additionalProperties).toBe(false);
        expect(enabled.inputSchema.properties.page).not.toHaveProperty("default");
        expect(enabled.inputSchema.properties.move.enum).toEqual([
          "start",
          "refresh",
          "select",
          "skip",
          "more",
          "back",
          "recheck",
          "advance",
        ]);
        expect(enabled.inputSchema.properties.position).toMatchObject({ minimum: 1, maximum: 3 });
        expect(await rpc(sales, name, { view: "guide" })).toMatchObject({
          read_only: true,
          status: "ok",
          continuation: expect.any(String),
        });
        expect(enabled.description).toMatch(/manager[^.]*Accounting[^.]*handoff/i);
        expect(await rpc(sales, name, { view: "actions" })).toMatchObject({
          read_only: true,
          items: expect.any(Array),
        });
        for (const [args, before] of [
          [{}, noView],
          [{ view: "deals" }, deals],
        ] as const) {
          expect({ ...(await rpc(sales, name, args)), as_of: before.as_of }).toEqual(before);
        }
        expect(await readTool("oauth", "other-client")).toMatchObject({
          inputSchema: { properties: { view: { const: "deals" } } },
        });
        expect((await readTool("oauth", "other-client")).description).not.toContain("view=actions");
        expect(await rpc(sales, name, { view: "actions" }, "oauth", "other-client")).toEqual({
          error: true,
        });
        expect(await readTool("oauth", "grok-uat", ["write"])).toBeUndefined();
        expect(await readTool("personal")).toBeUndefined();
        expect(await readTool("personal", "grok-uat", ["read", "write"])).toBeUndefined();
        expect(await rpc(sales, name, { view: "actions" }, "personal")).toEqual({ error: true });
        expect(await rpc(sales, name, { view: "guide" }, "oauth", "other-client")).toEqual({
          error: true,
        });
        expect(await rpc(sales, name, { view: "guide" }, "personal")).toEqual({ error: true });
        expect(await rpc(sales, name, { view: "guide" }, "oauth", "grok-uat", ["write"])).toEqual({
          error: true,
        });
        vi.stubEnv("VERCEL_PROJECT_ID", "customer-production");
        expect(await readTool()).toBeUndefined();
      });

      it("refuses the guide on the separate callback-only OAuth connection", async () => {
        vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
        const { owner, requestMcp } = await callbackConnectionFixture();
        vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", owner);
        const name = "get_daily_sales_briefing";
        const list = await (await requestMcp("callback", "tools/list", {})).json();
        expect(list.result.tools.map((tool: { name: string }) => tool.name)).not.toContain(name);
        const result = await (
          await requestMcp("callback", "tools/call", { name, arguments: { view: "guide" } })
        ).json();
        expect(result.result?.isError || !!result.error).toBe(true);
      });

      it("keeps guide continuation and binding values out of MCP audit records", async () => {
        vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
        const name = "get_daily_sales_briefing";
        const first = await rpc(sales, name, { view: "guide" });
        expect(first.status).toBe("ok");
        const next = await rpc(sales, name, {
          view: "guide",
          move: "refresh",
          continuation: first.continuation,
        });
        expect(next.status).toBe("ok");
        const record = receipts.at(-1);
        expect(record).toMatchObject({ tool: name, status: "ok", targetIds: [] });
        for (const privateValue of [
          first.continuation,
          next.continuation,
          readerClient,
          consentDigest,
          "cd".repeat(32),
        ])
          expect(JSON.stringify(record)).not.toContain(privateValue);
      });

      it("rejects mismatched guide arguments at the original reader boundary", async () => {
        vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
        const name = "get_daily_sales_briefing";
        for (const args of [
          { page: 1 },
          { reference: "0".repeat(24) },
          { move: "retry" },
          { move: "select" },
          { move: "select", position: 0 },
          { move: "select", position: 4 },
          { move: "refresh", position: 1 },
          { move: "start", continuation: "old" },
          { continuation: "old" },
        ])
          expect(await rpc(sales, name, { view: "guide", ...args })).toEqual({ error: true });
        for (const view of [{}, { view: "actions" }, { view: "deals" }])
          for (const args of [{ move: "refresh" }, { position: 2 }, { continuation: "old" }])
            expect(await rpc(sales, name, { ...view, ...args })).toEqual({ error: true });
      });

      it("sales action centre guidance follows the original reader and flag", async () => {
        const name = "get_daily_sales_briefing";
        const readTool = async (kind: "oauth" | "personal" = "oauth", client = "grok-uat") =>
          (await rpc(sales, undefined, {}, kind, client)).find(
            (tool: { name: string }) => tool.name === name,
          );
        vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "false");
        const off = await readTool();
        const otherOff = await readTool("oauth", "other-client");
        const legacyDefault = "No arguments for the five highest priorities.";
        expect(off.description).toContain(legacyDefault);
        expect(off.inputSchema.properties.view).toMatchObject({ const: "deals" });
        expect(off.description).not.toContain("view=actions");

        vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
        const enabled = await readTool();
        expect(enabled.annotations.readOnlyHint).toBe(true);
        expect(enabled.inputSchema.properties.view).toMatchObject({
          enum: ["deals", "actions", "guide"],
        });
        expect
          .soft(enabled.description)
          .toMatch(/view=guide[^.]*default[^.]*what next[^.]*top priorities/i);
        expect.soft(enabled.description).not.toContain(legacyDefault);
        expect
          .soft(enabled.description)
          .toMatch(
            /My next actions[^.]*my_actions[^.]*before Waiting on others[^.]*waiting_on_others/i,
          );
        expect
          .soft(enabled.description)
          .toMatch(/number[^.]*within each section[^.]*exact returned order/i);
        expect
          .soft(enabled.description)
          .toMatch(
            /title[^.]*reason[^.]*next[^.]*why_now[^.]*owner[^.]*due[^.]*amount[^.]*when returned/i,
          );
        expect
          .soft(enabled.description)
          .toMatch(
            /one primary button[^.]*my_actions[^.]*audience you[^.]*exact[^.]*label[^.]*URL/i,
          );
        expect
          .soft(enabled.description)
          .toMatch(
            /manager[^.]*Accounting[^.]*labelled handoffs[^.]*assigned manager or Accounting/i,
          );
        expect
          .soft(enabled.description)
          .toMatch(/partial[^.]*unavailable_sources[^.]*incomplete[^.]*even when empty/i);
        expect
          .soft(enabled.description)
          .toMatch(/after (?:a|any) browser confirmation[^.]*fresh[^.]*action read/i);
        expect.soft(enabled.description).toMatch(/click[^.]*timeout[^.]*unverified/i);
        expect.soft(enabled.description).toMatch(/fresh notice[^.]*unavailable/i);

        expect(enabled.description).toContain("Follow the Daily Guide.");
        expect(enabled.description).toMatch(/view=actions[^.]*detailed[^.]*recheck/i);
        for (const move of [
          "start",
          "refresh",
          "select",
          "skip",
          "more",
          "back",
          "recheck",
          "advance",
        ])
          expect(enabled.description).toContain("move=" + move);
        expect(enabled.description).toMatch(/private[^.]*continuation/i);
        expect(enabled.description).toMatch(/incomplete[^.]*retry[^.]*same[^.]*continuation/i);
        expect(enabled.description).toMatch(/restart[^.]*discard[^.]*answers/i);
        expect(enabled.description).toMatch(/focus is null[^.]*choose again/i);
        expect(enabled.description).toMatch(/at most three my_actions[^.]*exact returned order/i);
        expect(enabled.inputSchema.properties.position.description).toMatch(
          /original number[^.]*last numbered list/i,
        );
        expect(enabled.description).toMatch(/move=select[^.]*original number[^.]*numbered list/i);
        expect(enabled.description).toMatch(
          /one-item offer after skip[^.]*select[^.]*title[^.]*without a new number/i,
        );
        expect(enabled.description).toMatch(/never use focus as position/i);
        expect(enabled.description).toMatch(/accepts the current offer[^.]*without move=select/i);
        expect(enabled.description).toMatch(
          /ambiguous number[^.]*ask[^.]*or[^.]*fresh numbered list/i,
        );
        expect(enabled.description).not.toMatch(/turn with at most three my_actions numbered/i);
        expect(enabled.description).toMatch(
          /after every move=advance[^.]*discard[^.]*earlier[^.]*numbers/i,
        );
        expect(enabled.description).toMatch(
          /after every move=advance[^.]*\. [^.]*by title without numbering[^.]*\. [^.]*accepted[^.]*without move=select/i,
        );
        expect(enabled.description).toMatch(
          /after advance[^.]*move=refresh[^.]*without position[^.]*numbered list/i,
        );
        expect(enabled.description).toMatch(
          /next move=select[^.]*only[^.]*new choice[^.]*refreshed list/i,
        );
        expect(enabled.inputSchema.properties.position.description).toMatch(
          /after advance[^.]*only[^.]*move=refresh/i,
        );
        expect(enabled.description).toMatch(/work one item at a time/i);
        expect(enabled.description).toMatch(/one missing fact at a time/i);
        expect(enabled.description).toMatch(
          /Treat done, saved or submitted as a request to check/i,
        );
        expect(enabled.description).toMatch(
          /After a verified step[^.]*fresh action read[^.]*automatically offer the next current my_actions item/i,
        );
        expect(enabled.description).toMatch(/Next or skip for now changes only the conversation/i);
        expect(enabled.description).toMatch(/Show me the rest[^.]*without loading it unasked/i);
        expect(enabled.description).toMatch(/skipped current items as clear/i);
        expect(enabled.description).toMatch(
          /guide mode is unavailable[^.]*existing briefing fallback[^.]*without calling it the Daily Guide/i,
        );
        expect(enabled.description).toMatch(/check_job_sheet_status[^.]*exact quotation number/i);
        expect(enabled.description).toMatch(/start with the first/i);
        expect(enabled.description).toMatch(/still waiting/i);
        expect(enabled.description).toMatch(/Show me the rest only when unseen[^.]*remain/i);
        expect(enabled.description).toMatch(/nothing waiting on the salesperson right now/i);
        expect(off.description).not.toContain("Daily Guide");

        const otherOn = await readTool("oauth", "other-client");
        expect(otherOn.description).not.toContain("Daily Guide");
        expect(otherOn).toEqual(otherOff);
        expect(otherOn.description).toContain(legacyDefault);
        expect(otherOn.inputSchema.properties.view).toMatchObject({ const: "deals" });
        expect(await readTool("personal")).toBeUndefined();
        expect(await rpc(sales, name, { view: "actions" }, "oauth", "other-client")).toEqual({
          error: true,
        });
        vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "false");
        expect(await readTool()).toEqual(off);
        expect(await rpc(sales, name, { view: "actions" })).toEqual({ error: true });
      });

      it.each([
        { label: "both verification readers enabled", approval: true, renewal: true },
        { label: "approval verification disabled", approval: false, renewal: true },
        { label: "renewal verification disabled", approval: true, renewal: false },
      ])(
        "sales action centre publishes available verification guidance with $label",
        async ({ approval, renewal }) => {
          vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
          vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", String(approval));
          vi.stubEnv("CLIENTOPS_RENEWAL_DRAFTS", String(renewal));
          const tools: { name: string; description: string; inputSchema: unknown }[] =
            await rpc(sales);
          const briefing = tools.find((tool) => tool.name === "get_daily_sales_briefing")!;
          expect(briefing.inputSchema).toMatchObject({
            properties: { view: { enum: ["deals", "actions", "guide"] } },
          });
          expect(briefing.description).toContain("Use view=guide by default");
          expect(briefing.description).toMatch(/view=deals[^.]*quotation preparation/i);

          const lookup = tools.find((tool) => tool.name === "get_quotation_approval_status");
          const renewals = tools.find((tool) => tool.name === "list_my_renewal_drafts");
          if (approval) {
            expect(lookup?.inputSchema).toMatchObject({ required: ["quote_number"] });
            expect
              .soft(briefing.description)
              .toMatch(
                /get_quotation_approval_status[^.]*exact owned quotation number[^.]*submission[^.]*manager decision/i,
              );
          } else {
            expect(lookup).toBeUndefined();
            expect.soft(briefing.description).not.toContain("get_quotation_approval_status");
            expect.soft(briefing.description).not.toContain("approval_quote_number");
          }
          if (renewal) {
            expect(renewals?.inputSchema).toMatchObject({
              properties: { company: { type: "string" } },
            });
            expect
              .soft(briefing.description)
              .toMatch(/list_my_renewal_drafts[^.]*renewal[^.]*progress/i);
          } else {
            expect(renewals).toBeUndefined();
            expect.soft(briefing.description).not.toContain("list_my_renewal_drafts");
          }
          expect
            .soft(briefing.description)
            .toMatch(/required verification tool[^.]*current tool list[^.]*outcome as unverified/i);
        },
      );

      it.each([
        { submission: true, quotation: true },
        { submission: true, quotation: false },
        { submission: false, quotation: true },
      ])(
        "sales action centre follows independent preparation availability ($submission/$quotation)",
        async ({ submission, quotation }) => {
          vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
          vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", String(submission));
          vi.stubEnv("CLIENTOPS_QUOTATION_DRAFTS", String(quotation));
          const tools: {
            name: string;
            description: string;
            inputSchema: { properties: Record<string, unknown> };
          }[] = await rpc(sales);
          const briefing = tools.find(({ name }) => name === "get_daily_sales_briefing")!;
          expect(briefing.inputSchema.properties.view).toMatchObject({
            enum: ["deals", "actions", "guide"],
          });
          const preparation = tools.find(({ name }) => name === "prepare_quotation_draft");
          expect(!!preparation).toBe(quotation);
          if (submission && quotation) {
            expect(preparation!.inputSchema.properties).toHaveProperty("approval_quote_number");
            expect(briefing.description).toMatch(
              /prepare_quotation_draft[^.]*approval_quote_number/,
            );
          } else {
            expect(preparation?.inputSchema.properties ?? {}).not.toHaveProperty(
              "approval_quote_number",
            );
            expect(briefing.description).not.toMatch(
              /prepare a quotation review|prepare_quotation_draft|approval_quote_number|approval_review_url/i,
            );
          }
          expect(!!tools.find(({ name }) => name === "get_quotation_approval_status")).toBe(
            submission,
          );
        },
      );

      it("sales action centre keeps detailed views separate", async () => {
        vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
        const name = "get_daily_sales_briefing";
        const fixture = await approvalFixture({ company: "Disposable Task 5 approval guidance" });
        const prepared = reviewOf(await prepareGuidedApprovalReview(salesId, fixture.q.id));
        const confirmed = reviewOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId));
        const receipt = confirmed.receipt!;
        const reference = refFor(salesId, "quote:" + familyOf(fixture) + ":routing");
        const tools: { name: string; description: string }[] = await rpc(sales);
        const description = tools.find((tool) => tool.name === name)!.description;
        const actionGuidance = description.slice(description.indexOf("Use view=guide"));
        expect
          .soft(actionGuidance)
          .toMatch(
            /view=deals[^.]*preparation[^.]*PDFs?[^.]*issuance[^.]*send[^.]*outcome[^.]*revision/i,
          );
        expect.soft(actionGuidance).toMatch(/list_my_renewal_drafts[^.]*renewal[^.]*progress/i);
        expect
          .soft(actionGuidance)
          .toMatch(
            /get_quotation_approval_status[^.]*exact owned quotation number[^.]*submission[^.]*manager decision/i,
          );
        expect.soft(actionGuidance).toMatch(/verify[^.]*persisted[^.]*receipts/i);

        const queue = await rpc(sales, name, { view: "actions", reference });
        expect(queue.items).toMatchObject([
          {
            reference,
            title: fixture.q.number,
            group: "waiting_on_others",
            owner: "Manager",
            link: { audience: "manager", url: origin + managerPath + receipt.approvalId },
          },
        ]);
        expect(queue.items[0]).not.toHaveProperty("approval_request_receipt");
        expect(queue.items[0]).not.toHaveProperty("manager_url");
        const deals = await rpc(sales, name, { view: "deals", reference });
        expect(deals.items).toMatchObject([
          {
            approval_request_receipt: receipt.receiptId,
            manager_url: queue.items[0].link.url,
          },
        ]);
        expect(deals.items[0]).not.toHaveProperty("why_now");
        expect(
          await rpc(sales, "get_quotation_approval_status", { quote_number: fixture.q.number }),
        ).toMatchObject({
          stage: "pending_manager",
          approval_id: receipt.approvalId,
          approval_request_receipt: receipt.receiptId,
        });
      });

      it("guided approval tool guidance advertises exact verification", async () => {
        const tools: {
          name: string;
          description: string;
          annotations?: { readOnlyHint?: boolean };
        }[] = await rpc(sales);
        const lookup = tools.find((tool) => tool.name === "get_quotation_approval_status");
        expect(lookup?.annotations?.readOnlyHint).toBe(true);
        const description = lookup!.description;

        expect
          .soft(description)
          .toMatch(/get_quotation_approval_status[^.]*exact (?:owned )?quotation number/i);
        expect.soft(description).toMatch(/after (?:a |the )?browser submission/i);
        expect.soft(description).toMatch(/approved_internally[^.]*issuance/i);
        expect.soft(description).toMatch(/changes_requested[^.]*reviewer_notes/i);
        expect.soft(description).toMatch(/withhold[^.]*save failed/i);

        for (const toolName of [
          "get_daily_sales_briefing",
          "prepare_quotation_draft",
          "list_my_renewal_drafts",
          "get_quotation_approval_status",
        ]) {
          const guidance = tools.find((tool) => tool.name === toolName)?.description ?? "";
          if (toolName !== "get_quotation_approval_status") {
            expect
              .soft(guidance, toolName)
              .toMatch(
                /after a browser submission or a claimed manager decision[^.]*get_quotation_approval_status[^.]*exact owned quotation number/i,
              );
          }
          expect
            .soft(guidance, toolName)
            .toMatch(
              /report pending manager approval only for pending_manager[^.]*matching persisted[^.]*approval_id[^.]*approval_request_receipt[^.]*reviewer_name[^.]*manager_url/i,
            );
          expect
            .soft(guidance, toolName)
            .toMatch(
              /later verified stages[^.]*approved_internally[^.]*changes_requested[^.]*\bissued\b[^.]*\baccepted\b[^.]*report the original approval_request_receipt when returned[^.]*report the current lifecycle separately/i,
            );
          expect.soft(guidance, toolName).toMatch(/separate decision_receipt/i);
          expect.soft(guidance, toolName).toMatch(/timeout[^.]*unverified/i);
          expect.soft(guidance, toolName).not.toMatch(/after submission, recheck/i);
          expect
            .soft(guidance, toolName)
            .not.toMatch(
              /(?:report submission only for|before reporting submission, require) pending_manager/i,
            );
        }

        const otherOAuthTools: { name: string; description: string }[] = await rpc(
          sales,
          undefined,
          undefined,
          "oauth",
          "other-client",
        );
        const otherBriefing = otherOAuthTools.find(
          (tool) => tool.name === "get_daily_sales_briefing",
        );
        expect(otherBriefing?.description).toContain("Read-only personal briefing");
        expect(otherBriefing!.description).not.toMatch(
          /get_quotation_approval_status|approval_quote_number|approval_review_url|approval_request_receipt|pending_manager/i,
        );
        expect(otherOAuthTools.map((tool) => tool.name)).not.toContain(
          "get_quotation_approval_status",
        );
      });

      it("guided approval tool guidance follows the submission flag", async () => {
        const lookupName = "get_quotation_approval_status";
        const toolsOn: { name: string }[] = await rpc(sales);
        expect(toolsOn.map((tool) => tool.name)).toContain(lookupName);
        const fixture = await approvalFixture({ company: "Disposable Task 4 guidance" });
        const prepared = reviewOf(await prepareGuidedApprovalReview(salesId, fixture.q.id));
        const confirmed = reviewOf(await confirmGuidedApprovalReview(salesId, prepared.reviewId));
        expect(confirmed.state).toBe("confirmed");
        const receipt = confirmed.receipt!;

        vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "false");
        const toolsOff: { name: string; description: string }[] = await rpc(sales);
        expect(toolsOff.map((tool) => tool.name)).not.toContain(lookupName);
        expect(toolsOff.find((tool) => tool.name === "prepare_quotation_draft")?.description).toBe(
          "Use the exact campaign_receipt from list_my_campaign_briefs. Confirm pricing with Sales. Use get_sales_catalog for a matching business unit and standard rates. For standard lines pass rate_id and its current unit_price. For custom prices omit rate_id. Give a reason on every custom rate and discount. Quantities are positive integers. Discount is a percentage. Show the exact returned review_url for the salesperson. Never submit or approve. No client issuance or contact.",
        );

        for (const name of [
          "get_daily_sales_briefing",
          "list_my_renewal_drafts",
          "prepare_quotation_draft",
        ]) {
          const reader = toolsOff.find((tool) => tool.name === name);
          expect(reader).toBeDefined();
          expect(reader!.description).not.toMatch(
            /get_quotation_approval_status|approval_review_url|approval_quote_number|review and submit for approval/i,
          );
        }
        expect(await rpc(sales, lookupName, { quote_number: fixture.q.number })).toEqual({
          error: true,
        });

        const briefing = await briefingByKey("quote:" + familyOf(fixture) + ":review");
        expect(briefing.items).toContainEqual(
          expect.objectContaining({
            approval_id: receipt.approvalId,
            approval_request_receipt: receipt.receiptId,
            reviewer_name: receipt.reviewerName,
          }),
        );
        expect(await readGuidedApprovalReview(salesId, prepared.reviewId)).toMatchObject({
          state: "confirmed",
          receipt: { receiptId: receipt.receiptId, approvalId: receipt.approvalId },
        });
      });

      it("keeps the advertised OAuth read-only tool surface and object schema", async () => {
        vi.stubEnv("CLIENTOPS_GOVERNED_REPLY_SANDBOX", "true");
        const lookupName = "get_quotation_approval_status";
        const tools = (await rpc(sales)) as Array<{
          name: string;
          description: string;
          inputSchema: Record<string, unknown>;
          annotations?: Record<string, unknown>;
        }>;
        const names = tools.map((tool) => tool.name);
        expect(names).toEqual(
          expect.arrayContaining([
            "get_daily_sales_briefing",
            "prepare_quotation_draft",
            "list_my_renewal_drafts",
            lookupName,
          ]),
        );
        expect(
          names.filter((name) => /(submit|approve|approval|decid|issue|send)/i.test(name)),
        ).toEqual([lookupName]);
        expect(tools.find((tool) => tool.name === lookupName)).toMatchObject({
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["quote_number"],
            properties: { quote_number: { type: "string" } },
          },
        });
        expect(names).not.toContain("propose_agent_dispatch");
        for (const [tool, args] of [
          [
            "propose_manual_message_sent",
            {
              approval_id: randomUUID(),
              reference: "Disposable scope test",
              idempotency_key: randomUUID(),
            },
          ],
          [
            "propose_touchpoint_note",
            {
              client_id: randomUUID(),
              note: "Disposable scope test",
              occurred_at: "2026-12-17",
              idempotency_key: randomUUID(),
            },
          ],
        ] as const) {
          expect(await rpc(sales, tool, args)).toEqual({ error: true });
          expect(receipts.at(-1)).toMatchObject({ tool, errorCode: "forbidden" });
        }
        const prepareTool = tools.find((tool) => tool.name === "prepare_quotation_draft")!;
        expect(prepareTool.annotations?.readOnlyHint).toBe(false);
        expect(prepareTool.inputSchema.type).toBe("object");
        expect(prepareTool.inputSchema.properties).toMatchObject({
          approval_quote_number: expect.any(Object),
          campaign_receipt: expect.any(Object),
        });
        expect(prepareTool.inputSchema).not.toHaveProperty("anyOf");
        expect(prepareTool.inputSchema).not.toHaveProperty("oneOf");
        expect(prepareTool.description).toContain("approval_review_url");
        expect(prepareTool.description).toContain("Review and submit for approval");
        expect(prepareTool.description).toContain("approval_quote_number");
        const briefingTool = tools.find((tool) => tool.name === "get_daily_sales_briefing")!;
        expect(briefingTool.annotations?.readOnlyHint).toBe(true);
        expect(briefingTool.description).toContain("approval_review_url");
        expect(briefingTool.description).toContain("approval_request_receipt");
        const renewalListTool = tools.find((tool) => tool.name === "list_my_renewal_drafts")!;
        expect(renewalListTool.description).toContain("approval_review_url");
        expect(renewalListTool.description).toContain("approval_request_receipt");

        const personal = (await rpc(sales, undefined, undefined, "personal")) as Array<{
          name: string;
        }>;
        const personalNames = personal.map((tool) => tool.name);
        expect(personalNames).not.toContain("prepare_quotation_draft");
        expect(personalNames).not.toContain(lookupName);
        const who = await rpc(sales, "whoami");
        expect(who.token).toMatchObject({ kind: "oauth", scopes: ["read"] });

        const reviewFixture = await approvalFixture();
        const review = reviewOf(await prepareGuidedApprovalReview(salesId, reviewFixture.q.id));
        const otherConnection = await rpc(
          sales,
          "get_daily_sales_briefing",
          {
            view: "deals",
            reference: refFor(salesId, "quote:" + familyOf(reviewFixture) + ":routing"),
          },
          "oauth",
          "other-client",
        );
        expect(otherConnection.items).toHaveLength(1);
        expect(otherConnection.items[0].approval_review_url).toBeUndefined();
        expect(otherConnection.items[0].approval_summary).toBeUndefined();
        expect(JSON.stringify(otherConnection)).not.toContain(review.reviewId);
        const otherTools = (await rpc(sales, undefined, undefined, "oauth", "other-client")) as {
          name: string;
        }[];
        expect(otherTools.map((tool) => tool.name)).not.toContain("prepare_quotation_draft");
        expect(otherTools.map((tool) => tool.name)).not.toContain(lookupName);

        vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "false");
        const disabledTools = (await rpc(sales)) as { name: string }[];
        expect(disabledTools.map((tool) => tool.name)).not.toContain(lookupName);
        expect(await rpc(sales, lookupName, { quote_number: reviewFixture.q.number })).toEqual({
          error: true,
        });
      }, 30000);
    });
  });
});
