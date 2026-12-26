import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/server/db/neon.server";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-migrations";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import { getProfileById } from "@/server/repositories/profiles";
import { getSalesActionCentre } from "../briefing.server";
import { confirmSalesCall, readSalesCallReceipt } from "@/server/commands/call-log.server";
import { getBusinessDateKey } from "@/lib/business-date";

const holder = vi.hoisted(() => ({ pool: null as Pool | null }));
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

const owner = randomUUID();
const clientId = randomUUID();
const leadId = randomUUID();
const quoteId = randomUUID();
const dueSoon = randomUUID();
const later = randomUUID();
const called = randomUUID();
const untouched = randomUUID();
const productId = randomUUID();
const sql = () => holder.pool!;

async function actions() {
  const auth = await loadAuthorizationForProfile((await getProfileById(owner))!);
  const items = [];
  for (let page = 1; page < 8; page++) {
    const result = await getSalesActionCentre(auth, { view: "actions", page });
    items.push(...result.items);
    if (!result.next_page) break;
  }
  return items;
}

describe.runIf(Boolean(process.env.DATABASE_TEST_URL))("daily sales follow-up", () => {
  beforeAll(async () => {
    vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
    vi.stubEnv("CLIENTOPS_NATIVE_OPS", "true");
    vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "true");
    vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
    vi.stubEnv("VERCEL_PROJECT_ID", "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ");
    vi.stubEnv("VERCEL_ENV", "production");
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
      "insert into profiles(id,email,name,role,status) values($1,$2,'Daily owner','sales','active')",
      [owner, `${owner}@daily.invalid`],
    );
    await sql().query(
      "insert into clients(id,company_name,account_owner) values($1,'Daily client',$2)",
      [clientId, owner],
    );
    await sql().query(
      "insert into leads(id,company_name,assigned_to,status,updated_at) values($1,'Stale lead',$2,'qualified',now()-interval '9 days')",
      [leadId, owner],
    );
    await sql().query(
      `insert into quotes(id,number,client_id,created_by,status,currency,total_value,valid_until,line_items)
       values($1,'Q-DAILY',$2,$3,'sent','HKD',100,current_date+1,'[]'::jsonb)`,
      [quoteId, clientId, owner],
    );
    await sql().query(
      "insert into products(id,name,billing_type) values($1,'Daily product','retainer')",
      [productId],
    );
    for (const [id, days, touch] of [
      [dueSoon, 60, "now()"],
      [later, 61, "now()"],
      [called, 20, "now()-interval '2 days'"],
      [untouched, 25, "now()-interval '2 days'"],
    ] as const) {
      await sql().query(
        `insert into engagements(id,client_id,product_id,owner,billing_period,renewal_date,start_date,status,last_touch_at)
         values($1,$2,$3,$4,'monthly',current_date+$5::int,current_date-10,'active',${touch})`,
        [id, clientId, productId, owner, days],
      );
    }
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!holder.pool) return;
    await holder.pool.query("delete from tasks where assigned_to=$1", [owner]);
    await holder.pool.query("delete from touchpoints where logged_by=$1", [owner]);
    await holder.pool.query("delete from command_receipts where actor_id=$1", [owner]);
    await holder.pool.query("delete from engagements where owner=$1", [owner]);
    await holder.pool.query("delete from quotes where created_by=$1", [owner]);
    await holder.pool.query("delete from leads where assigned_to=$1", [owner]);
    await holder.pool.query("delete from clients where id=$1", [clientId]);
    await holder.pool.query("delete from products where id=$1", [productId]);
    await holder.pool.query("delete from profiles where id=$1", [owner]);
    await holder.pool.end();
    holder.pool = null;
  });

  it("prioritizes a stale lead, an expiring quote and a renewal on day 60", async () => {
    const items = await actions();
    const text = JSON.stringify(items);
    expect(text).toMatch(/stale lead/i);
    expect(items).toContainEqual(
      expect.objectContaining({
        kind: "quote",
        group: "my_actions",
        owner: "You",
        reason: "Quotation expires within 7 days",
      }),
    );
    expect(items.some((item) => item.reason === "Renewal within 60 days")).toBe(true);
    expect(
      items.some((item) => item.reason === "Renewal within 90 days" && item.due && item.due >= ""),
    ).toBe(true);
  });

  it("records one owner-confirmed call and dated task without touching another engagement", async () => {
    const auth = await loadAuthorizationForProfile((await getProfileById(owner))!);
    const idempotencyKey = randomUUID();
    const nextDate = getBusinessDateKey(new Date(Date.now() + 2 * 86_400_000));
    const before = (
      await sql().query("select last_touch_at from engagements where id=$1", [untouched])
    ).rows[0].last_touch_at;
    const saved = await confirmSalesCall(auth, {
      engagementId: called,
      note: "Spoke with the buyer",
      nextDate,
      idempotencyKey,
    });
    const replay = await confirmSalesCall(auth, {
      engagementId: called,
      note: "Spoke with the buyer",
      nextDate,
      idempotencyKey,
    });
    expect(replay).toEqual(saved);
    await expect(readSalesCallReceipt(auth, saved.receiptId)).resolves.toMatchObject({
      receiptId: saved.receiptId,
      taskId: saved.taskId,
      engagementId: called,
    });
    const task = (
      await sql().query("select assigned_to,due_date::text,status from tasks where id=$1", [
        saved.taskId,
      ])
    ).rows[0];
    expect(task).toEqual({ assigned_to: owner, due_date: nextDate, status: "open" });
    expect(
      (await sql().query("select last_touch_at from engagements where id=$1", [untouched])).rows[0]
        .last_touch_at,
    ).toEqual(before);
    expect(
      (
        await sql().query("select count(*)::int n from touchpoints where engagement_id=$1", [
          called,
        ])
      ).rows[0].n,
    ).toBe(1);
  });
});
