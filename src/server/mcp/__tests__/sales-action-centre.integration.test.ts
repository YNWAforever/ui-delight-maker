import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, types } from "pg";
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
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import type { SalesAction } from "@/lib/sales-actions";
import { AdminError } from "@/lib/admin/errors";
import type { Profile } from "@/lib/types";
import {
  loadAuthorizationForProfile,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import {
  confirmGuidedApprovalReview,
  prepareGuidedApprovalReview,
  type GuidedApprovalReviewResult,
} from "@/server/commands/guided-quote-approval.server";
import { saveBrief } from "@/server/commands/sales-brief.server";
import { saveSalesQuote } from "@/server/commands/sales-quote.server";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
import type { Queryable } from "@/server/db/neon.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import {
  canUseSalesActionCentre,
  getSalesActionCentre,
  getSalesGuide,
} from "@/server/native-ops/briefing.server";
import * as leadAccess from "../lead-draft-access.server";
import { handleMcpRequest, resetMcpRateLimitForTests } from "../protocol.server";

const connection = vi.hoisted(() => ({
  pool: null as Pool | null,
  count: undefined as { queries: number; transactions: number; approvals: number } | undefined,
  failTasks: false,
  snapshotAt: undefined as string | undefined,
  failEligibility: false,
  failExpiry: false,
  beforeLinkLock: undefined as ((db: Queryable) => Promise<void>) | undefined,
  charge: undefined as (() => void) | undefined,
}));
const pool = () => connection.pool!;
vi.mock("@/server/db/neon.server", () => ({
  query: async (sql: string, params: readonly unknown[] = [], db?: Queryable) =>
    (await (db ?? pool()).query(sql, [...params])).rows,
  queryOne: async (sql: string, params: readonly unknown[] = [], db?: Queryable) =>
    (await (db ?? pool()).query(sql, [...params])).rows[0] ?? null,
  transaction: async <T>(work: (db: Queryable) => Promise<T>) => {
    const client = await pool().connect();
    if (connection.count) connection.count.transactions++;
    try {
      await client.query("begin");
      const db: Queryable = {
        query<T>(sql: string, params?: readonly unknown[]) {
          if (
            connection.beforeLinkLock &&
            sql.includes("from callback_task_links where task_id=$1 or member_id=$2 for update")
          ) {
            const before = connection.beforeLinkLock;
            connection.beforeLinkLock = undefined;
            return before(db).then(() => (client as unknown as Queryable).query<T>(sql, params));
          }
          if (connection.snapshotAt && sql.includes("select timezone,now() as at from profiles"))
            return (client as unknown as Queryable).query<T>(
              sql.replace("now()", "$3::timestamptz"),
              [...(params ?? []), connection.snapshotAt],
            );
          if (connection.count) {
            connection.count.queries++;
            if (sql.includes("current_digest") && sql.includes("stored_digest")) {
              connection.count.approvals++;
            }
            connection.charge?.();
          }
          if (
            (connection.failTasks && sql.includes("select t.id,t.status,t.created_at created")) ||
            (connection.failExpiry && sql.includes("grant_row.expires_at<=now()")) ||
            (connection.failEligibility && sql.includes("from callback_task_links l"))
          ) {
            return (client as unknown as Queryable).query<T>(
              "select * from disposable_task_source_missing",
            );
          }
          return (client as unknown as Queryable).query<T>(sql, params);
        },
      };
      const result = await work(db);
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

const origin = "https://clientops-uat-20260930.vercel.app";
const clientId = "task3-actions-reader";
const actions = { view: "actions" } as const;
const guide = { view: "guide" } as const;
const name = "get_daily_sales_briefing";
let sales: RequestAuthorization;
let manager: string;

async function actor(role: "sales" | "manager" | "accounting", reportsTo?: string) {
  const id = "task3-actions-" + role + "-" + randomUUID();
  const { rows } = await pool().query<Profile>(
    "insert into profiles(id,email,name,role,status,timezone,manager_profile_id) values($1,$2,$1,$3,'active','Asia/Singapore',$4) returning *",
    [id, id + "@example.invalid", role, reportsTo],
  );
  return loadAuthorizationForProfile(rows[0]);
}

function enable(owner: string) {
  const issuer = "https://uat.neon.tech/clientops_uat/auth";
  for (const [key, value] of Object.entries({
    APP_BASE_URL: origin,
    VERCEL_PROJECT_ID: "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ",
    VERCEL_ENV: "production",
    CLIENTOPS_NATIVE_OPS: "true",
    CLIENTOPS_NATIVE_CUTOVER: "true",
    CLIENTOPS_MCP_OAUTH: "true",
    CLIENTOPS_SALES_ACTIONS: "true",
    CLIENTOPS_OPS_EXPLAIN: "false",
    CLIENTOPS_OPS_SIMULATE: "true",
    CLIENTOPS_SALES_PILOT: "true",
    CLIENTOPS_DEAL_FOLLOW_UP: "true",
    CLIENTOPS_QUOTATION_QUOTE_PILOT: "true",
    CLIENTOPS_GUIDED_QUOTE_DECISIONS: "true",
    CLIENTOPS_GUIDED_APPROVAL_SUBMISSION: "true",
    CLIENTOPS_GUIDED_QUOTE_REVIEWER: manager,
    CLIENTOPS_GUIDED_QUOTE_SIGNER: "ab".repeat(32),
    CLIENTOPS_LEAD_DRAFTS: "true",
    CLIENTOPS_LEAD_DRAFT_OWNER: owner,
    CLIENTOPS_LEAD_DRAFT_CLIENT: createHash("sha256").update(clientId).digest("hex"),
    CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
    CLIENTOPS_CALLBACK_ISSUER_PIN: issuer,
    CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
    CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
    NEON_AUTH_URL: issuer,
  }))
    vi.stubEnv(key, value);
}

async function requestMcp(method: "tools/call" | "tools/list", params: Record<string, unknown>) {
  const reply = await handleMcpRequest(
    new Request(origin + "/api/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer disposable-oauth", "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params,
      }),
    }),
    {
      resolveToken: async () => null,
      resolveOAuthToken: async () => ({
        authorization: sales,
        token: {
          credential: { kind: "oauth", clientId },
          profileId: sales.actor.profileId,
          tokenName: "Task 3 fixture",
          scopes: ["read"],
        },
      }),
    },
  );
  expect(reply.status).toBe(200);
  const payload = await reply.json();
  expect(payload.error).toBeUndefined();
  expect(payload.result.isError).not.toBe(true);
  return payload.result;
}

async function call(args: Record<string, unknown>, tool = name) {
  const result = await requestMcp("tools/call", { name: tool, arguments: args });
  return JSON.parse(result.content[0].text);
}

async function draft(label: string) {
  const owner = sales.actor.profileId;
  const {
    rows: [lead],
  } = await pool().query<{ id: string }>(
    "insert into leads(company_name,assigned_to,source,status) values($1,$2,'email','new') returning id",
    ["Disposable Task 3 " + label, owner],
  );
  const brief = await saveBrief(sales, {
    leadId: lead.id,
    version: 0,
    receiptId: randomUUID(),
    scope: {
      title: "Task 3 action quote",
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
          kind: "priced",
        },
      ],
    },
  });
  const {
    rows: [template],
  } = await pool().query<{ id: string }>(
    "select id from quote_templates where active and business_unit='fimmick' order by id limit 1",
  );
  const saved = await saveSalesQuote(sales, {
    briefId: brief.id,
    version: 1,
    templateId: template.id,
    prices: [{ rateId: null, unitPrice: 1100, discount: 10, reason: "Task 3 private exception" }],
    paymentTerms: "30 days",
    validUntil: "2099-10-01",
    overBudget: false,
    receiptId: randomUUID(),
  });
  await pool().query(
    "insert into sales_quote_reviewer_assignments(quote_id,owner_id,reviewer_id,reason) values($1,$2,$3,'Disposable Task 3 sample')",
    [saved.id, owner, manager],
  );
  return { ...saved, reference: refFor(owner, "quote:" + brief.id + ":routing") };
}

function review(result: GuidedApprovalReviewResult) {
  if (result.state !== "review") throw Error(result.message);
  return result.review;
}

async function prepare(id: string) {
  return review(await prepareGuidedApprovalReview(sales.actor.profileId, id));
}

async function measure<T extends { partial: boolean }>(read: () => Promise<T>) {
  const count = { queries: 0, transactions: 0, approvals: 0 };
  connection.count = count;
  try {
    const page = await read();
    expect(page.partial).toBe(false);
    return { page, ...count };
  } finally {
    connection.count = undefined;
  }
}

describe.runIf(Boolean(process.env.DATABASE_TEST_URL))("sales action centre", () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_TEST_URL!);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      throw new Error("Sales action centre fixtures require disposable loopback PostgreSQL");
    connection.pool = new Pool({
      connectionString: url.href,
      types: {
        getTypeParser: ((oid: number, format?: "text" | "binary") =>
          oid === 1700 ? Number : types.getTypeParser(oid, format)) as typeof types.getTypeParser,
      },
    });
    await runClientOpsMigrations(
      pool(),
      await Promise.all(
        CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
          path,
          sql: await readFile(path, "utf8"),
        })),
      ),
    );
  }, 60000);

  beforeEach(async () => {
    resetMcpRateLimitForTests();
    manager = (await actor("manager")).actor.profileId;
    sales = await actor("sales", manager);
    enable(sales.actor.profileId);
    vi.spyOn(leadAccess, "leadConsent").mockResolvedValue("a".repeat(64));
  });

  afterEach(() => {
    connection.failTasks = false;
    connection.snapshotAt = undefined;
    connection.failEligibility = false;
    connection.failExpiry = false;
    connection.beforeLinkLock = undefined;
    connection.charge = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    await connection.pool?.end();
  });

  async function callbackFixture(withContact = false, rawPhone?: string) {
    const account = randomUUID(),
      contact = randomUUID();
    const owner = sales.actor.profileId;
    const campaign = randomUUID(),
      session = randomUUID(),
      member = randomUUID(),
      task = randomUUID();
    const sql = (text: string, params: unknown[] = []) =>
      pool().query<Record<string, unknown>>(text, params);
    const reference = refFor(owner, "task:" + task);
    const read = (auth = sales) => getSalesActionCentre(auth, { ...actions, reference });

    const tasks: string[] = [];
    onTestFinished(async () => {
      await sql("delete from callback_contact_holds where member_id=$1", [member]);
      await sql("delete from callback_outcomes where task_id=any($1)", [tasks]);
      await sql("delete from callback_outcome_reviews where task_id=any($1)", [tasks]);
      await sql(
        "delete from command_receipts where actor_id=$1 and scope='campaign.callback.outcome'",
        [owner],
      );
      await sql("delete from callback_task_links where task_id=any($1)", [tasks]);
      await sql("delete from command_receipts where actor_id=$1 and idempotency_key=any($2)", [
        owner,
        tasks,
      ]);
      await sql("delete from tasks where id=any($1)", [tasks]);
      await sql("delete from campaign_participation where campaign_id=$1", [campaign]);
      await sql("delete from campaign_members where campaign_id=$1", [campaign]);
      if (withContact) await sql("delete from accounts where id=$1", [account]);
      await sql("delete from campaign_sessions where campaign_id=$1", [campaign]);
      await sql("delete from campaigns where id=$1", [campaign]);
      await sql("delete from campaign_pilot_access where profile_id=$1", [owner]);
    });
    await sql(
      "insert into campaigns(id,name,type,status,owner) values($1,'Lantern callback action','webinar','active',$2)",
      [campaign, owner],
    );
    await sql(
      "insert into campaign_pilot_access(profile_id,can_prepare,can_reconcile,expires_at) values($1,true,true,now()+interval '1 day') on conflict(profile_id) do update set can_prepare=true,can_reconcile=true,expires_at=now()+interval '1 day'",
      [owner],
    );
    await sql(
      "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$2,'Private rehearsal',now()-interval '3 hours',now()-interval '2 hours','Asia/Singapore')",
      [session, campaign],
    );
    vi.stubEnv("CLIENTOPS_CAMPAIGN_PILOT", "true");
    vi.stubEnv("CLIENTOPS_CALLBACK_PREVIEW", "true");
    vi.stubEnv("CLIENTOPS_CALLBACK_OUTCOMES", "true");

    const { linkHistoricalCallback } = await import("@/server/commands/campaign-callbacks.server");
    async function addCallback(task: string, member: string, link = true) {
      tasks.push(task);
      await sql(
        "insert into campaign_members(id,campaign_id,follow_up_owner,follow_up_status,raw_phone) values($1,$2,$3,'task_created',$4)",
        [member, campaign, owner, rawPhone],
      );
      await sql(
        "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation) values($1,$2,$3,'registered','attended',true)",
        [session, campaign, member],
      );
      await sql(
        "insert into tasks(id,title,description,assigned_to,due_date,status) values($1,'Consultation · Operator check · 12 Dec 2026','Pilot guest 1\\nCampaign member: '||$2::text,$3,'2026-12-14','open')",
        [task, member, owner],
      );

      if (withContact && tasks.length === 1) {
        await sql("insert into accounts(id,name,account_owner) values($1,'Callback account',$2)", [
          account,
          owner,
        ]);
        await sql(
          "insert into account_contacts(id,account_id,name,email,whatsapp) values($1,$2,'Guest','account@example.invalid','+852 5555 0101')",
          [contact, account],
        );
        await sql(
          "update campaign_members set account_id=$2,contact_id=$3,raw_email='raw@example.invalid',raw_phone='+852 5555 0102' where id=$1",
          [member, account, contact],
        );
        await sql(
          "insert into campaign_private_people(member_id,campaign_id,email) values($1,$2,'private@example.invalid')",
          [member, campaign],
        );
      }
      if (!link) return;
      if (tasks.length === 1) {
        const unlinked = await read();
        expect(unlinked.items).toHaveLength(1);
        expect(unlinked.items[0]).toMatchObject({ kind: "task", owner: "You" });
        expect(unlinked.items[0]).not.toHaveProperty("link");
      }
      expect(await linkHistoricalCallback(owner, task)).toMatchObject({ status: "linked" });
      await sql("update tasks set due_date='2099-12-14' where id=$1", [task]);
    }
    await addCallback(task, member);
    const linked = await read();
    expect(linked.items[0]).toMatchObject({
      kind: "task",
      group: "my_actions",
      next: "Ask Sasha to prepare the callback outcome for browser review.",
    });
    expect(linked.items[0]).not.toHaveProperty("link");

    const { listOutcomeTasks, prepareOutcome } =
      await import("@/server/commands/callback-outcomes.server");
    const choices = await listOutcomeTasks(owner);
    expect(choices.status).toBe("choose");
    if (!choices.items) throw Error("Missing choices");
    const choice = choices.items.find(
      (item: { due_date: string | null }) => item.due_date === "2099-12-14",
    );
    if (!choice) throw Error("Missing linked callback outcome choice");
    const prepared = await prepareOutcome(owner, {
      reference: choice.reference,
      details: {
        outcome: "call_later",
        summary: "Requested a follow-up after the consultation.",
        next_date: "2099-12-18",
      },
    });
    expect(prepared.status).toBe("awaiting_browser");

    const pending = await read();
    expect(pending.items[0].link).toEqual({
      label: "Record callback outcome",
      audience: "you",
      url: prepared.review_url,
    });

    const reviewId = new URL(prepared.review_url).searchParams.get("id")!;

    const expire = () =>
      sql(
        "update campaign_pilot_access set expires_at=now()-interval '1 minute' where profile_id=$1",
        [owner],
      );
    return {
      read,
      sql,
      owner,
      task,
      member,
      session,
      campaign,
      account,
      reviewId,
      expire,
      addCallback,
      choice,
      prepared,
    };
  }

  it.each(["email", "whatsapp"] as const)(
    "invalidates a callback review when its %s endpoint is replaced",
    async (channel) => {
      const { owner, task, member, sql, reviewId } = await callbackFixture(true);
      const { prepareOutcome, reviewOutcome } =
        await import("@/server/commands/callback-outcomes.server");
      await reviewOutcome(owner, reviewId, "cancel");
      const action_reference = refFor(owner, "task:" + task);
      const exact = () => call({ action_reference }, "list_my_callback_outcomes");
      const { reference } = await exact();
      const input = {
        reference,
        action_reference,
        details: { outcome: "stop_contact", channel, summary: "Stop this channel" },
      } as const;
      const prepared = await prepareOutcome(owner, input);
      const id = new URL(prepared.review_url).searchParams.get("id")!;
      const replace = (value: string) =>
        sql(
          `update account_contacts set ${channel}=$2 where id=(select contact_id from campaign_members where id=$1)`,
          [member, value],
        );
      await replace(channel === "email" ? " ACCOUNT@example.invalid " : "+852-5555-0101");
      expect((await reviewOutcome(owner, id)).kind).toBe("preview");
      await replace(channel === "email" ? "replacement@example.invalid" : "+852 5555 0109");
      expect.soft((await exact()).status).toBe("check_required");
      await expect(reviewOutcome(owner, id, "save")).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(
        (
          await sql(
            `select state,receipt_id,
        (select count(*)::int from callback_outcomes where review_id=$1) outcomes,
        (select count(*)::int from callback_contact_holds where review_id=$1) holds
        from callback_outcome_reviews where id=$1`,
            [id],
          )
        ).rows,
      ).toEqual([{ state: "pending", receipt_id: null, outcomes: 0, holds: 0 }]);
      await reviewOutcome(owner, id, "cancel");
      const refreshed = await exact();
      expect(refreshed.status).toBe("ready");
      expect(refreshed.reference).not.toBe(reference);
      await expect(prepareOutcome(owner, input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    },
  );

  it("protects the callback endpoint while the hold writer resolves it", async () => {
    const { owner, member, sql, choice, reviewId } = await callbackFixture(true);
    const { prepareOutcome, reviewOutcome } =
      await import("@/server/commands/callback-outcomes.server");
    const prepared = await prepareOutcome(owner, {
      reference: choice.reference,
      details: { outcome: "stop_contact", channel: "email", summary: "Stop emails" },
    });
    const id = new URL(prepared.review_url).searchParams.get("id")!;
    expect(id).not.toBe(reviewId);
    expect(
      (await sql("select state,sealed from callback_outcome_reviews where id=$1", [reviewId])).rows,
    ).toEqual([{ state: "superseded", sealed: null }]);
    const holds = await import("@/server/commands/callback-holds.server");
    const write = holds.holdContact;
    let blocked: unknown;
    vi.spyOn(holds, "holdContact").mockImplementationOnce(async (...args) => {
      const other = await pool().connect();
      try {
        await other.query("begin");
        await other.query("set local lock_timeout='150ms'");
        await other
          .query(
            "update account_contacts set email='replacement@example.invalid' where id=(select contact_id from campaign_members where id=$1)",
            [member],
          )
          .catch((error) => {
            blocked = error;
          });
      } finally {
        await other.query("rollback");
        other.release();
      }
      await write(...args);
    });
    expect((await reviewOutcome(owner, id, "save")).kind).toBe("saved");
    expect(blocked).toMatchObject({ code: "55P03" });
    expect(
      (
        await sql("select channel,endpoint_digest from callback_contact_holds where review_id=$1", [
          id,
        ])
      ).rows,
    ).toEqual([
      {
        channel: "email",
        endpoint_digest: createHash("sha256").update("account@example.invalid").digest("hex"),
      },
    ]);
  });

  async function waitForLockWaiter(db: { query(sql: string): Promise<{ rows: unknown[] }> }) {
    await vi.waitFor(
      async () => {
        const { rows } = await db.query(
          "select 1 from pg_locks where not granted and transactionid=pg_current_xact_id()::text::xid",
        );
        expect(rows).toHaveLength(1);
      },
      { timeout: 5000, interval: 20 },
    );
  }

  it.each([
    "reassignment",
    "contact",
    "cancellation",
    "expiry",
    "changed deadline",
    "first WhatsApp fallback",
  ] as const)(
    "refuses stale standalone callback replacement across two connections after %s",
    async (change) => {
      const phone = change === "first WhatsApp fallback" ? "test-" + randomUUID() : undefined;
      const { owner, task, member, reviewId, choice, sql } = await callbackFixture(!phone, phone);
      const { prepareOutcome } = await import("@/server/commands/callback-outcomes.server");
      const other = await pool().connect();
      const readReviews =
        "select id,state,sealed,expires_at::text,receipt_id from callback_outcome_reviews where task_id=$1";
      try {
        await other.query("begin");
        // The resolver still sees the old committed evidence. Even the old, unlocked
        // implementation must wait at supersession, so both paths cross the same commit.
        await other.query("select id from callback_outcome_reviews where id=$1 for update", [
          reviewId,
        ]);
        switch (change) {
          case "reassignment":
            await other.query("update tasks set assigned_to=$2 where id=$1", [task, manager]);
            break;
          case "contact":
            await other.query(
              "update account_contacts set email='changed@example.invalid' where id=(select contact_id from campaign_members where id=$1)",
              [member],
            );
            break;
          case "cancellation":
            await other.query("select id from tasks where id=$1 for update", [task]);
            await other.query(
              "update callback_outcome_reviews set state='cancelled',sealed=null where id=$1",
              [reviewId],
            );
            break;
          case "expiry":
            await other.query(
              "update callback_outcome_reviews set expires_at=clock_timestamp() where id=$1",
              [reviewId],
            );
            break;
          case "changed deadline":
            await other.query(
              "update callback_outcome_reviews set expires_at=expires_at+interval '1 minute' where id=$1",
              [reviewId],
            );
            break;
        }
        const {
          rows: [expected],
        } = await other.query(readReviews, [task]);
        const attempt = Promise.allSettled([
          prepareOutcome(owner, {
            reference: choice.reference,
            details: { outcome: "not_interested", summary: "No follow-up" },
          }),
        ]);
        await waitForLockWaiter(other);
        if (phone) {
          // Only the review is locked by this connection. Insert the first permission
          // after preparation has read the endpoint and is blocked on that review.
          await other.query(
            "insert into campaign_channel_permissions(endpoint,channel,purpose,permitted,source) values($1,'whatsapp','outreach',true,'test')",
            [phone],
          );
        }
        await other.query("commit");
        const [result] = await attempt;
        expect.soft(result.status).toBe("rejected");
        if (result.status === "rejected")
          expect(result.reason).toMatchObject({ code: "FORBIDDEN" });
        expect(
          (
            await sql(
              "select id from command_receipts where actor_id=$1 and scope='campaign.callback.outcome'",
              [owner],
            )
          ).rows,
        ).toEqual([]);
        const { rows } = await sql(readReviews, [task]);
        expect(rows).toHaveLength(1);
        expect(rows[0].sealed === expected.sealed).toBe(true);
        expect(rows[0]).toMatchObject({
          id: reviewId,
          state: expected.state,
          expires_at: expected.expires_at,
          receipt_id: null,
        });
      } catch (error) {
        await other.query("rollback");
        throw error;
      } finally {
        other.release();
        if (phone)
          await sql(
            "delete from campaign_channel_permissions where endpoint=$1 and source='test'",
            [phone],
          );
      }
    },
  );

  it.each(["guided", "standalone"] as const)(
    "serializes historical replay with %s callback preparation on two connections",
    async (mode) => {
      const { owner, task, sql, reviewId, choice } = await callbackFixture();
      const { prepareOutcome, reviewOutcome } =
        await import("@/server/commands/callback-outcomes.server");
      const { linkHistoricalCallback } =
        await import("@/server/commands/campaign-callbacks.server");
      await reviewOutcome(owner, reviewId, "cancel");
      const prior = await linkHistoricalCallback(owner, task);
      expect(prior.status).toBe("linked");
      let start!: () => void;
      const ready = new Promise<void>((resolve) => {
        start = resolve;
      });
      // Historical linking holds task and member. Don't request the link until
      // PostgreSQL confirms that preparation is waiting on this transaction.
      connection.beforeLinkLock = async (db) => {
        start();
        await waitForLockWaiter(db);
      };
      const [replayed, prepared] = await Promise.allSettled([
        linkHistoricalCallback(owner, task).finally(start),
        ready.then(() =>
          prepareOutcome(owner, {
            ...(mode === "guided" && { action_reference: refFor(owner, "task:" + task) }),
            reference: choice.reference,
            details: { outcome: "not_interested", summary: "No follow-up" },
          }),
        ),
      ]);
      if (replayed.status === "rejected") throw replayed.reason;
      if (prepared.status === "rejected") throw prepared.reason;
      expect(connection.beforeLinkLock).toBeUndefined();
      expect(replayed.value).toEqual(prior);
      expect(prepared.value.status).toBe("awaiting_browser");
      expect(
        (
          await sql(
            "select id from callback_outcome_reviews where task_id=$1 and state='pending'",
            [task],
          )
        ).rows,
      ).toHaveLength(1);
    },
    15000,
  );

  it.each(["email", "whatsapp"] as const)(
    "checks unlinked callback guidance before linking and honors an account-only %s hold",
    async (channel) => {
      const { owner, task, member, reviewId, addCallback, sql } = await callbackFixture(true);
      const { holdContact } = await import("@/server/commands/callback-holds.server");
      const { transaction } = await import("@/server/db/neon.server");
      const { linkHistoricalCallback } =
        await import("@/server/commands/campaign-callbacks.server");
      const historical = randomUUID(),
        guest = randomUUID();
      await addCallback(historical, guest, false);
      await sql(
        `update campaign_members m set account_id=source.account_id,contact_id=source.contact_id,
         raw_email='other-raw@example.invalid',raw_phone='+852 5555 0199'
         from campaign_members source where m.id=$1 and source.id=$2`,
        [guest, member],
      );
      await sql(
        "insert into campaign_private_people(member_id,campaign_id,email) select id,campaign_id,'other-private@example.invalid' from campaign_members where id=$1",
        [guest],
      );
      const [ordinary] = await guideTasks(1);
      const read = async (id: string) => {
        const page = await call({ ...actions, reference: refFor(owner, "task:" + id) });
        expect(page).toMatchObject({ partial: false, items: [{ kind: "task" }] });
        expect(page.items[0]).not.toHaveProperty("link");
        expect(JSON.stringify(page)).not.toMatch(/example\.invalid|5555 01|[a-f0-9]{64}/);
        return page.items[0].next;
      };
      const check = "Refresh the task and review its details with an authorized person.";
      const restricted = "Contact restricted. Review this task with an authorized person.";
      expect.soft(await read(historical)).toBe(check);
      await transaction((db) => holdContact(db, reviewId, member, channel));
      expect(
        (await sql("select channel from callback_contact_holds where review_id=$1", [reviewId]))
          .rows,
      ).toEqual([{ channel }]);
      expect(await read(task)).toBe(restricted);
      expect.soft(await read(historical)).toBe(restricted);
      expect(await read(ordinary)).toBe(
        "Review the task and record the outcome after completing it.",
      );
      await sql(
        "update account_contacts set active=false where id=(select contact_id from campaign_members where id=$1)",
        [guest],
      );
      expect.soft(await read(historical)).toBe(check);
      await sql(
        "update account_contacts set active=true where id=(select contact_id from campaign_members where id=$1)",
        [guest],
      );
      expect((await linkHistoricalCallback(owner, historical)).status).toBe("linked");
      expect(await read(historical)).toBe(restricted);
    },
  );

  it("withholds a callback until its first historical link commits", async () => {
    const { owner, addCallback } = await callbackFixture();
    const task = randomUUID();
    await addCallback(task, randomUUID(), false);
    const { linkHistoricalCallback } = await import("@/server/commands/campaign-callbacks.server");
    const exact = () =>
      call({ action_reference: refFor(owner, "task:" + task) }, "list_my_callback_outcomes");
    const receipts = await import("@/server/commands/receipts.server");
    const complete = receipts.completeCommandReceipt;
    let during: string | undefined;
    vi.spyOn(receipts, "completeCommandReceipt").mockImplementationOnce(async (...args) => {
      await complete(...args);
      // The link has been inserted, but a second connection cannot see it yet.
      during = (await exact()).status;
    });
    expect((await linkHistoricalCallback(owner, task)).status).toBe("linked");
    expect(during).toBe("unavailable");
    expect((await exact()).status).toBe("ready");
  });

  it("rolls back a callback hold if a new fallback permission appears during save", async () => {
    const { owner, member, task, reviewId, sql } = await callbackFixture();
    const { prepareOutcome, reviewOutcome } =
      await import("@/server/commands/callback-outcomes.server");
    await reviewOutcome(owner, reviewId, "cancel");
    const phone = "test-" + randomUUID();
    await sql("update campaign_members set raw_phone=$2 where id=$1", [member, phone]);
    const action_reference = refFor(owner, "task:" + task);
    const { reference } = await call({ action_reference }, "list_my_callback_outcomes");
    const prepared = await prepareOutcome(owner, {
      reference,
      action_reference,
      details: { outcome: "stop_contact", channel: "whatsapp", summary: "Stop messaging" },
    });
    const id = new URL(prepared.review_url).searchParams.get("id")!;
    const holds = await import("@/server/commands/callback-holds.server");
    const write = holds.holdContact;
    vi.spyOn(holds, "holdContact").mockImplementationOnce(async (...args) => {
      await sql(
        "insert into campaign_channel_permissions(endpoint,channel,purpose,permitted,source) values($1,'whatsapp','outreach',true,'test')",
        [phone],
      );
      await write(...args);
    });
    try {
      await expect(reviewOutcome(owner, id, "save")).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(
        (await sql("select channel from callback_contact_holds where review_id=$1", [id])).rows,
      ).toEqual([]);
      expect(
        (await sql("select state,receipt_id from callback_outcome_reviews where id=$1", [id])).rows,
      ).toEqual([{ state: "pending", receipt_id: null }]);
    } finally {
      await sql("delete from campaign_channel_permissions where endpoint=$1 and source='test'", [
        phone,
      ]);
    }
  });

  it("rolls back every callback effect if the locked grant expires during save", async () => {
    const { sql, owner, task, member, choice } = await callbackFixture();
    const { prepareOutcome, reviewOutcome } =
      await import("@/server/commands/callback-outcomes.server");
    const prepared = await prepareOutcome(owner, {
      reference: choice.reference,
      details: { outcome: "stop_contact", summary: "Stop future contact." },
    });
    const id = new URL(prepared.review_url).searchParams.get("id")!;
    const effects = async () =>
      (
        await sql(
          `select t.status,t.due_date::text due,m.follow_up_status,r.state,r.sealed is not null sealed,r.receipt_id,
        (select count(*)::int from callback_outcomes where task_id=t.id) outcomes,
        (select count(*)::int from callback_contact_holds where member_id=m.id) holds,
        (select count(*)::int from command_receipts where actor_id=r.actor_id and scope='campaign.callback.outcome') receipts,
        (select revision from callback_hold_epoch where singleton) revision
       from callback_outcome_reviews r join tasks t on t.id=r.task_id
       join callback_task_links l on l.task_id=t.id join campaign_members m on m.id=l.member_id
       where r.id=$1 and t.id=$2 and m.id=$3`,
          [id, task, member],
        )
      ).rows[0];
    const before = await effects();
    expect(before).toMatchObject({
      state: "pending",
      sealed: true,
      receipts: 0,
      outcomes: 0,
      holds: 0,
    });
    const receipts = await import("@/server/commands/receipts.server");
    const complete = receipts.completeCommandReceipt;
    let revocationError: unknown;
    let reachedBoundary = false;
    vi.spyOn(receipts, "completeCommandReceipt").mockImplementationOnce(
      async (db, ticket, result) => {
        await complete(db, ticket, result);
        // A second connection must be unable to change the grant while the
        // task, member, hold, outcome and completed receipt are still uncommitted.
        const other = await pool().connect();
        try {
          await other.query("begin");
          await other.query("set local lock_timeout='100ms'");
          await other
            .query("update campaign_pilot_access set can_reconcile=false where profile_id=$1", [
              owner,
            ])
            .catch((error) => {
              revocationError = error;
            });
        } finally {
          await other.query("rollback");
          other.release();
        }
        await db.query(
          "select pg_sleep(greatest(0,extract(epoch from expires_at-clock_timestamp()))+0.05) from campaign_pilot_access where profile_id=$1",
          [owner],
        );
        reachedBoundary = true;
      },
    );
    await sql(
      "update campaign_pilot_access set expires_at=clock_timestamp()+interval '2 seconds' where profile_id=$1",
      [owner],
    );
    await expect(reviewOutcome(owner, id, "save")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(reachedBoundary).toBe(true);
    expect(revocationError).toMatchObject({ code: "55P03" });
    expect(await effects()).toEqual(before);
  }, 15000);

  it.each(["email", "whatsapp"] as const)(
    "honors a historical callback's account-contact %s hold before and after expiry",
    async (channel) => {
      const { sql, owner, member, reviewId, read, expire, choice } = await callbackFixture(true);
      const { holdContact } = await import("@/server/commands/callback-holds.server");
      const { listOutcomeTasks, prepareOutcome, reviewOutcome } =
        await import("@/server/commands/callback-outcomes.server");
      const { transaction } = await import("@/server/db/neon.server");
      await transaction((db) => holdContact(db, reviewId, member, channel));
      expect(
        (await sql("select channel from callback_contact_holds where member_id=$1", [member])).rows,
      ).toEqual([{ channel }]);
      const checkRestriction = async () => {
        const page = await read();
        expect(page.partial).toBe(false);
        expect.soft(page.items[0].next).toMatch(/contact restricted/i);
        expect.soft(page.items[0].next).not.toMatch(/prepare|renew/i);
        expect(page.items[0].link).toBeUndefined();
      };
      await checkRestriction();
      expect.soft((await listOutcomeTasks(owner)).items).toHaveLength(0);
      await expect(reviewOutcome(owner, reviewId, "save")).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(
        prepareOutcome(owner, {
          reference: choice.reference,
          details: { outcome: "not_interested", summary: "No further contact." },
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expire();
      await checkRestriction();
    },
  );

  it("keeps the upcoming callback visible without the outcome button when campaign access expires", async () => {
    const { read, expire, owner, reviewId, choice } = await callbackFixture();
    await expire();
    const expired = await read();
    expect(expired.items[0].next).toBe(
      "Campaign access expired. Ask your UAT administrator to renew it before recording the outcome.",
    );
    expect(expired.items[0].link).toBeUndefined();
    expect(expired.partial).toBe(false);
    const { listOutcomeTasks, prepareOutcome, reviewOutcome } =
      await import("@/server/commands/callback-outcomes.server");
    expect((await listOutcomeTasks(owner)).items).toEqual([]);
    await expect(
      prepareOutcome(owner, {
        reference: choice.reference,
        details: { outcome: "no_answer", summary: "No reply", next_date: "2099-12-18" },
      }),
    ).rejects.toThrow();
    await expect(reviewOutcome(owner, reviewId, "save")).rejects.toThrow();
  });

  it("gives callback contact restrictions priority over expiry and hides reassigned work", async () => {
    const { read, expire, sql, reviewId, member, owner, task } = await callbackFixture();
    const exact = () =>
      call({ action_reference: refFor(owner, "task:" + task) }, "list_my_callback_outcomes");
    await sql(
      "insert into callback_contact_holds(review_id,member_id,channel,endpoint_digest) values($1,$2,'member','')",
      [reviewId, member],
    );

    await expire();
    const held = await read();
    expect(held.items[0].next).toMatch(/contact restricted/i);
    expect(held.items[0].next).not.toMatch(/prepare|renew/i);
    expect(held.items[0].link).toBeUndefined();
    expect(await exact()).toEqual({ status: "restricted", next: held.items[0].next });
    const other = await actor("sales", manager);
    expect((await read(other)).items).toEqual([]);
    await sql("update campaign_members set follow_up_owner=$2 where id=$1", [
      member,
      other.actor.profileId,
    ]);
    expect((await read()).items).toEqual([]);
    expect(await exact()).toEqual({ status: "unavailable", next: expect.any(String) });
  });

  it("checks callback holds on fallback email before preparation and review", async () => {
    const { sql, reviewId, member, owner, read } = await callbackFixture();
    await sql("update campaign_members set raw_email='guest@example.invalid' where id=$1", [
      member,
    ]);
    await sql(
      "insert into callback_contact_holds(review_id,member_id,channel,endpoint_digest) values($1,$2,'email',encode(sha256(convert_to(campaign_endpoint('email','guest@example.invalid'),'UTF8')),'hex'))",
      [reviewId, member],
    );
    const { listOutcomeTasks, reviewOutcome } =
      await import("@/server/commands/callback-outcomes.server");
    expect((await read()).items[0].next).toMatch(/contact restricted/i);
    expect((await listOutcomeTasks(owner)).items).toEqual([]);
    await expect(reviewOutcome(owner, reviewId)).rejects.toThrow();
  });

  it.each(["ready", "review"] as const)(
    "hides a callback with a denied member account across every surface (%s)",
    async (initial) => {
      const { owner, account, task, choice, sql, reviewId, read } = await callbackFixture(true);
      const { prepareOutcome, reviewOutcome } =
        await import("@/server/commands/callback-outcomes.server");
      const action_reference = refFor(owner, "task:" + task);
      const lookup = (reference: string) =>
        call({ action_reference: reference }, "list_my_callback_outcomes");
      if (initial === "ready") await reviewOutcome(owner, reviewId, "cancel");
      expect((await lookup(action_reference)).status).toBe(initial);

      await sql(
        `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
         values($1,'accounts.view','deny','account',$2,'Disposable callback account denial',$3)`,
        [owner, account, manager],
      );
      sales = await loadAuthorizationForProfile(sales.session.profile);
      expect(await read()).toMatchObject({ partial: false, items: [] });
      expect(await call(guide)).toMatchObject({ status: "ok", items: [] });
      const hidden = await lookup(action_reference);
      expect(hidden.status).toBe("unavailable");
      expect(hidden).toEqual(await lookup(refFor(owner, "task:" + randomUUID())));
      expect(await call({}, "list_my_callback_outcomes")).toEqual({ status: "choose", items: [] });
      const input = {
        reference: choice.reference,
        details: { outcome: "not_interested" as const, summary: "No follow-up" },
      };
      for (const args of [input, { ...input, action_reference }])
        await expect(prepareOutcome(owner, args)).rejects.toMatchObject({ code: "FORBIDDEN" });
      if (initial === "review") {
        await expect(reviewOutcome(owner, reviewId)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(reviewOutcome(owner, reviewId, "save")).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }
      expect(
        (await sql("select id,state from callback_outcome_reviews where task_id=$1", [task])).rows,
      ).toEqual([{ id: reviewId, state: initial === "review" ? "pending" : "cancelled" }]);
    },
  );

  it("hides a callback attached to another owner's lead or a denied lead from exact lookup and review", async () => {
    const { owner, task, sql, read, reviewId } = await callbackFixture();
    const other = await actor("sales", manager);
    const {
      rows: [lead],
    } = await sql(
      "insert into leads(company_name,assigned_to,source,status) values('Other lead',$1,'email','new') returning id",
      [other.actor.profileId],
    );
    await sql("update tasks set lead_id=$2 where id=$1", [task, lead.id]);
    const lookup = () =>
      call({ action_reference: refFor(owner, "task:" + task) }, "list_my_callback_outcomes");
    expect(await read()).toMatchObject({ partial: false, items: [] });
    expect((await lookup()).status).toBe("unavailable");

    await sql("update leads set assigned_to=$2 where id=$1", [lead.id, owner]);
    expect((await lookup()).status).toBe("review");
    await sql(
      `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
       values($1,'leads.view','deny','lead',$2,'Disposable callback lead denial',$3)`,
      [owner, lead.id, manager],
    );
    sales = await loadAuthorizationForProfile(sales.session.profile);
    expect(await read()).toMatchObject({ partial: false, items: [] });
    expect((await lookup()).status).toBe("unavailable");
    const { reviewOutcome } = await import("@/server/commands/callback-outcomes.server");
    await expect(reviewOutcome(owner, reviewId, "save")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("withholds a callback for a hidden session", async () => {
    const { owner, session, read } = await callbackFixture();
    const hidden = await read({
      ...sales,
      overrides: [
        {
          profileId: owner,
          capability: "campaigns.view",
          effect: "deny",
          resourceType: "campaign_session",
          resourceId: session,
          departmentId: null,
          teamId: null,
          expiresAt: null,
          revokedAt: null,
        },
      ],
    });
    expect(hidden.partial).toBe(false);
    expect(hidden.items).toEqual([]);
  });

  it("keeps a callback without a review visible on expiry", async () => {
    const { sql, task, expire, read, choice } = await callbackFixture();
    await sql("delete from callback_outcome_reviews where task_id=$1", [task]);
    const { readCallbackAvailability } =
      await import("@/server/commands/callback-eligibility.server");
    const { transaction } = await import("@/server/db/neon.server");
    const missing = randomUUID();
    const states = await transaction(async (db) => {
      await db.query("set transaction isolation level repeatable read, read only");
      return readCallbackAvailability(sales, db, [task, missing]);
    });
    expect(states.get(task)).toEqual({ status: "ready", reference: choice.reference });
    expect(states.get(missing)).toEqual({ status: "unavailable" });
    await expire();
    expect((await read()).items[0].next).toMatch(/campaign access expired/i);
  });

  it("refuses a callback review that expires during guided preparation", async () => {
    const { owner, task, choice, sql, reviewId } = await callbackFixture();
    const { prepareOutcome } = await import("@/server/commands/callback-outcomes.server");
    const eligibility = await import("@/server/commands/callback-eligibility.server");
    const linked = eligibility.linked;
    let reachedBoundary = false;
    vi.spyOn(eligibility, "linked").mockImplementationOnce(async (...args) => {
      const rows = await linked(...args);
      // Simulate a deadline crossing after the evidence read, before returning the link.
      await sql("update callback_outcome_reviews set expires_at=clock_timestamp() where id=$1", [
        reviewId,
      ]);
      reachedBoundary = true;
      return rows;
    });
    await expect(
      prepareOutcome(owner, {
        action_reference: refFor(owner, "task:" + task),
        reference: choice.reference,
        details: {
          outcome: "call_later",
          summary: "Requested a follow-up after the consultation.",
          next_date: "2099-12-18",
        },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(reachedBoundary).toBe(true);
    expect(
      (await sql("select id,state from callback_outcome_reviews where task_id=$1", [task])).rows,
    ).toEqual([{ id: reviewId, state: "pending" }]);
  });

  it("caps callback review instructions at the earlier deadline", async () => {
    const { read, sql, owner, prepared } = await callbackFixture();
    expect((await read()).items[0].next).toContain(new Date(prepared.expires_at!).toISOString());
    const {
      rows: [grant],
    } = await sql(
      "update campaign_pilot_access set expires_at=now()+interval '10 minutes' where profile_id=$1 returning expires_at",
      [owner],
    );
    expect((await read()).items[0].next).toContain((grant.expires_at as Date).toISOString());
  });

  it.each([
    "consent",
    "stamp",
    "sealed",
    "receipt",
    "participation",
    "permission",
    "disabled",
    "grant",
    "deadline",
  ])("withholds stale callback actions for %s", async (reason) => {
    const { read, sql, task, member, owner, reviewId } = await callbackFixture();
    switch (reason) {
      case "consent":
        vi.mocked(leadAccess.leadConsent).mockResolvedValue("b".repeat(64));
        break;
      case "stamp":
        await sql("update tasks set status='in_progress' where id=$1", [task]);
        break;
      case "sealed":
        await sql("update callback_outcome_reviews set sealed='invalid' where id=$1", [reviewId]);
        break;
      case "receipt":
        await sql(
          "update command_receipts set result='{}' where actor_id=$1 and idempotency_key=$2",
          [owner, task],
        );
        break;
      case "participation":
        await sql("update campaign_participation set unresolved=true where member_id=$1", [member]);
        break;
      case "permission":
        sales = {
          ...sales,
          overrides: [
            {
              profileId: owner,
              capability: "tasks.update",
              effect: "deny",
              resourceType: "campaign_member",
              resourceId: member,
              departmentId: null,
              teamId: null,
              expiresAt: null,
              revokedAt: null,
            },
          ],
        };
        break;
      case "disabled":
        vi.stubEnv("CLIENTOPS_CALLBACK_OUTCOMES", "false");
        break;
      case "grant":
        await sql("update campaign_pilot_access set can_reconcile=false where profile_id=$1", [
          owner,
        ]);
        break;
      case "deadline":
        await sql("update callback_outcome_reviews set expires_at=now() where id=$1", [reviewId]);
        break;
    }
    const blocked = await read();
    expect(blocked.partial).toBe(false);
    expect(blocked.items[0].link).toBeUndefined();
    expect(blocked.items[0].next).not.toMatch(/prepare|renew/i);
    expect(blocked.items[0].next).toMatch(/review|refresh/i);
    if (reason !== "permission" && reason !== "disabled") {
      const exact = await call(
        { action_reference: refFor(owner, "task:" + task) },
        "list_my_callback_outcomes",
      );
      expect(exact).toEqual({
        status: "check_required",
        next: expect.stringMatching(/review|refresh/i),
      });
    }
  });

  it("withholds callback selection and preparation when a pending review has stale consent", async () => {
    const { owner, choice, reviewId, sql } = await callbackFixture();
    const { listOutcomeTasks, prepareOutcome } =
      await import("@/server/commands/callback-outcomes.server");
    await sql("update callback_outcome_reviews set consent_digest=repeat('b',64) where id=$1", [
      reviewId,
    ]);
    expect((await listOutcomeTasks(owner)).items).toEqual([]);
    await expect(
      prepareOutcome(owner, {
        reference: choice.reference,
        details: { outcome: "not_interested", summary: "No further follow-up" },
      }),
    ).rejects.toThrow();
  });

  it("reports a failed callback eligibility query as a partial tasks source", async () => {
    const { read } = await callbackFixture();
    connection.failEligibility = true;
    const failed = await read();
    expect(failed.unavailable_sources).toContain("tasks");
    expect(failed.partial).toBe(true);
    expect(failed.items).toEqual([]);
  });

  it("finds task 51 and reuses its existing review across simultaneous callback preparations", async () => {
    const { addCallback, sql, owner, task, expire } = await callbackFixture();
    const ids = Array.from({ length: 50 }, () => randomUUID()).sort();
    for (const id of ids) await addCallback(id, randomUUID());
    // The first fixture task already has a review. The other 50 share a title and due date.
    await sql("update tasks set due_date='2099-12-15' where id=any($1)", [ids]);
    const selected = ids[49],
      sibling = ids[48];
    const tool = "list_my_callback_outcomes";
    const action_reference = refFor(owner, "task:" + selected);
    const other = refFor(owner, "task:" + sibling);
    const list = await call({}, tool);
    expect(list.items).toHaveLength(50);
    const exact = await call({ action_reference }, tool);
    expect(exact).toMatchObject({
      status: "ready",
      reference: expect.stringMatching(/^[a-f0-9]{64}$/),
      next: expect.any(String),
    });
    expect(JSON.stringify(exact)).not.toContain(selected);
    expect(list.items).not.toContainEqual(expect.objectContaining({ reference: exact.reference }));
    const { prepareOutcome, reviewOutcome } =
      await import("@/server/commands/callback-outcomes.server");
    const details = {
      outcome: "call_later",
      next_date: "2099-12-20",
      summary: "Requested another call",
    } as const;
    const args = { action_reference, reference: exact.reference, details };
    const rows = async () =>
      (await sql("select task_id,state from callback_outcome_reviews where task_id=any($1)", [ids]))
        .rows;
    await expect(prepareOutcome(owner, { ...args, action_reference: other })).rejects.toThrow();
    await expect(
      prepareOutcome(owner, { ...args, details: { ...details, next_date: "2000-01-01" } }),
    ).rejects.toThrow();
    expect(await rows()).toEqual([]);
    const prepare = "prepare_callback_outcome";
    const [prepared, retry] = await Promise.all([call(args, prepare), call(args, prepare)]);
    expect(prepared.status).toBe("awaiting_browser");
    expect(retry).toEqual(prepared);
    const rechecked = await call({ action_reference }, tool);
    expect(rechecked).toMatchObject({
      status: "review",
      review_url: prepared.review_url,
      expires_at: prepared.expires_at,
    });
    expect(rechecked).not.toHaveProperty("reference");
    const conflict = await call(
      { ...args, details: { ...details, summary: "Different facts" } },
      prepare,
    );
    expect(conflict).toMatchObject({
      status: "review",
      review_url: prepared.review_url,
      next: expect.stringMatching(/cancel/i),
    });
    expect(await rows()).toEqual([{ task_id: selected, state: "pending" }]);
    // Invalid evidence on an earlier row must not crowd out the last valid choice.
    await sql(
      "update campaign_participation set consultation=false where member_id=(select member_id from callback_task_links where task_id=$1)",
      [task],
    );
    const refreshed = await call({}, tool);
    expect(refreshed.items).toHaveLength(50);
    expect(refreshed.items).toContainEqual(expect.objectContaining({ reference: exact.reference }));
    const review_id = new URL(prepared.review_url).searchParams.get("id")!;
    const saved = await reviewOutcome(owner, review_id, "save");
    if (saved.kind !== "saved") throw Error("Missing callback receipt");
    const proof = { review_id, receipt: saved.receipt };
    expect(await call({ ...proof, action_reference: other }, tool)).toMatchObject({
      status: "unavailable",
    });
    expect(await call({ ...proof, action_reference }, tool)).toMatchObject({
      status: "saved",
      version: 1,
    });
    const fresh = await call({ action_reference }, tool);
    await expire();
    expect(await call({ action_reference }, tool)).toMatchObject({
      status: "access_expired",
      next: expect.stringMatching(/renew/i),
    });
    await expect(prepareOutcome(owner, { ...args, reference: fresh.reference })).rejects.toThrow();
    expect(await rows()).toEqual([{ task_id: selected, state: "saved" }]);
  }, 30000);

  it("batches callback eligibility for 1 and 51 linked tasks in one snapshot", async () => {
    const { addCallback } = await callbackFixture();
    const page = () => getSalesActionCentre(sales, actions);
    const one = await measure(page);
    for (let i = 0; i < 50; i++) await addCallback(randomUUID(), randomUUID());
    const many = await measure(page);
    expect(many.page.total).toBe(51);
    expect(many.page.items).toHaveLength(5);
    expect(many.queries).toBe(one.queries);
    expect(many.transactions).toBe(1);
    expect(leadAccess.leadConsent).toHaveBeenCalledWith(
      sales.actor.profileId,
      expect.anything(),
      false,
    );
  }, 30000);

  it("reads an owned family across preparation and manager handoff without leaking private data", async () => {
    const quote = await draft("submission");
    const owner = sales.actor.profileId;
    const read = () => getSalesActionCentre(sales, { ...actions, reference: quote.reference });
    expect((await read()).items).toMatchObject([
      { reference: quote.reference, title: quote.number, urgency: "needs_review", owner: "You" },
    ]);
    const prepared = await prepare(quote.id);
    const pending = await read();
    expect(pending.items).toMatchObject([
      {
        reference: quote.reference,
        title: quote.number,
        amount: { currency: "HKD", value: 1980 },
        link: {
          audience: "you",
          url: origin + "/api/guided-quote-submission?id=" + prepared.reviewId,
        },
      },
    ]);
    const raw = await call({ view: "deals", reference: quote.reference });
    expect(raw.items[0].approval_review_url).toBe(pending.items[0].link?.url);
    expect(raw.items[0].approval_summary.pricing[0].reason).toBe("Task 3 private exception");
    // The older deals view shares the evidence reader but never publishes its evidence.
    for (const item of raw.items) {
      expect(item).not.toHaveProperty("sales_action");
      expect(item).not.toHaveProperty("work");
      expect(item).not.toHaveProperty("action_evidence_at");
      expect(item).not.toHaveProperty("subject");
    }
    expect(JSON.stringify(pending)).not.toMatch(
      /Task 3 private exception|approval_summary|sales_action|action_evidence_at|source_key|subject|reviewer_notes/,
    );

    const confirmed = review(await confirmGuidedApprovalReview(owner, prepared.reviewId));
    if (!confirmed.receipt) throw Error("Missing confirmation receipt");
    const managerPage = await read();
    expect(managerPage.items).toMatchObject([
      {
        reference: quote.reference,
        owner: "Manager",
        group: "waiting_on_others",
        link: {
          audience: "manager",
          url: origin + "/api/guided-quote-approval?id=" + confirmed.receipt.approvalId,
        },
      },
    ]);
    expect((await call({ ...actions, reference: quote.reference })).items).toEqual(
      managerPage.items,
    );
    expect(
      (await getSalesActionCentre(await actor("sales"), { ...actions, reference: quote.reference }))
        .items,
    ).toEqual([]);

    await pool().query(
      "update sales_quote_reviewer_assignments set revoked_at=now() where quote_id=$1",
      [quote.id],
    );
    expect((await read()).items).toHaveLength(1);
    expect((await read()).items[0]).not.toHaveProperty("link");
  }, 30000);

  it("keeps legacy manager waiting context when the assigned manager browser is unavailable", async () => {
    const { requestQuoteApprovalCommand } =
      await import("@/server/commands/quote-lifecycle.server");
    const { salesDigest } = await import("@/server/commands/sales-guard.server");
    const { guidedQuotePage } = await import("../guided-quote-page.server");
    const owner = sales.actor.profileId;
    const quote = await draft("legacy manager availability");
    const approval = await requestQuoteApprovalCommand(sales, {
      id: quote.id,
      assignedTo: manager,
      expectedDigest: await salesDigest(pool(), quote.id),
    });
    const browser = vi.spyOn(await import("@/lib/auth/neon-auth.server"), "getNeonAuthSession");
    const {
      rows: [profile],
    } = await pool().query<Profile>("select * from profiles where id=$1", [manager]);
    const managerAuth = await loadAuthorizationForProfile(profile);
    browser.mockResolvedValue({
      ...managerAuth.session,
      session: { ...managerAuth.session.session, id: randomUUID() },
    });
    const signer = createHash("sha256")
      .update("uat-guided-quote-v1:" + manager + ":" + managerAuth.session.user.id)
      .digest("hex");
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_SIGNER", signer);
    const request = () => new Request(origin + "/api/guided-quote-approval?id=" + approval.id);
    const read = () => getSalesActionCentre(sales, { ...actions, reference: quote.reference });
    const ready = await read();
    expect(ready.items[0]).toMatchObject({
      owner: "Manager",
      link: { audience: "manager", url: request().url },
    });
    expect((await guidedQuotePage(request())).status).toBe(200);

    vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", (await actor("sales", manager)).actor.profileId);
    expect((await guidedQuotePage(request())).status).toBe(403);
    expect((await read()).items[0]).toMatchObject({ owner: "Manager", group: "waiting_on_others" });
    expect.soft((await read()).items[0].link).toBeUndefined();

    vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", owner);
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_SIGNER", "");
    expect((await guidedQuotePage(request())).status).toBe(403);
    const withoutSigner = await read();
    expect(withoutSigner.items[0]).toMatchObject({ owner: "Manager", group: "waiting_on_others" });
    expect.soft(withoutSigner.items[0].link).toBeUndefined();
    expect((await call({ ...actions, reference: quote.reference })).items).toEqual(
      withoutSigner.items,
    );
  });

  it("authorizes issuance and dependent browser actions against the approval that issued the version", async () => {
    for (const flag of [
      "CLIENTOPS_OFFICIAL_QUOTATIONS",
      "CLIENTOPS_QUOTATION_DRAFTS",
      "CLIENTOPS_GUIDED_QUOTE_PDFS",
      "CLIENTOPS_GUIDED_QUOTE_ISSUANCE",
      "CLIENTOPS_QUOTE_FOLLOWTHROUGH",
    ])
      vi.stubEnv(flag, "true");
    const { decideGuidedQuote } = await import("@/server/commands/guided-quote-decision.server");
    const { guidedQuotationPdf } = await import("@/server/commands/guided-quotation-pdf.server");
    const { guidedQuotationIssue } =
      await import("@/server/commands/guided-quotation-issue.server");
    const { recordManualSend } =
      await import("@/server/commands/guided-quotation-followthrough.server");
    const { localDay } = await import("@/lib/sales-briefing");
    const { guidedIssuePage, guidedIssuedDownload } =
      await import("../guided-quotation-issue-page.server");
    const { guidedSendPage, guidedOutcomePage } =
      await import("../guided-quotation-followthrough-page.server");
    const owner = sales.actor.profileId;
    const quote = await draft("issued approval identity");
    const prepared = await prepare(quote.id);
    const confirmed = review(await confirmGuidedApprovalReview(owner, prepared.reviewId));
    const approvalId = confirmed.receipt!.approvalId;
    const {
      rows: [approval],
    } = await pool().query("select row_version from human_approvals where id=$1", [approvalId]);
    const decision = await decideGuidedQuote({
      actor: manager,
      approvalId,
      decision: "approve",
      expectedVersion: approval.row_version,
      expectedDigest: confirmed.digest,
      notes: "Disposable approval for the frozen issue",
    });
    const expires = Date.now() + 3600000;
    const pdf = await guidedQuotationPdf(owner, quote.id, { digest: confirmed.digest, expires });
    await pool().query(
      `insert into guided_quotation_issue_grants(owner_id,quote_id,decision_receipt,pdf_receipt,granted_by,reason)
         values($1,$2,$3,$4,$5,'Disposable final issuance identity fixture')`,
      [owner, quote.id, decision.receiptId, pdf.receipt, manager],
    );
    vi.spyOn(await import("@/lib/auth/neon-auth.server"), "getNeonAuthSession").mockResolvedValue({
      ...sales.session,
      session: { ...sales.session.session, id: randomUUID() },
    });
    const issueUrl = origin + "/api/guided-quotation-issue?id=" + quote.id;
    const before = await guidedIssuePage(new Request(issueUrl));
    expect(before.status).toBe(200);
    const html = await before.text();
    const proof = html.match(/name="csrf" value="([^"]+)"/)?.[1];
    const browserExpires = html.match(/name="expires" value="([^"]+)"/)?.[1];
    if (!proof || !browserExpires) throw Error("Missing issuer form proof");
    const submitted = await guidedIssuePage(
      new Request(issueUrl, {
        method: "POST",
        headers: { origin, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ action: "issue", csrf: proof, expires: browserExpires }),
      }),
    );
    expect(submitted.status).toBe(303);
    const issued = await guidedQuotationIssue(owner, quote.id);
    if (issued.status !== "issued") throw Error("Expected a persisted issue");
    expect(issued.decision).toBe(decision.receiptId);
    const canonical = await guidedIssuePage(new Request(issueUrl));
    expect(await canonical.text()).toContain(issued.receipt);
    const sendUrl = origin + "/api/guided-quotation-send?id=" + quote.id;
    const outcomeUrl = origin + "/api/guided-quotation-outcome?id=" + quote.id;
    const action = () => getSalesActionCentre(sales, { ...actions, reference: quote.reference });
    expect((await action()).items[0]?.link?.url).toBe(sendUrl);
    expect((await guidedSendPage(new Request(sendUrl))).status).toBe(200);
    await recordManualSend(owner, quote.id, {
      review: { digest: issued.reviewDigest, expires },
      channel: "email",
      reportedSentAt: new Date().toISOString(),
      followUpDate: localDay(new Date(), "Asia/Singapore"),
      expectedSendId: "none",
      idempotencyKey: randomUUID(),
    });
    expect((await action()).items[0]?.link?.url).toBe(outcomeUrl);
    expect((await guidedOutcomePage(new Request(outcomeUrl))).status).toBe(200);

    const alternate = randomUUID();
    await pool().query(
      `insert into human_approvals(id,approval_type,requested_by,assigned_to,status,context_data,decided_at)
       select $2,approval_type,requested_by,assigned_to,status,context_data,clock_timestamp()
       from human_approvals where id=$1`,
      [approvalId, alternate],
    );
    await pool().query(
      `insert into command_receipts(scope,actor_id,idempotency_key,request_hash,result)
       select scope,actor_id,$2,request_hash,jsonb_set(result,'{approvalId}',to_jsonb($2::text))
       from command_receipts where id=$1`,
      [decision.receiptId, alternate],
    );
    await pool().query(
      `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
       values($1,'approvals.view','deny','human_approval',$2,'Disposable deny of exact issuing approval',$3)`,
      [owner, approvalId, manager],
    );
    const fresh = (await pool().query<Profile>("select * from profiles where id=$1", [owner]))
      .rows[0];
    sales = await loadAuthorizationForProfile(fresh);
    const { approvalViewAllowed } = await import("@/server/commands/guided-quote-approval.server");
    expect(approvalViewAllowed(sales, { id: approvalId, assigned_to: manager })).toBe(false);
    expect(approvalViewAllowed(sales, { id: alternate, assigned_to: manager })).toBe(true);
    const denied = await action();
    expect(denied.partial).toBe(false);
    expect.soft(denied.items.every((item) => !item.link)).toBe(true);
    expect
      .soft((await call({ ...actions, reference: quote.reference })).items)
      .toEqual(denied.items);
    expect.soft((await guidedIssuePage(new Request(issueUrl))).status).toBe(403);
    expect.soft((await guidedIssuedDownload(new Request(issued.url))).status).toBe(403);
    expect.soft((await guidedSendPage(new Request(sendUrl))).status).toBe(403);
    expect.soft((await guidedOutcomePage(new Request(outcomeUrl))).status).toBe(403);
    // Access to an unrelated approval is unnecessary once the exact issuing approval is visible.
    await pool().query(
      "update permission_overrides set resource_id=$3 where profile_id=$1 and capability='approvals.view' and resource_id=$2",
      [owner, approvalId, alternate],
    );
    const restored = (await pool().query<Profile>("select * from profiles where id=$1", [owner]))
      .rows[0];
    sales = await loadAuthorizationForProfile(restored);
    expect(approvalViewAllowed(sales, { id: alternate, assigned_to: manager })).toBe(false);
    const restoredAction = await action();
    expect(restoredAction.items[0]?.link?.url).toBe(outcomeUrl);
    expect((await call({ ...actions, reference: quote.reference })).items).toEqual(
      restoredAction.items,
    );
    expect((await call({ view: "deals", reference: quote.reference })).items).toMatchObject([
      {
        decision_receipt: decision.receiptId,
        issue_receipt: issued.receipt,
        outcome_url: outcomeUrl,
      },
    ]);
    expect((await guidedOutcomePage(new Request(outcomeUrl))).status).toBe(200);
  }, 30000);

  it("withholds only dependent review links after permission loss, changed terms, or elapsed validity", async () => {
    const blocked = await draft("reviewer missing");
    await pool().query(
      "update sales_quote_reviewer_assignments set revoked_at=now() where quote_id=$1",
      [blocked.id],
    );
    await pool().query("update profiles set manager_profile_id=null where id=$1", [
      sales.actor.profileId,
    ]);
    const stale = await draft("stale terms");
    const expired = await draft("expired validity");
    const peer = await draft("unaffected review");
    await prepare(stale.id);
    await prepare(expired.id);
    const peerReview = await prepare(peer.id);
    const context: RequestAuthorization = {
      ...sales,
      overrides: [
        {
          profileId: sales.actor.profileId,
          capability: "quotes.request_approval",
          effect: "deny",
          resourceType: "quote",
          resourceId: stale.id,
          departmentId: null,
          teamId: null,
          expiresAt: null,
          revokedAt: null,
        },
      ],
    };
    const read = (reference: string, auth = sales) =>
      getSalesActionCentre(auth, { ...actions, reference });
    const blocker = await read(blocked.reference);
    expect(blocker.items).toMatchObject([
      { reason: "No eligible manager assigned", urgency: "needs_review" },
    ]);
    expect(blocker.items[0]).not.toHaveProperty("link");
    expect((await read(stale.reference)).items[0].link).toBeDefined();
    expect((await read(stale.reference, context)).items[0]?.link).toBeUndefined();
    await pool().query("update quotes set payment_terms='Changed disposable terms' where id=$1", [
      stale.id,
    ]);
    await pool().query("update quotes set valid_until=current_date-2 where id=$1", [expired.id]);
    for (const reference of [stale.reference, expired.reference]) {
      const page = await read(reference);
      expect(page.partial).toBe(false);
      expect(page.items[0]?.link).toBeUndefined();
    }
    expect((await read(peer.reference)).items[0].link).toMatchObject({
      audience: "you",
      url: origin + "/api/guided-quote-submission?id=" + peerReview.reviewId,
    });
  }, 30000);

  async function guideTasks(count: number) {
    const owner = sales.actor.profileId;
    const ids = Array.from({ length: count }, () => randomUUID());
    await pool().query(
      `insert into tasks(id,title,description,assigned_to,due_date,status)
       select id,'Private task title','Private task notes',$1,date '2020-01-01' + n::int,'open'
       from unnest($2::uuid[]) with ordinality t(id,n)`,
      [owner, ids],
    );
    return ids;
  }

  async function identifySales() {
    expect(await call({}, "whoami")).toMatchObject({
      profile: { id: sales.actor.profileId, role: "sales", status: "active" },
      token: { kind: "oauth", scopes: ["read"] },
    });
  }

  it("prepares a call on read-scoped Sales OAuth and only saves it in the signed browser", async () => {
    vi.stubEnv("CLIENTOPS_SALES_CALL_LOG", "true");
    const owner = sales.actor.profileId;
    const lead = randomUUID();
    await pool().query(
      "insert into leads(id,company_name,assigned_to,status) values($1,'Call review lead',$2,'qualified')",
      [lead, owner],
    );
    onTestFinished(async () => {
      await pool().query("delete from sales_call_reviews where owner_id=$1", [owner]);
      await pool().query("delete from tasks where lead_id=$1", [lead]);
      await pool().query("delete from activity_logs where actor_id=$1 and object_id=$2", [
        owner,
        lead,
      ]);
      await pool().query("delete from command_receipts where actor_id=$1 and scope='sales.call'", [
        owner,
      ]);
      await pool().query("delete from leads where id=$1", [lead]);
    });
    const { tools } = await requestMcp("tools/list", {});
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual(
      expect.arrayContaining(["prepare_call_log", "get_call_receipt"]),
    );
    const prepared = await call(
      {
        lead_id: lead,
        occurred_at: "2026-12-21T09:00:00+08:00",
        outcome: "Follow-up requested",
        note: "Private call detail",
        next_date: "2026-12-29",
      },
      "prepare_call_log",
    );
    expect(prepared).toMatchObject({ status: "awaiting_browser", saved: false });
    const count = async () =>
      (await pool().query("select count(*)::int as count from tasks where lead_id=$1", [lead]))
        .rows[0].count;
    expect(await count()).toBe(0);
    const auth = await import("@/lib/auth/neon-auth.server");
    const { callLogPage } = await import("@/server/mcp/call-log.server");
    const browser = vi.spyOn(auth, "getNeonAuthSession").mockResolvedValue(null);
    expect((await callLogPage(new Request(prepared.review_url))).status).toBe(403);
    browser.mockResolvedValue({
      ...sales.session,
      user: { ...sales.session.user, id: owner },
      session: { ...sales.session.session, id: "test-call-browser" },
    });
    const preview = await callLogPage(new Request(prepared.review_url));
    const html = await preview.text();
    expect(html).toContain("Call review lead");
    expect(html).toContain("Private call detail");
    const csrf = html.match(/name="csrf" value="([a-f0-9]{64})"/)?.[1] ?? "";
    expect(csrf).not.toBe("");
    const submit = (proof: string) =>
      callLogPage(
        new Request(prepared.review_url, {
          method: "POST",
          headers: { origin },
          body: new URLSearchParams({ action: "save", csrf: proof }),
        }),
      );
    expect((await submit("0".repeat(64))).status).toBe(403);
    expect(await count()).toBe(0);
    expect((await submit(csrf)).status).toBe(303);
    expect(await count()).toBe(1);
    const receipt = (
      await pool().query("select receipt_id from sales_call_reviews where id=$1", [
        prepared.review_id,
      ])
    ).rows[0].receipt_id;
    const confirmed = await call({ receipt_id: receipt }, "get_call_receipt");
    expect(confirmed).toMatchObject({
      receiptId: receipt,
      leadId: lead,
      actorId: owner,
      nextDate: "2026-12-29",
      occurredAt: "2026-12-21T01:00:00.000Z",
    });
    expect(JSON.stringify(confirmed)).not.toContain("Private call detail");
  });

  it("rehearses the published guide and callback forms on the original Sales reader", async () => {
    await callbackFixture();
    await identifySales();
    const { tools } = await requestMcp("tools/list", {});
    const find = (key: string) => tools.find((tool: { name: string }) => tool.name === key);
    const briefing = find(name);
    const list = find("list_my_callback_outcomes");
    const prepare = find("prepare_callback_outcome");
    expect(briefing.description).toContain("Use view=guide by default");
    expect(briefing.description).toMatch(
      /after every move=advance, discard.*move=refresh without position/i,
    );
    expect(briefing.inputSchema.properties.position.description).toContain(
      "fresh move=refresh list",
    );
    expect(list.description).toMatch(
      /full action_reference before collecting facts.*review_id and browser receipt/,
    );
    expect(prepare.description).toMatch(/full action_reference with the fresh reference/);
    expect(prepare.inputSchema.required).toEqual(expect.arrayContaining(["reference", "details"]));
    expect(prepare.inputSchema.required).not.toContain("action_reference");

    for (const path of [
      "docs/ai/skills/daily-sales-briefing.md",
      "docs/ai/sales-action-centre-uat.md",
      "docs/ai/callback-outcomes-uat.md",
    ]) {
      const text = await readFile(path, "utf8");
      if (!path.endsWith("callback-outcomes-uat.md")) {
        const guideText = text.split("## Daily Guide conversation")[1].split(/^## /m)[0];
        const moves = [...guideText.matchAll(/move=(\w+)/g)].map(([, move]) => move);
        expect(new Set(moves)).toEqual(new Set(briefing.inputSchema.properties.move.enum));
        expect(guideText).toContain("view=guide");
      }
      // Check every guided form in the notes against the actual advertised input keys.
      const forms = [...text.matchAll(/\{(action_reference[^}]*)\}/g)].map(([, keys]) =>
        keys.split(", "),
      );
      expect(forms).toEqual([
        ["action_reference"],
        ["action_reference", "reference", "details"],
        ["action_reference", "review_id", "receipt"],
      ]);
      for (const fields of forms) {
        const tool = fields.includes("details") ? prepare : list;
        for (const field of fields) expect(tool.inputSchema.properties).toHaveProperty(field);
      }
    }
  });

  it("rehearses a lost preparation response, browser replay and exact second callback save before advance", async () => {
    const { owner, task, reviewId, addCallback, sql } = await callbackFixture();
    const { reviewOutcome } = await import("@/server/commands/callback-outcomes.server");
    const earlier = await reviewOutcome(owner, reviewId, "save");
    if (earlier.kind !== "saved") throw Error("Missing first receipt");
    const other = randomUUID();
    await addCallback(other, randomUUID());
    await sql("update tasks set due_date='2099-12-21' where id=$1", [other]);
    const otherAction = refFor(owner, "task:" + other);
    await identifySales();
    const start = await call(guide);
    expect(start).toMatchObject({
      status: "ok",
      focus: 1,
      items: [
        { reference: refFor(owner, "task:" + task), due: "2099-12-18" },
        { reference: otherAction },
      ],
    });
    const action_reference = start.items[0].reference;
    const list = "list_my_callback_outcomes";
    const availability = () => call({ action_reference }, list);
    const ready = await availability();
    expect(ready.status).toBe("ready");
    const reviews = async () =>
      (
        await sql("select state from callback_outcome_reviews where task_id=$1 order by state", [
          task,
        ])
      ).rows;
    const outcome = "call_later";
    const summary = "Rehearsal retry requested";
    expect(await reviews()).toEqual([{ state: "saved" }]);
    const details = { outcome, summary, next_date: "2099-12-20" };
    const fresh = await availability();
    expect(fresh).toEqual(ready);
    const args = { action_reference, reference: fresh.reference, details };

    // Lose the response after the real MCP call commits. Recover via the exact lookup.
    await call(args, "prepare_callback_outcome");
    const recovered = await availability();
    expect(recovered).toMatchObject({ status: "review", expires_at: expect.any(String) });
    expect(recovered).not.toHaveProperty("reference");
    const review_id = new URL(recovered.review_url).searchParams.get("id")!;
    expect(review_id).not.toBe(reviewId);
    const prepared = await call({ ...actions, reference: action_reference });
    expect(prepared.items[0].link).toEqual({
      label: "Record callback outcome",
      audience: "you",
      url: recovered.review_url,
    });
    // A transport replay of the original payload reuses the one pending review.
    expect(await call(args, "prepare_callback_outcome")).toMatchObject({
      status: "awaiting_browser",
      saved: false,
      review_url: recovered.review_url,
      expires_at: recovered.expires_at,
    });
    expect(await reviews()).toEqual([{ state: "pending" }, { state: "saved" }]);

    // A changed step needs a fresh choice. A premature "saved" cannot move on.
    const changed = await call({ ...guide, move: "recheck", continuation: start.continuation });
    expect(changed.focus).toBeNull();
    expect(changed.items).toMatchObject([{ reference: otherAction }]);
    const refreshed = await call({ ...guide, move: "refresh", continuation: changed.continuation });
    expect(refreshed.items[0].reference).toBe(action_reference);
    const selected = await call({
      ...guide,
      move: "select",
      position: 1,
      continuation: refreshed.continuation,
    });
    const verify = (receipt: string) => call({ action_reference, review_id, receipt }, list);
    expect((await verify(randomUUID())).status).toBe("unavailable");
    const stillPending = await call({
      ...guide,
      move: "recheck",
      continuation: selected.continuation,
    });
    expect(stillPending).toMatchObject({
      focus: 1,
      items: [{ reference: action_reference, link: { url: recovered.review_url } }],
    });
    expect(await availability()).toEqual(recovered);

    // A missing verifier leaves the same focus in place until access returns.
    vi.stubEnv("CLIENTOPS_CALLBACK_OUTCOMES", "false");
    const discovery = await requestMcp("tools/list", {});
    expect(discovery.tools.map((tool: { name: string }) => tool.name)).not.toContain(list);
    vi.stubEnv("CLIENTOPS_CALLBACK_OUTCOMES", "true");
    const focus = await call({
      ...guide,
      move: "recheck",
      continuation: stillPending.continuation,
    });
    expect(focus.items).toEqual(stillPending.items);
    expect(await reviewOutcome(owner, review_id)).toMatchObject({ kind: "preview", details });
    const saved = await reviewOutcome(owner, review_id, "save");
    if (saved.kind !== "saved") throw Error("Missing second receipt");
    expect(await reviewOutcome(owner, review_id, "save")).toEqual(saved);
    expect(await reviews()).toEqual([{ state: "saved" }, { state: "saved" }]);
    expect(await call({ receipt: earlier.receipt }, list)).toMatchObject({
      status: "saved",
      version: 1,
      due: "2099-12-18",
    });
    expect((await verify(earlier.receipt)).status).toBe("unavailable");
    expect((await verify(randomUUID())).status).toBe("unavailable");
    // Keep the original reviewed selection for the matching proof, even though its due date changed.
    expect(await verify(saved.receipt)).toMatchObject({
      status: "saved",
      action_reference,
      review_id,
      receipt: saved.receipt,
      version: 2,
      outcome,
      task_status: "in_progress",
      due: "2099-12-20",
      qualification_review: false,
    });
    const freshTask = (await call({ ...actions, reference: action_reference })).items[0];
    expect(freshTask.reference).toBe(action_reference);
    expect(freshTask.due).toBe("2099-12-20");
    expect(freshTask.link).toBeUndefined();
    const advanced = await call({ ...guide, move: "advance", continuation: focus.continuation });
    expect(advanced.items.map((i: SalesAction) => i.reference)).toEqual([otherAction]);
    expect(advanced).toMatchObject({ focus: 1, sales_total: 2, set_aside: 0 });
  });

  it("rehearses exact quote submission, automatic next enquiry and read-only Next", async () => {
    vi.stubEnv("CLIENTOPS_CAMPAIGN_BRIEFS", "true");
    vi.stubEnv("CLIENTOPS_QUOTATION_DRAFTS", "true");
    const owner = sales.actor.profileId;
    const quote = await draft(randomUUID());
    await identifySales();
    // A campaign-only preparation tool cannot accept an approval request.
    const approvalTools = async () => {
      const { tools } = await requestMcp("tools/list", {});
      const find = (key: string) => tools.find((tool: { name: string }) => tool.name === key);
      return { briefing: find(name), prepare: find("prepare_quotation_draft") };
    };
    vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "false");
    const campaign = await approvalTools();
    expect(campaign.prepare.inputSchema.properties).not.toHaveProperty("approval_quote_number");
    expect(campaign.briefing.description).not.toContain("approval_quote_number");
    vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "true");
    const enabled = await approvalTools();
    expect(enabled.prepare.inputSchema.properties).toHaveProperty("approval_quote_number");
    for (const tool of [enabled.briefing, enabled.prepare]) {
      for (const term of [
        "approval_quote_number",
        "approval_review_url",
        "approval_summary",
        "total",
        "validity",
        "reviewer",
        "pricing exception reason",
      ])
        expect(tool.description).toContain(term);
    }
    const start = await call(guide);
    expect(start).toMatchObject({
      focus: 1,
      items: [{ reference: quote.reference, title: quote.number }],
    });
    const deals = await call({ view: "deals", reference: start.items[0].reference });
    expect(deals.items[0].approval_review_url).toBeUndefined();
    const pending = await call({ approval_quote_number: quote.number }, "prepare_quotation_draft");
    expect(pending).toMatchObject({
      status: "awaiting_browser",
      saved: false,
      approval_summary: {
        quoteNumber: quote.number,
        total: 1980,
        currency: "HKD",
        validUntil: "2099-10-01",
        reviewer: { name: manager },
        pricing: [{ reason: "Task 3 private exception" }],
      },
    });
    const verify = () => call({ quote_number: quote.number }, "get_quotation_approval_status");
    const premature = await verify();
    expect(premature.stage).toBe("awaiting_browser");
    expect(premature.approval_request_receipt).toBeUndefined();
    const reviewed = await call({ ...guide, move: "refresh", continuation: start.continuation });
    expect(reviewed).toMatchObject({
      focus: 1,
      items: [
        {
          reference: quote.reference,
          link: { label: "Review and submit for approval", url: pending.approval_review_url },
        },
      ],
    });
    const id = new URL(pending.approval_review_url).searchParams.get("id")!;
    const { receipt } = review(await confirmGuidedApprovalReview(owner, id));
    if (!receipt) throw Error("Missing browser submission receipt");
    const exact = await verify();
    expect(exact).toMatchObject({
      stage: "pending_manager",
      quote_number: quote.number,
      quotation_status: "pending_approval",
      approval_id: receipt.approvalId,
      approval_request_receipt: receipt.receiptId,
      reviewer_name: manager,
      manager_url: origin + "/api/guided-quote-approval?id=" + receipt.approvalId,
    });
    expect(exact.decision_receipt).toBeUndefined();
    const handoff = await call({ ...actions, reference: quote.reference });
    expect(handoff.items).toMatchObject([
      { group: "waiting_on_others", link: { audience: "manager", url: exact.manager_url } },
    ]);

    const lead = randomUUID();
    await pool().query("insert into leads(id,company_name,assigned_to) values($1,$2,$3)", [
      lead,
      "Rehearsal " + lead,
      owner,
    ]);
    const afterQuote = await call({
      ...guide,
      move: "advance",
      continuation: reviewed.continuation,
    });
    expect(afterQuote.waiting).toBe(1);
    const reference = refFor(owner, "lead:" + lead);
    expect(afterQuote).toMatchObject({ focus: 1, items: [{ kind: "lead", reference }] });
    const advice = await call({ ...actions, reference });
    expect(advice.items).toEqual(afterQuote.items);
    expect(advice.read_only).toBe(true);
    // Only the user's explicit Next sets this aside. It is still open on return.
    const next = await call({ ...guide, move: "skip", continuation: afterQuote.continuation });
    expect(next).toMatchObject({
      items: [],
      focus: null,
      sales_total: 1,
      set_aside: 1,
      waiting: 1,
    });
    const back = await call({ ...guide, move: "back", continuation: next.continuation });
    expect(back.items).toEqual(advice.items);
    expect((await verify()).approval_request_receipt).toBe(receipt.receiptId);
  });

  it("rehearses copying an approved reply and explicit Next without recording delivery", async () => {
    const owner = sales.actor.profileId;
    const lead = randomUUID(),
      run = randomUUID(),
      approval = randomUUID();
    const message = "Thank you for your rehearsal enquiry.";
    await pool().query(
      "insert into leads(id,company_name,assigned_to,qualification_data) values($1,$2,$3,$4)",
      [lead, "Reply " + lead, owner, { next_action: "Review reply" }],
    );
    await pool().query(
      `insert into agent_runs(id,agent_name,workflow_type,subject_type,subject_id,created_by,trigger_type,
        status,attempt_id,input_data,output_data,outcome_code)
       values ($1,'Reply','draft_reply','lead',$2,$3,'manual','completed',$4,$5,$6,'awaiting_manual_send')`,
      [
        run,
        lead,
        owner,
        randomUUID(),
        { lead_id: lead },
        { draft_message: message, approval_id: approval, handoff_status: "awaiting_manual_send" },
      ],
    );
    await pool().query(
      `insert into human_approvals(id,agent_run_id,approval_type,status,context_data,decided_at)
        values ($1,$2,'message_send','approved',$3,now())`,
      [approval, run, { lead_id: lead, draft_message: message }],
    );
    await pool().query(
      "insert into approval_message_handoffs(approval_id,handoff_status) values ($1,'awaiting_manual_send')",
      [approval],
    );
    await identifySales();
    const start = await call(guide);
    expect(start).toMatchObject({ focus: 1, items: [{ kind: "reply" }] });
    const { reference } = start.items[0];
    expect((await call({ ...actions, reference })).items).toEqual(start.items);
    const item = (await call({ reference })).items[0];
    expect(item.reply_run_id).toBe(run);
    const copy = await call(
      { view: "reply_drafts", run_id: item.reply_run_id },
      "list_my_proposals",
    );
    expect(copy.items).toMatchObject([{ runId: run, finalDraftMessage: message }]);
    const next = await call({ ...guide, move: "skip", continuation: start.continuation });
    expect(next).toMatchObject({ items: [], sales_total: 1, set_aside: 1 });
    expect((await call(guide)).items).toEqual(start.items);
    expect(
      (
        await pool().query(
          "select handoff_status, recorded_at from approval_message_handoffs where approval_id=$1",
          [approval],
        )
      ).rows,
    ).toEqual([{ handoff_status: "awaiting_manual_send", recorded_at: null }]);
  });

  it("serves 3, 3, 1 guide rows from the same ranked snapshot as two detailed pages", async () => {
    const ids = await guideTasks(7);
    const quote = await draft("guide waiting");
    const pending = await prepare(quote.id);
    expect(
      review(await confirmGuidedApprovalReview(sales.actor.profileId, pending.reviewId)).receipt,
    ).toBeDefined();
    const first = await getSalesActionCentre(sales, actions);
    const second = await getSalesActionCentre(sales, { ...actions, page: 2 });
    expect([first.items.length, second.items.length]).toEqual([5, 3]);
    const native = [...first.items, ...second.items].filter((row) => row.group === "my_actions");
    expect(native.map((row) => row.reference)).toEqual(
      ids.map((id) => refFor(sales.actor.profileId, "task:" + id)),
    );
    const timers = vi.spyOn(globalThis, "setTimeout");
    const measured = await measure(() => call(guide));
    expect(timers.mock.calls.map(([, timeout]) => timeout)).toContain(20_000);
    timers.mockRestore();
    expect(measured.transactions).toBe(1);
    const turns = [measured.page];
    for (let i = 0; i < 2; i++)
      turns.push(await call({ ...guide, move: "more", continuation: turns.at(-1).continuation }));
    expect(turns.map((t) => t.items.length)).toEqual([3, 3, 1]);
    expect(turns.map((t) => t.unseen)).toEqual([4, 1, 0]);
    expect(turns.flatMap((t) => t.items)).toEqual(native);
    for (const turn of turns) {
      expect(turn).toMatchObject({
        status: "ok",
        read_only: true,
        partial: false,
        unavailable_sources: [],
        timezone: "Asia/Singapore",
        local_date: first.local_date,
        as_of: expect.any(String),
        waiting: 1,
        sales_total: 7,
        set_aside: 0,
        focus: 1,
        continuation: expect.any(String),
      });
      const response = JSON.stringify(turn);
      expect(response).not.toMatch(
        /Private task|Task 3 private|"(?:source_key|action_evidence_at|approval_id|approval_summary|reviewer_notes|manager_url|family|skipped|batch|backThrough|step|seen|state)":/,
      );
      for (const hidden of [
        ...ids,
        sales.actor.profileId,
        quote.number,
        pending.reviewId,
        "cd".repeat(32),
        "a".repeat(64),
      ])
        expect(response).not.toContain(hidden);
    }
  });

  it("retries a failed guide skip from the previous good turn without consuming it twice", async () => {
    await guideTasks(3);
    const first = await call(guide);
    const args = { ...guide, move: "skip", continuation: first.continuation };
    connection.failTasks = true;
    const interrupted = await call(args);
    expect(interrupted).toEqual({
      status: "incomplete",
      read_only: true,
      as_of: expect.any(String),
      local_date: first.local_date,
      timezone: first.timezone,
      partial: true,
      unavailable_sources: ["tasks"],
      items: [],
      focus: null,
      notice: expect.any(String),
      moves: ["retry"],
    });
    expect(interrupted).not.toHaveProperty("sales_total");
    expect((await call({ ...args, continuation: "invalid" })).status).toBe("incomplete");
    connection.failTasks = false;
    const retry = await call(args);
    expect(retry.set_aside).toBe(1);
    expect(retry.items[0].reference).toBe(first.items[1].reference);
    expect((await call(args)).items).toEqual(retry.items);
  });

  it("keeps original guide numbers when skip and select each return a single focus", async () => {
    await guideTasks(3);
    const list = await call(guide);
    const [a, b, c] = list.items;
    const skipped = await call({ ...guide, move: "skip", continuation: list.continuation });
    expect(skipped).toMatchObject({ items: [b], focus: 1, set_aside: 1 });

    // Accepting the current offer needs no ordinal. A recheck still targets B.
    const current = await call({ ...guide, move: "recheck", continuation: skipped.continuation });
    expect(current).toMatchObject({ items: [b], focus: 1, set_aside: 1 });
    const third = await call({
      ...guide,
      move: "select",
      position: 3,
      continuation: current.continuation,
    });
    expect(third).toMatchObject({ items: [c], focus: 1, set_aside: 1 });

    // Only an explicit choice of the original first item should restore A.
    const restored = await call({
      ...guide,
      move: "select",
      position: 1,
      continuation: third.continuation,
    });
    expect(restored).toMatchObject({ items: [a], focus: 1, set_aside: 0 });
  });

  it.each(["retained", "replaced"] as const)(
    "refreshes original guide numbers after advance with a %s batch",
    async (batch) => {
      const ids = await guideTasks(4);
      const [a, b, c, d] = ids.map((id) => refFor(sales.actor.profileId, "task:" + id));
      const promoteD = () =>
        pool().query("update tasks set due_date='2019-12-31' where id=$1", [ids[3]]);
      const list = await call(guide);
      expect(list.items.map((row: SalesAction) => row.reference)).toEqual([a, b, c]);

      // An arrival before advance replaces the batch with D. A later arrival leaves A/B/C retained.
      if (batch === "replaced") await promoteD();
      const offer = await call({ ...guide, move: "advance", continuation: list.continuation });
      expect(offer).toMatchObject({
        focus: 1,
        items: [{ reference: batch === "replaced" ? d : b }],
      });
      if (batch === "retained") await promoteD();

      // Even a client that sends an old position directly must keep the current offer.
      const staleChoice = async (continuation: string, position: number) => {
        const refused = await call({ ...guide, move: "select", position, continuation });
        expect.soft(refused.moves).not.toContain("select");
        expect.soft(refused.notice).toMatch(/refresh.*choose again/i);
        expect.soft(refused.items).toEqual(offer.items);
        expect.soft(refused.focus).toBe(1);
        return refused;
      };
      expect.soft(offer.moves).not.toContain("select");
      expect(offer.moves).toEqual(expect.arrayContaining(["skip", "recheck", "refresh"]));
      const refused = await staleChoice(offer.continuation, 1);
      const checked = await call({ ...guide, move: "recheck", continuation: refused.continuation });
      expect.soft(checked.moves).not.toContain("select");
      expect.soft(checked.items).toEqual(offer.items);
      const again = await staleChoice(checked.continuation, batch === "retained" ? 3 : 1);

      // Replay the published instruction for "original number one", without forwarding that number.
      const { tools } = await requestMcp("tools/list", {});
      const briefing = tools.find((tool: { name: string }) => tool.name === name);
      const move = /any number or a different item after advance, use move=(\w+)/i.exec(
        briefing.description,
      )?.[1];
      expect(move).toBe("refresh");
      const fresh = await call({ ...guide, move, continuation: again.continuation });
      expect(fresh.moves).toContain("select");
      expect(fresh.items.map((row: SalesAction) => row.reference)).toEqual([d, a, b]);

      // The salesperson now explicitly chooses A from the refreshed list.
      const position = fresh.items.findIndex((row: SalesAction) => row.reference === a) + 1;
      expect(position).toBe(2);
      const chosen = await call({
        ...guide,
        move: "select",
        position,
        continuation: fresh.continuation,
      });
      expect(chosen.items).toEqual([list.items[0]]);
    },
  );

  it("retains a guide skip when only age changes and restores the item on explicit selection", async () => {
    const [id] = await guideTasks(2);
    const first = await call(guide);
    const skipped = await call({ ...guide, move: "skip", continuation: first.continuation });
    await pool().query("update tasks set created_at=created_at-interval '2 days' where id=$1", [
      id,
    ]);
    const refreshed = await call({ ...guide, move: "refresh", continuation: skipped.continuation });
    expect(refreshed.set_aside).toBe(1);
    expect(refreshed.notice).toBeUndefined();
    const back = await call({ ...guide, move: "back", continuation: refreshed.continuation });
    expect(back.items[0]).toEqual({ ...first.items[0], age_days: first.items[0].age_days + 2 });
    const selected = await call({
      ...guide,
      move: "select",
      position: 1,
      continuation: back.continuation,
    });
    expect(selected.set_aside).toBe(0);
    expect(selected.items).toEqual([back.items[0]]);
    const advanced = await call({ ...guide, move: "advance", continuation: selected.continuation });
    expect(advanced.items).toEqual([first.items[1]]);
    expect(advanced.sales_total).toBe(2);
  });

  it("rechecks the guide identity across reordering and invalidates a changed step", async () => {
    const ids = await guideTasks(3);
    const first = await call(guide);
    await pool().query("update tasks set due_date='2019-12-31' where id=$1", [ids[2]]);
    const selected = await call({
      ...guide,
      move: "select",
      position: 2,
      continuation: first.continuation,
    });
    expect(selected.items).toEqual([first.items[1]]);
    await pool().query("update tasks set due_date='2020-02-01' where id=$1", [ids[1]]);
    const changed = await call({ ...guide, move: "recheck", continuation: selected.continuation });
    expect(changed.focus).toBeNull();
    expect(changed.notice).toMatch(/choose again/i);
    expect(changed.items).toEqual([first.items[0]]);
  });

  it("restarts the guide safely on missing, invalid or oversized progress, consent change and local midnight", async () => {
    await guideTasks(2);
    connection.snapshotAt = "2026-12-20T15:59:59Z";
    const first = await call({ ...guide, move: "start" });
    expect(first.local_date).toBe("2026-12-20");
    expect(leadAccess.leadConsent).toHaveBeenCalledWith(
      sales.actor.profileId,
      expect.anything(),
      false,
    );
    const restart = {
      status: "restart",
      read_only: true,
      partial: false,
      unavailable_sources: [],
      timezone: "Asia/Singapore",
      local_date: first.local_date,
      as_of: expect.any(String),
      items: [],
      focus: null,
      notice: expect.any(String),
      moves: ["start"],
    };
    for (const move of ["refresh", "skip", "more", "back", "recheck", "advance", "select"])
      expect(await call({ ...guide, move, ...(move === "select" && { position: 2 }) })).toEqual(
        restart,
      );
    const args = { ...guide, move: "select", position: 2, continuation: first.continuation };
    for (const continuation of ["", "bad", "x".repeat(16_385)])
      expect(await call({ ...args, continuation })).toEqual(restart);
    vi.mocked(leadAccess.leadConsent).mockResolvedValueOnce("b".repeat(64));
    expect(await call(args)).toEqual(restart);
    vi.mocked(leadAccess.leadConsent).mockRejectedValueOnce(
      new AdminError("FORBIDDEN", "Private reason"),
    );
    expect(await call(args)).toEqual(restart);
    vi.mocked(leadAccess.leadConsent).mockRejectedValueOnce(new Error("Private query error"));
    expect(await call(args)).toMatchObject({
      status: "incomplete",
      partial: true,
      items: [],
      focus: null,
      moves: ["retry"],
    });
    expect((await call(args)).items).toEqual([first.items[1]]);
    connection.snapshotAt = "2026-12-20T16:00:00Z";
    expect(await call(args)).toEqual({ ...restart, local_date: "2026-12-21" });
  });

  it("explains guide consultation expiry once and never skips the newly blocked callback", async () => {
    const { owner, campaign, session, sql, task, reviewId, expire, addCallback } =
      await callbackFixture();
    const other = randomUUID(),
      request = randomUUID();
    await addCallback(other, randomUUID());
    await sql(
      "insert into campaign_members(id,campaign_id,follow_up_owner,follow_up_status) values($1,$2,$3,'not_started')",
      [request, campaign, owner],
    );
    await sql(
      "insert into campaign_private_people(member_id,campaign_id,email,display_name) values($1,$2,'test@example.invalid','Private Guest')",
      [request, campaign],
    );
    await sql(
      "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation) values($1,$2,$3,'registered','attended',true)",
      [session, campaign, request],
    );
    const first = await call(guide);
    const refs = [task, other].map((id) => refFor(owner, "task:" + id));
    expect(first.items.map((row: SalesAction) => row.reference).sort()).toEqual(
      [...refs, refFor(owner, "consultation:" + campaign)].sort(),
    );
    expect(JSON.stringify(first)).not.toMatch(
      /example.invalid|Private Guest|Private rehearsal|Lantern callback|Pilot guest/,
    );
    expect(JSON.stringify(first)).not.toContain(reviewId);
    const position = first.items.findIndex((row: SalesAction) => row.reference === refs[0]) + 1;
    const selected = await call({
      ...guide,
      move: "select",
      position,
      continuation: first.continuation,
    });
    expect(selected.items[0].link).toMatchObject({
      audience: "you",
      label: "Record callback outcome",
    });
    await expire();
    const args = { ...guide, move: "refresh", continuation: selected.continuation };
    connection.failExpiry = true;
    expect(await call(args)).toMatchObject({
      status: "incomplete",
      unavailable_sources: ["consultations"],
      items: [],
      focus: null,
      moves: ["retry"],
    });
    connection.failExpiry = false;
    const changed = await call(args);
    expect(changed.notice).toMatch(/campaign access expired/i);
    const next = await call({ ...args, continuation: changed.continuation });
    expect(next.notice).toBeUndefined();
    for (const turn of [changed, next]) {
      expect(turn.items.map((row: SalesAction) => row.reference).sort()).toEqual([...refs].sort());
      for (const row of turn.items) {
        expect(row.next).toMatch(/renew/i);
        expect(row.link).toBeUndefined();
      }
      for (const hidden of [task, other, request, campaign, session, reviewId])
        expect(JSON.stringify(turn)).not.toContain(hidden);
    }
    const skipped = await call({ ...args, move: "skip" });
    expect(skipped.set_aside).toBe(0);
    expect(skipped.notice).toMatch(/selected action has changed/i);
    const hidden = await getSalesGuide(
      {
        ...sales,
        overrides: [
          {
            profileId: owner,
            capability: "campaigns.view",
            effect: "deny",
            resourceType: "campaign",
            resourceId: campaign,
            departmentId: null,
            teamId: null,
            expiresAt: null,
            revokedAt: null,
          },
        ],
      },
      { ...guide, move: "refresh", continuation: first.continuation },
    );
    expect(hidden.items).toEqual([]);
    expect(hidden.notice).toMatch(/no longer available/i);
    expect(hidden.notice).not.toMatch(/campaign|expired/i);
  });

  it("paginates the same public order natively and over MCP with a bounded snapshot", async () => {
    const read = () => getSalesActionCentre(sales, actions);
    const first = await draft("volume 1");
    await prepare(first.id);
    const one = await measure(read);
    expect(one.approvals).toBe(1);
    const refs = [first.reference];
    for (let index = 2; index <= 7; index++) {
      const next = await draft("volume " + index);
      await prepare(next.id);
      refs.push(next.reference);
    }
    const many = await measure(read);
    expect(many.queries).toBe(one.queries);
    expect(many.approvals).toBe(1);
    expect([one.transactions, many.transactions]).toEqual([1, 1]);

    const next = await getSalesActionCentre(sales, { ...actions, page: 2 });
    expect(many.page).toMatchObject({ page: 1, next_page: 2 });
    expect(many.page.items).toHaveLength(5);
    expect(next.total).toBe(many.page.total);
    const pages = [many.page, next];
    let remaining = next.next_page;
    while (remaining) {
      const page = await getSalesActionCentre(sales, { ...actions, page: remaining });
      pages.push(page);
      remaining = page.next_page;
    }
    const combined = pages.flatMap((page) => page.items.map((item) => item.reference));
    expect(combined).toEqual(expect.arrayContaining(refs));
    expect(new Set(combined).size).toBe(many.page.total);
    expect((await call({ ...actions, page: 2 })).items).toEqual(next.items);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      // Charge measured SQL work so it exceeds the default while staying inside the briefing allowance.
      const charge = 8500 / many.queries;
      connection.charge = () => vi.advanceTimersByTime(charge);
      const timed = await measure(() => call(actions));
      expect(timed.page.items).toEqual(many.page.items);
      expect(timed.queries).toBe(many.queries);
      expect(timers.mock.calls.map(([, timeout]) => timeout)).toContain(20_000);
      timers.mockClear();
      expect((await call({}, "whoami")).token.scopes).toEqual(["read"]);
      expect(timers.mock.calls.map(([, timeout]) => timeout)).toContain(5_000);
    } finally {
      connection.charge = undefined;
      timers.mockRestore();
      vi.useRealTimers();
    }

    const chosen = next.items[0];
    const recheck = { ...actions, page: 2, reference: chosen.reference };
    const native = await getSalesActionCentre(sales, recheck);
    expect.soft(native).toMatchObject({ page: 1, total: 1, next_page: null, items: [chosen] });
    expect.soft({ ...(await call(recheck)), as_of: native.as_of }).toEqual(native);
    const link = chosen.link;
    if (link?.audience !== "you") throw Error("Expected an owned prepared review on page two");
    const { guidedQuoteApprovalPage } = await import("../guided-quote-approval-page.server");
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(await import("@/lib/auth/neon-auth.server"), "getNeonAuthSession").mockResolvedValue({
      ...sales.session,
      session: { ...sales.session.session, id: randomUUID() },
    });
    const form = await (await guidedQuoteApprovalPage(new Request(link.url))).text();
    const csrf = form.match(/name="csrf" value="([^"]+)"/)?.[1];
    if (!csrf) throw Error("Missing submission proof on second page");
    expect(
      (
        await guidedQuoteApprovalPage(
          new Request(link.url, {
            method: "POST",
            headers: { origin, "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ action: "submit", csrf }),
          }),
        )
      ).status,
    ).toBe(303);
    const advanced = await getSalesActionCentre(sales, recheck);
    expect.soft(advanced).toMatchObject({
      page: 1,
      total: 1,
      items: [{ reference: chosen.reference, owner: "Manager" }],
    });
    expect.soft({ ...(await call(recheck)), as_of: advanced.as_of }).toEqual(advanced);
    expect(await call({ view: "deals", page: 2, reference: chosen.reference })).toMatchObject({
      page: 2,
      total: 1,
      items: [],
    });
    await pool().query(
      "update leads set assigned_to=null where id=(select lead_id from quotes where number=$1 and created_by=$2)",
      [chosen.title, sales.actor.profileId],
    );
    const missing = recheck;
    const unavailable = await getSalesActionCentre(sales, missing);
    expect.soft(unavailable).toMatchObject({
      page: 1,
      total: 0,
      items: [],
      notice: "This item is no longer available. Refresh your briefing.",
    });
    expect.soft({ ...(await call(missing)), as_of: unavailable.as_of }).toEqual(unavailable);
  }, 30000);

  it.each(["ready", "issued", "follow-up", "accepted", "completed"] as const)(
    "keeps SQL work flat for one versus three %s quotation families",
    async (stage) => {
      vi.stubEnv("CLIENTOPS_OFFICIAL_QUOTATIONS", "true");
      vi.stubEnv("CLIENTOPS_QUOTATION_DRAFTS", "true");
      vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_PDFS", "true");
      vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_ISSUANCE", "true");
      vi.stubEnv("CLIENTOPS_QUOTE_FOLLOWTHROUGH", "true");
      const owner = sales.actor.profileId;
      const accounting =
        stage === "accepted" || stage === "completed" ? await actor("accounting") : null;
      const { decideGuidedQuote } = await import("@/server/commands/guided-quote-decision.server");
      const { guidedQuotationPdf } = await import("@/server/commands/guided-quotation-pdf.server");
      const { guidedQuotationIssue } =
        await import("@/server/commands/guided-quotation-issue.server");
      const { recordManualSend } =
        await import("@/server/commands/guided-quotation-followthrough.server");
      const { acceptQuoteCommand } = await import("@/server/commands/quote-lifecycle.server");
      const { localDay } = await import("@/lib/sales-briefing");
      const today = localDay(new Date(), "Asia/Singapore");

      async function fixture(index: number) {
        const quote = await draft(stage + " budget " + index);
        const pending = await prepare(quote.id);
        const confirmed = review(await confirmGuidedApprovalReview(owner, pending.reviewId));
        const approvalId = confirmed.receipt!.approvalId;
        const {
          rows: [approval],
        } = await pool().query("select row_version from human_approvals where id=$1", [approvalId]);
        const decision = await decideGuidedQuote({
          actor: manager,
          approvalId,
          decision: "approve",
          expectedVersion: approval.row_version,
          expectedDigest: confirmed.digest,
          notes: "Disposable test decision",
        });
        const expires = Date.now() + 3600000;
        const pdf = await guidedQuotationPdf(owner, quote.id, {
          digest: confirmed.digest,
          expires,
        });
        await pool().query(
          `insert into guided_quotation_issue_grants(owner_id,quote_id,decision_receipt,pdf_receipt,granted_by,reason)
             values($1,$2,$3,$4,$5,'Disposable Task 3 budget test')`,
          [owner, quote.id, decision.receiptId, pdf.receipt, manager],
        );
        const ready = await guidedQuotationIssue(owner, quote.id);
        if (ready.status !== "ready") throw Error("Expected issuance eligibility");
        if (stage === "ready") return { quote, url: ready.reviewUrl };
        const issued = await guidedQuotationIssue(owner, quote.id, {
          digest: ready.digest,
          expires,
        });
        if (issued.status !== "issued") throw Error("Expected verified issuance");
        if (stage === "issued")
          return { quote, url: origin + "/api/guided-quotation-send?id=" + quote.id };
        if (stage === "follow-up") {
          await recordManualSend(owner, quote.id, {
            review: { digest: issued.reviewDigest, expires },
            channel: "email",
            reportedSentAt: new Date().toISOString(),
            followUpDate: today,
            expectedSendId: "none",
            idempotencyKey: randomUUID(),
          });
          return { quote, url: origin + "/api/guided-quotation-outcome?id=" + quote.id };
        }
        vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "false");
        const accepted = await acceptQuoteCommand(accounting!, {
          id: quote.id,
          issuedVersionId: issued.versionId,
          acceptanceEvidence: { reference: "Disposable signed acceptance" },
        });
        vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "true");
        if (stage === "completed") {
          const sheets = await import("@/server/repositories/job-sheets");
          const sheetId = accepted.jobSheet.id;
          const accountingId = accounting!.actor.profileId;
          await sheets.updateJobSheetHeader(
            sheetId,
            {
              accountingOwner: accountingId,
              poNumber: "Disposable PO",
              noPoReason: null,
              clientOrder: null,
              billingInstructions: "Disposable billing schedule",
            },
            accountingId,
          );
          const { portions } = await sheets.getJobSheet(sheetId);
          await sheets.replaceJobSheetPortions(
            sheetId,
            portions.map((part) => ({
              ...part,
              description: part.description ?? "",
              target_invoice_date: today,
            })),
          );
          await sheets.acceptJobSheet(sheetId, { accepted_by: accountingId });
        }
        return { quote };
      }
      const check = async ({ quote, url }: Awaited<ReturnType<typeof fixture>>) => {
        const result = await getSalesActionCentre(sales, {
          ...actions,
          reference: quote.reference,
        });
        const legacy = await call({ view: "deals", reference: quote.reference });
        expect(legacy.partial).toBe(false);
        if (stage === "ready") expect(legacy.items[0].issue_url).toBe(url);
        if (stage === "issued") expect(legacy.items[0].send_url).toBe(url);
        if (stage === "follow-up") expect(legacy.items[0].outcome_url).toBe(url);
        if (stage === "completed") {
          expect(result.items).toEqual([]);
        } else {
          expect(result.items).toHaveLength(1);
          expect(result.items[0].link?.url).toBe(url);
          if (stage === "accepted") expect(result.items[0].reason).toBe("Complete the handoff");
          if (stage === "follow-up") expect(result.items[0].urgency).toBe("due_now");
        }
      };
      const first = await fixture(1);
      const one = await measure(() => getSalesActionCentre(sales, actions));
      const second = await fixture(2);
      const third = await fixture(3);
      const three = await measure(() => getSalesActionCentre(sales, actions));
      expect.soft(three.queries, stage + " query count").toBe(one.queries);
      expect([one.transactions, three.transactions]).toEqual([1, 1]);
      await check(first);
      await check(second);
      await check(third);
      expect((await call(actions)).items).toEqual(three.page.items);
      if (stage === "ready" || stage === "issued" || stage === "follow-up") {
        const capability = stage === "ready" ? "quotes.issue" : "quotes.update";
        const {
          rows: [override],
        } = await pool().query(
          `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
           values($1,$2,'deny','quote',$3,'Disposable issuance capability denial',$4) returning id`,
          [owner, capability, first.quote.id, manager],
        );
        try {
          const deniedPage = await getSalesActionCentre(sales, {
            ...actions,
            reference: first.quote.reference,
          });
          expect(deniedPage.partial).toBe(false);
          expect(deniedPage.items[0]?.link).toBeUndefined();
          await check(third);
        } finally {
          await pool().query("delete from permission_overrides where id=$1", [override.id]);
        }
        await check(first);
      }
    },
    60000,
  );

  it("keeps private draft reviewer verification flat and scoped to each persisted draft", async () => {
    vi.stubEnv("CLIENTOPS_CAMPAIGN_BRIEFS", "true");
    vi.stubEnv("CLIENTOPS_QUOTATION_DRAFTS", "true");
    const owner = sales.actor.profileId;
    const leads = await import("@/server/commands/lead-draft.server");
    const briefs = await import("@/server/commands/campaign-brief.server");
    const quotes = await import("@/server/commands/quotation-draft.server");
    const reviewId = (url: string) => new URL(url).searchParams.get("id")!;
    async function privateQuote(index: number) {
      const company = "Disposable private draft " + index;
      const lead = await leads.prepareLeadDraft(owner, {
        company,
        source: "email",
        enquiry: "Plan invitations",
        next_step: "Confirm attendance",
      });
      const savedLead = await leads.reviewLeadDraft(owner, reviewId(lead.review_url), "save");
      const brief = await briefs.prepareCampaignBrief(owner, {
        lead_receipt: savedLead.receipt!,
        title: "Webinar registration",
        objective: "Increase registrations",
        audience: "Opted-in prospects",
        deliverables: "One invitation and a reminder",
        timeline: "Two weeks",
        kpis: "Registrations and attendance",
        budget: "To confirm",
        email_subject: "Join the webinar",
        email_body: "Reserve a place at the link.",
        whatsapp_message: "Register at the link. Reply STOP to opt out.",
        reminders: "Remind registrants",
        registration_plan: "Deduplicate registrations",
        attendance_plan: "Reconcile attendees by registration",
        open_questions: "Confirm date and target",
      });
      const savedBrief = await briefs.reviewCampaignBrief(
        owner,
        reviewId(brief.review_url),
        "save",
      );
      const preview = await quotes.prepareQuotation(owner, {
        campaign_receipt: savedBrief.receipt!,
        business_unit: "fimmick",
        currency: "HKD",
        valid_days: 30,
        payment_terms: "Confirm before issue",
        exclusions: "No sending",
        rights: "One webinar",
        lines: [
          {
            service: "Email copy",
            description: "One email invitation",
            quantity: 1,
            unit_price: 3000,
            discount: 0,
            reason: "Disposable private price",
          },
        ],
      });
      if (!preview.review_url) throw Error("Missing private quotation review");
      const saved = await quotes.reviewQuotation(owner, reviewId(preview.review_url), "submit");
      expect(saved.status).toBe("pending_manager");
      return { company, id: saved.quotationId! };
    }
    const first = await privateQuote(1);
    const one = await measure(() => getSalesActionCentre(sales, actions));
    const second = await privateQuote(2);
    const third = await privateQuote(3);
    const many = await measure(() => getSalesActionCentre(sales, actions));
    expect(many.queries).toBe(one.queries);
    expect(many.transactions).toBe(1);
    expect(many.page.items).toHaveLength(3);
    expect(many.page.items.map((item) => item.title)).toEqual(
      expect.arrayContaining([first.company, second.company, third.company]),
    );
    for (const item of many.page.items)
      expect(item).toMatchObject({ owner: "Manager", reason: "Pending manager decision" });
    expect((await call(actions)).items).toEqual(many.page.items);

    await pool().query(
      `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
         values($1,'approvals.decide','deny','private_quotation',$2,'Disposable scoped reviewer denial',$3)`,
      [manager, second.id, owner],
    );
    const restricted = await getSalesActionCentre(sales, actions);
    expect(restricted.items.find((item) => item.title === second.company)).toMatchObject({
      owner: "You",
      reason: "Reviewer needs attention",
    });
    expect(restricted.items.find((item) => item.title === third.company)).toMatchObject({
      owner: "Manager",
      reason: "Pending manager decision",
    });
  }, 30000);

  it("marks a failed reader partial and preserves surviving items in the PostgreSQL snapshot", async () => {
    const quote = await draft("partial");
    connection.failTasks = true;
    const result = await getSalesActionCentre(sales, { ...actions, reference: quote.reference });
    expect(result).toMatchObject({ partial: true, unavailable_sources: ["tasks"], total: 1 });
    const missing = await getSalesActionCentre(sales, { ...actions, reference: "0".repeat(24) });
    expect(missing).toMatchObject({
      partial: true,
      unavailable_sources: ["tasks"],
      total: 0,
      items: [],
      notice: "Could not verify this item. Refresh your briefing.",
    });
  });

  it("gates the native read by cutover, active Sales identity and capability", async () => {
    const owner = sales.actor.profileId;
    expect(canUseSalesActionCentre(sales)).toBe(true);
    await expect(getSalesGuide(await actor("sales"), guide)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    const denied: RequestAuthorization = {
      ...sales,
      overrides: [
        {
          profileId: owner,
          capability: "agents.run",
          effect: "deny",
          resourceType: null,
          resourceId: null,
          departmentId: null,
          teamId: null,
          expiresAt: null,
          revokedAt: null,
        },
      ],
    };
    const wrongProfile = { ...sales, session: (await actor("sales")).session };
    for (const ctx of [denied, wrongProfile, await actor("manager")]) {
      expect(canUseSalesActionCentre(ctx)).toBe(false);
      await expect(getSalesActionCentre(ctx, actions)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(getSalesGuide(ctx, guide)).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "false");
    expect(canUseSalesActionCentre(sales)).toBe(false);
    await expect(getSalesActionCentre(sales, actions)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(getSalesGuide(sales, guide)).rejects.toMatchObject({ code: "FORBIDDEN" });
    vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
    await pool().query("update profiles set status='deactivated' where id=$1", [owner]);
    await expect(getSalesActionCentre(sales, actions)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(getSalesGuide(sales, guide)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
