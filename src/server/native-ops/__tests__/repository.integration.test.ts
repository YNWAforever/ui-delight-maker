import { runJob, requestCheck } from "../worker.server";
import { visibleFindings, recordFindingDecision } from "../findings.server";
import { scan } from "../checks.server";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/server/db/neon.server";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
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
import { nativeRoles, runnable, nativeOpsEnabled } from "@/lib/native-ops";
import { enqueueJob, setPolicy } from "../repository.server";
import { transaction } from "@/server/db/neon.server";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import { getProfileById } from "@/server/repositories/profiles";
const owner = randomUUID(),
  other = randomUUID(),
  admin = randomUUID(),
  campaign = randomUUID(),
  sql = () => h.pool!;
async function ctx(id = owner): Promise<RequestAuthorization> {
  return loadAuthorizationForProfile((await getProfileById(id))!);
}
it("advertises twelve roles and only three local scans in isolated UAT", () => {
  expect(nativeRoles).toHaveLength(12);
  expect(runnable).toEqual(["health", "quality", "approvals"]);
  expect(
    nativeOpsEnabled({ CLIENTOPS_NATIVE_OPS: "true", APP_BASE_URL: "https://example.org" }),
  ).toBe(false);
  expect(nativeOpsEnabled({})).toBe(false);
});
describe.runIf(Boolean(process.env.DATABASE_TEST_URL))("native AI Ops", () => {
  beforeAll(async () => {
    vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
    vi.stubEnv("CLIENTOPS_NATIVE_OPS", "true");
    const db = (h.pool = new Pool({ connectionString: process.env.DATABASE_TEST_URL }));
    await runClientOpsMigrations(
      db,
      await Promise.all(
        CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
          path,
          sql: await readFile(path, "utf8"),
        })),
      ),
    );
    for (const id of [owner, other, admin])
      await db.query(
        "insert into profiles(id,email,name,role,status) values($1,$2,$1,$3,'active')",
        [id, id + "@test.invalid", id === admin ? "admin" : "sales"],
      );
    await db.query(
      "insert into campaigns(id,name,type,status,owner) values($1,'AI Ops test','webinar','active',$2)",
      [campaign, owner],
    );
  }, 60000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await h.pool?.end();
  });
  it("reuses a request only for its original actor and operation", async () => {
    const actor = await ctx(),
      key = randomUUID();
    const request = { actor, role: "health" as const, key };
    const a = await transaction((db) => enqueueJob(db, request));
    expect((await transaction((db) => enqueueJob(db, request))).id).toBe(a.id);
    await expect(
      transaction((db) => enqueueJob(db, { ...request, role: "quality" })),
    ).rejects.toThrow();
    await expect(
      setPolicy(actor, "health", true, 0, "Testing unauthorized pause"),
    ).rejects.toThrow();
    const operator = await ctx(admin);
    const version = (
      await sql().query(
        "select coalesce(max(version),0) as v from native_ops_policies where role_key='health'",
      )
    ).rows[0].v;
    await setPolicy(operator, "health", true, version, "Verify role pause");
    await expect(
      transaction((db) => enqueueJob(db, { ...request, key: randomUUID() })),
    ).rejects.toThrow();
    await expect(setPolicy(operator, "health", false, 0, "Old version")).rejects.toThrow();
    await setPolicy(operator, "health", false, version + 1, "Resume after test");
  });
  it("separates a blocked draft, overdue review and requested changes and respects ownership", async () => {
    const actor = await ctx();
    const lead = randomUUID(),
      brief = randomUUID(),
      quote = randomUUID();
    await sql().query(
      "insert into leads(id,company_name,assigned_to,status)values($1,'private test company',$2,'new')",
      [lead, owner],
    );
    await sql().query("insert into sales_briefs(id,lead_id,created_by)values($1,$2,$3)", [
      brief,
      lead,
      owner,
    ]);
    await sql().query(
      "insert into quotes(id,sales_brief_id,lead_id,created_by,status,currency)values($1,$2,$3,$4,'draft','HKD')",
      [quote, brief, lead, owner],
    );
    expect((await scan(actor, "approvals")).map((x) => x.rule)).toEqual(["no_manager"]);
    expect(await scan(await ctx(other), "approvals")).toEqual([]);
    await sql().query("update quotes set created_by=$1 where id=$2", [other, quote]);
    expect(await scan(actor, "approvals")).toEqual([]);
    await sql().query("update quotes set created_by=$1 where id=$2", [owner, quote]);
    await sql().query(
      "insert into human_approvals(approval_type,requested_by,assigned_to,status,context_data,created_at) values('quote_send',$1,$2,'pending',jsonb_build_object('quote_id',$3::text),now()-interval '4 hours')",
      [owner, admin, quote],
    );
    const overdue = await scan(actor, "approvals");
    expect(overdue.map((x) => x.rule)).toEqual(["overdue"]);
    expect(JSON.stringify(overdue)).not.toContain("private test company");
    await sql().query("update human_approvals set status='escalated' where requested_by=$1", [
      owner,
    ]);
    expect((await scan(actor, "approvals")).map((x) => x.rule)).toEqual(["changes"]);
  });
  it("detects paused imports, conflicts and repeated joins without exposing recipients or changing evidence", async () => {
    const actor = await ctx(),
      s = randomUUID(),
      imp = randomUUID();
    await sql().query(
      "insert into campaign_sessions(id,campaign_id,title,timezone,starts_at,ends_at)values($1,$2,'test','UTC',now(),now()+interval '1 hour')",
      [s, campaign],
    );
    await sql().query(
      "insert into import_sessions(id,actor_profile_id,kind,source_namespace,campaign_id,preview_hash,state,total,preview_expires_at,retain_until) values($1,$2,'event',$3,$4,'test','paused',1,now()+interval '1 day',now()+interval '7 days')",
      [imp, owner, "webinar:" + s + ":attendance", campaign],
    );
    await sql().query(
      "insert into import_session_rows(session_id,position,record_index,source_line,values_json,action,status,errors_json)values($1,0,1,2,'{}','skip','skipped','[\"Repeated participant\"]')",
      [imp],
    );
    await sql().query(
      "insert into campaign_report_issues(import_id,session_id,mode)values($1,$2,'attendance')",
      [imp, s],
    );
    await sql().query(
      "insert into campaign_members(campaign_id,raw_email) values($1,'same@example.invalid'),($1,'SAME@example.invalid')",
      [campaign],
    );
    expect((await scan(actor, "health")).map((x) => x.rule)).toContain("paused_import");
    const quality = await scan(actor, "quality");
    expect(quality.map((x) => x.rule).sort()).toEqual([
      "repeated_join",
      "report_issue",
      "shared_address",
    ]);
    expect(JSON.stringify(quality)).not.toContain("@");
    expect(await scan(await ctx(other), "quality")).toEqual([]);
    expect(
      (await sql().query("select state from import_sessions where id=$1", [imp])).rows[0].state,
    ).toBe("paused");
  });
  it("fences duplicate workers and stores each finding once", async () => {
    const actor = await ctx();
    const job = await requestCheck(actor, "quality", randomUUID());
    const attempts = await Promise.all([runJob(job.id), runJob(job.id)]);
    expect(attempts.filter((x) => x === "completed")).toHaveLength(1);
    const rows = await visibleFindings(actor);
    const shared = rows.find((r) => r.rule === "shared_address")!;
    expect(shared).toBeTruthy();
    expect(await visibleFindings(await ctx(other))).toEqual([]);
    await expect(
      recordFindingDecision(await ctx(other), {
        id: shared.id,
        version: shared.version,
        action: "expected",
        reason: "shared group mailbox",
      }),
    ).rejects.toThrow();
    await recordFindingDecision(actor, {
      id: shared.id,
      version: shared.version,
      action: "expected",
      reason: "shared group mailbox",
    });
    const again = async () => runJob((await requestCheck(actor, "quality", randomUUID())).id);
    await again();
    expect((await visibleFindings(actor)).find((f) => f.id === shared.id)?.state).toBe("expected");
    await sql().query(
      "insert into campaign_members(campaign_id,raw_email) values($1,'same@example.invalid')",
      [campaign],
    );
    await again();
    expect((await visibleFindings(actor)).find((f) => f.id === shared.id)?.state).toBe("open");
    await sql().query("update campaigns set owner=$1 where id=$2", [other, campaign]);
    expect(await visibleFindings(actor)).toEqual([]);
    await sql().query("update campaigns set owner=$1 where id=$2", [owner, campaign]);
  }, 30000);
  it("retries known transient reads at 1 and 5 minutes and never a fourth time", async () => {
    const actor = await ctx(),
      job = await requestCheck(actor, "health", randomUUID());
    const fail = vi.fn(async () => {
      throw Object.assign(new Error("redact"), { code: "ECONNRESET" });
    });
    const now = Date.now() + 500;
    expect(await runJob(job.id, now, fail)).toBe("retry");
    expect(await runJob(job.id, now + 59_000, fail)).toBe("skipped");
    expect(await runJob(job.id, now + 60_000, fail)).toBe("retry");
    expect(await runJob(job.id, now + 359_000, fail)).toBe("skipped");
    expect(await runJob(job.id, now + 360_000, fail)).toBe("failed");
    expect(await runJob(job.id, now + 500_000, fail)).toBe("skipped");
    expect(fail).toHaveBeenCalledTimes(3);
    expect(
      (await sql().query("select outcome from native_ops_jobs where id=$1", [job.id])).rows[0]
        .outcome,
    ).toBe("transient");
  }, 30000);
  it("rejects late results and revoked work and keeps legacy state intact", async () => {
    const actor = await ctx(),
      job = await requestCheck(actor, "health", randomUUID());
    const before = (
      await sql().query("select state from import_sessions where campaign_id=$1", [campaign])
    ).rows;
    const late = await runJob(job.id, Date.now() + 1500, async () => {
      await sql().query(
        "update native_ops_jobs set lease_until=now()-interval '1 second' where id=$1",
        [job.id],
      );
      return [];
    });
    expect(late).toBe("skipped");
    const disabled = await requestCheck(await ctx(other), "health", randomUUID());
    await sql().query("update profiles set status='suspended' where id=$1", [other]);
    expect(await runJob(disabled.id)).toBe("blocked");
    await sql().query("update profiles set status='active' where id=$1", [other]);
    expect(
      (await sql().query("select state from import_sessions where campaign_id=$1", [campaign]))
        .rows,
    ).toEqual(before);
  });
});
