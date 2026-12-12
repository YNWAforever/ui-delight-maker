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
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient, types as pgTypes } from "pg";
import type { Queryable } from "@/server/db/neon.server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ pool: null as Pool | null, connectionPids: new Set<number>() }));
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
      await client.query("begin");
      holder.connectionPids.add((await client.query("select pg_backend_pid() as pid")).rows[0].pid);
      const result = await work(client as unknown as Queryable);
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
    session: { profile: { id, role, status: "active" } } as AppSession,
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
  async function route(id: string, decision: "approved" | "rejected" = "approved") {
    const review = await requestQuoteApprovalCommand(sales, { id });
    expect(review.assigned_to).toBe(managerId);
    expect((await requestQuoteApprovalCommand(sales, { id })).id).toBe(review.id);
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
    const a = await requestQuoteApprovalCommand(sales, { id: d.id });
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
});
