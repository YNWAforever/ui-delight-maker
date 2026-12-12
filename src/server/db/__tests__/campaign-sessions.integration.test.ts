import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/server/db/neon.server";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
import { getParticipationSummary } from "@/server/repositories/campaign-sessions";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
const h = vi.hoisted(() => ({ pool: null as Pool | null }));
vi.mock("@/server/db/neon.server", () => ({
  query: async (sql: string, v: unknown[], db?: Queryable) =>
    (await (db ?? h.pool!).query(sql, v)).rows,
  queryOne: async (sql: string, v: unknown[], db?: Queryable) =>
    (await (db ?? h.pool!).query(sql, v)).rows[0] ?? null,
  transaction: async <T>(fn: (db: Queryable) => Promise<T>) => {
    const c = await h.pool!.connect();
    try {
      await c.query("begin");
      const result = await fn(c as unknown as Queryable);
      await c.query("commit");
      return result;
    } catch (e) {
      await c.query("rollback");
      throw e;
    } finally {
      c.release();
    }
  },
}));
const owner = randomUUID(),
  campaign = randomUUID(),
  sid = randomUUID(),
  member = randomUUID();
const ctx = (id: string = owner) =>
  ({
    actor: {
      profileId: id,
      role: "sales",
      status: "active",
      managedTeamIds: [],
      managedDepartmentIds: [],
      directReportIds: [],
    },
    session: { profile: { id } },
    overrides: [],
    now: new Date(),
  }) as unknown as RequestAuthorization;
describe.runIf(Boolean(process.env.DATABASE_TEST_URL))("webinar records", () => {
  beforeAll(async () => {
    const p = (h.pool = new Pool({ connectionString: process.env.DATABASE_TEST_URL }));
    await runClientOpsMigrations(
      p,
      await Promise.all(
        CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
          path,
          sql: await readFile(path, "utf8"),
        })),
      ),
    );
    await p.query(
      "insert into profiles(id,name,email,role,status) values($1,$1,$2,'sales','active')",
      [owner, owner + "@test.invalid"],
    );
    await p.query(
      "insert into campaigns(id,name,type,status,owner) values($1,'Pilot webinar','webinar','active',$2)",
      [campaign, owner],
    );
    await p.query(
      "insert into campaign_members(id,campaign_id,raw_contact_name,attendee_status) values($1,$2,'Sample','unknown')",
      [member, campaign],
    );
    await p.query(
      "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$2,'Example',now()-interval '2 hours',now()-interval '1 hour','Asia/Hong_Kong')",
      [sid, campaign],
    );
  }, 60000);
  afterAll(async () => {
    if (!h.pool) return;
    await h.pool.query("delete from campaign_sessions where campaign_id=$1", [campaign]);
    await h.pool.query("delete from campaign_members where campaign_id=$1", [campaign]);
    await h.pool.query("delete from campaigns where id=$1", [campaign]);
    await h.pool.query("delete from profiles where id=$1", [owner]);
    await h.pool.end();
  });
  it("does not treat legacy members as having attended or expose other owners", async () => {
    expect(await getParticipationSummary(ctx(), sid)).toMatchObject({
      active: 0,
      attendedRegistered: 0,
      reportComplete: false,
    });
    await expect(getParticipationSummary(ctx(randomUUID()), sid)).rejects.toThrow();
  });
});
