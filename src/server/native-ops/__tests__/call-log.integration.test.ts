import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/server/db/neon.server";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-migrations";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import { getProfileById } from "@/server/repositories/profiles";
import {
  confirmSalesCall,
  prepareCallLog,
  readSalesCallReceipt,
  reviewCallLog,
} from "@/server/commands/call-log.server";

const holder = vi.hoisted(() => ({ pool: null as Pool | null, owner: "" }));
vi.mock("@/server/db/neon.server", () => ({
  query: async (sql: string, values: unknown[], db?: Queryable) =>
    (await (db ?? holder.pool!).query(sql, values)).rows,
  queryOne: async (sql: string, values: unknown[], db?: Queryable) =>
    (await (db ?? holder.pool!).query(sql, values)).rows[0] ?? null,
  transaction: async <T>(work: (db: Queryable) => Promise<T>) => {
    const client = await holder.pool!.connect();
    try {
      await client.query("begin");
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
vi.mock("@/server/mcp/lead-draft-access.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/mcp/lead-draft-access.server")>();
  return {
    ...actual,
    leadConfig: () => ({
      origin: "https://clientops-uat-20260930.vercel.app",
      owner: holder.owner,
      client: "ab".repeat(32),
      key: "cd".repeat(32),
      resource: "https://clientops-uat-20260930.vercel.app/api/mcp",
      branch: "br-local",
      endpoint: "ep-local",
    }),
    leadConsent: async () => "ef".repeat(32),
  };
});

const owner = randomUUID();
holder.owner = owner;
const other = randomUUID();
const clientId = randomUUID();
const leadId = randomUUID();
const engagementId = randomUUID();
const otherEngagementId = randomUUID();
const productId = randomUUID();
const sql = () => holder.pool!;

describe.runIf(Boolean(process.env.DATABASE_TEST_URL))("sales call log", () => {
  beforeAll(async () => {
    holder.pool = new Pool({ connectionString: process.env.DATABASE_TEST_URL });
    await runClientOpsMigrations(
      holder.pool,
      await Promise.all(
        CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
          path,
          sql: await readFile(path, "utf8"),
        })),
      ),
    );
    await sql().query(
      "insert into profiles(id,email,name,role,status) values($1,$2,'Call owner','sales','active'),($3,$4,'Other owner','sales','active')",
      [owner, `${owner}@call.invalid`, other, `${other}@call.invalid`],
    );
    await sql().query(
      "insert into clients(id,company_name,account_owner) values($1,'Call client',$2)",
      [clientId, owner],
    );
    await sql().query(
      "insert into leads(id,company_name,assigned_to,status,contact_email) values($1,'Call lead',$2,'qualified','lead@call.invalid')",
      [leadId, owner],
    );
    await sql().query(
      "insert into products(id,name,billing_type) values($1,'Call product','retainer')",
      [productId],
    );
    for (const id of [engagementId, otherEngagementId]) {
      await sql().query(
        `insert into engagements(id,client_id,product_id,owner,billing_period,start_date,status,last_touch_at)
         values($1,$2,$3,$4,'monthly',current_date-10,'active',now()-interval '3 days')`,
        [id, clientId, productId, owner],
      );
    }
  }, 60_000);

  afterAll(async () => {
    if (!holder.pool) return;
    await holder.pool.query("delete from sales_call_reviews where owner_id=$1", [owner]);
    await holder.pool.query("delete from tasks where assigned_to=$1", [owner]);
    await holder.pool.query("delete from touchpoints where logged_by=$1", [owner]);
    await holder.pool.query("delete from activity_logs where actor_id=$1", [owner]);
    await holder.pool.query("delete from command_receipts where actor_id=$1", [owner]);
    await holder.pool.query("delete from engagements where client_id=$1", [clientId]);
    await holder.pool.query("delete from leads where id=$1", [leadId]);
    await holder.pool.query("delete from clients where id=$1", [clientId]);
    await holder.pool.query("delete from products where id=$1", [productId]);
    await holder.pool.query("delete from profiles where id=any($1::text[])", [[owner, other]]);
    await holder.pool.end();
    holder.pool = null;
  });

  it("saves one engagement call and leaves the other engagement untouched", async () => {
    const auth = await loadAuthorizationForProfile((await getProfileById(owner))!);
    const before = (
      await sql().query("select last_touch_at from engagements where id=$1", [otherEngagementId])
    ).rows[0].last_touch_at;
    const key = randomUUID();
    const saved = await confirmSalesCall(auth, {
      engagementId,
      note: "Spoke with the buyer",
      outcome: "Asked for a revised scope",
      occurredAt: "2026-12-20T04:00:00.000Z",
      nextDate: "2026-12-28",
      idempotencyKey: key,
    });
    const replay = await confirmSalesCall(auth, {
      engagementId,
      note: "Spoke with the buyer",
      outcome: "Asked for a revised scope",
      occurredAt: "2026-12-20T04:00:00.000Z",
      nextDate: "2026-12-28",
      idempotencyKey: key,
    });
    expect(replay).toEqual(saved);
    expect(saved.actorId).toBe(owner);
    await expect(readSalesCallReceipt(auth, saved.receiptId)).resolves.toMatchObject({
      taskId: saved.taskId,
      nextDate: "2026-12-28",
      engagementId,
    });
    expect(
      (await sql().query("select last_touch_at from engagements where id=$1", [otherEngagementId]))
        .rows[0].last_touch_at,
    ).toEqual(before);
    expect(
      (
        await sql().query("select count(*)::int n from touchpoints where engagement_id=$1", [
          engagementId,
        ])
      ).rows[0].n,
    ).toBe(1);
  });

  it("logs a lead call without moving an engagement clock", async () => {
    const auth = await loadAuthorizationForProfile((await getProfileById(owner))!);
    const before = (
      await sql().query("select last_touch_at from engagements where id=$1", [engagementId])
    ).rows[0].last_touch_at;
    const saved = await confirmSalesCall(auth, {
      leadId,
      note: "Lead asked for pricing",
      occurredAt: "2026-12-21T04:00:00.000Z",
      nextDate: "2026-12-29",
      idempotencyKey: randomUUID(),
    });
    expect(saved.leadId).toBe(leadId);
    expect(saved.touchpointId).toBeNull();
    expect(
      (await sql().query("select last_touch_at from engagements where id=$1", [engagementId]))
        .rows[0].last_touch_at,
    ).toEqual(before);
    expect(
      (await sql().query("select lead_id from tasks where id=$1", [saved.taskId])).rows[0].lead_id,
    ).toBe(leadId);
  });

  it("rejects a call after the engagement is reassigned", async () => {
    const auth = await loadAuthorizationForProfile((await getProfileById(owner))!);
    await sql().query("update engagements set owner=$2 where id=$1", [otherEngagementId, other]);
    await expect(
      confirmSalesCall(auth, {
        engagementId: otherEngagementId,
        note: "Should not save",
        occurredAt: "2026-12-22T04:00:00.000Z",
        nextDate: "2026-12-30",
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toThrow(/limited to your engagement/);
    await sql().query("update engagements set owner=$2 where id=$1", [otherEngagementId, owner]);
  });

  it("rolls back the call when the follow-up task cannot be saved", async () => {
    const auth = await loadAuthorizationForProfile((await getProfileById(owner))!);
    await sql()
      .query(`create or replace function fail_call_task() returns trigger language plpgsql as $$
      begin raise exception 'task failed'; end; $$`);
    await sql().query(
      "create trigger fail_call_task before insert on tasks for each row execute function fail_call_task()",
    );
    try {
      await expect(
        confirmSalesCall(auth, {
          engagementId: otherEngagementId,
          note: "Rollback this call",
          occurredAt: "2026-12-22T04:00:00.000Z",
          nextDate: "2026-12-30",
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toThrow(/task failed/);
    } finally {
      await sql().query("drop trigger if exists fail_call_task on tasks");
      await sql().query("drop function if exists fail_call_task()");
    }
    expect(
      (
        await sql().query("select count(*)::int n from touchpoints where engagement_id=$1", [
          otherEngagementId,
        ])
      ).rows[0].n,
    ).toBe(0);
  });

  it("prepares a browser review and saves it only after confirmation", async () => {
    const input = {
      leadId,
      note: "Confirmed the budget",
      outcome: "Budget confirmed",
      occurredAt: "2026-12-22T04:00:00.000Z",
      nextDate: "2026-12-31",
    };
    const prepared = await prepareCallLog(owner, input);
    expect(prepared.saved).toBe(false);
    expect(prepared.review_url).toContain("/api/call-log-review?id=");
    await expect(prepareCallLog(owner, input)).resolves.toMatchObject({
      review_id: prepared.review_id,
    });
    const review = await reviewCallLog(owner, prepared.review_id);
    expect(review).toMatchObject({ fields: { leadId, nextDate: "2026-12-31" } });
    await expect(reviewCallLog(owner, prepared.review_id, "receipt")).rejects.toThrow();
    const [saved, again] = await Promise.all([
      reviewCallLog(owner, prepared.review_id, "save"),
      reviewCallLog(owner, prepared.review_id, "save"),
    ]);
    expect(saved).toMatchObject({ receipt: { leadId, nextDate: "2026-12-31", actorId: owner } });
    expect(again).toEqual(saved);
  });
});
