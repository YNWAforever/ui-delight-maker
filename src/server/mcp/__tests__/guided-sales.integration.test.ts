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
});
