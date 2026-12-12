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
    await setPolicy(operator, "health", true, 0, "Verify role pause");
    await expect(
      transaction((db) => enqueueJob(db, { ...request, key: randomUUID() })),
    ).rejects.toThrow();
    await expect(setPolicy(operator, "health", false, 0, "Old version")).rejects.toThrow();
    await setPolicy(operator, "health", false, 1, "Resume after test");
  });
});
