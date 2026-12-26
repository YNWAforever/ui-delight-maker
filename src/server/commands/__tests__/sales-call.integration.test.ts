import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, types } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as leadAccess from "@/server/mcp/lead-draft-access.server";
import * as browserAuth from "@/lib/auth/neon-auth.server";
import { salesCallPage } from "@/server/mcp/sales-call-page.server";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { briefingDay } from "@/lib/sales-briefing";
import type { Profile } from "@/lib/types";
import type { Queryable } from "@/server/db/neon.server";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
import {
  loadAuthorizationForProfile,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { prepareSalesCall, reviewSalesCall, getCallReceipt } from "../sales-call.server";
import { confirmSalesCall } from "../call-log.server";
import {
  getBriefing,
  getSalesActionCentre,
  getSalesGuide,
  readRankedSalesActions,
} from "@/server/native-ops/briefing.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import { handleMcpRequest, resetMcpRateLimitForTests } from "@/server/mcp/protocol.server";
import { createCampaignFollowUpTasks } from "@/server/repositories/campaign-follow-ups";

const holder = vi.hoisted(() => ({ pool: null as Pool | null }));
const db = () => holder.pool!;
vi.mock("@/server/db/neon.server", () => ({
  query: async <T>(sql: string, values: readonly unknown[] = [], connection?: Queryable) =>
    (await (connection ?? db()).query(sql, [...values])).rows as T[],
  queryOne: async <T>(sql: string, values: readonly unknown[] = [], connection?: Queryable) =>
    ((await (connection ?? db()).query(sql, [...values])).rows[0] as T | undefined) ?? null,
  transaction: async <T>(work: (connection: Queryable) => Promise<T>) => {
    const client = await db().connect();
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

const origin = "https://clientops-uat-20260930.vercel.app";
const clientId = "task3-actions-reader";
const enabled = Boolean(process.env.DATABASE_TEST_URL);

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
    CLIENTOPS_SALES_CALL_LOG: "true",
    CLIENTOPS_SALES_PILOT: "true",
    CLIENTOPS_DEAL_FOLLOW_UP: "false",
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

async function newSales() {
  const id = "n4-sales-" + randomUUID();
  const { rows } = await db().query<Profile>(
    "insert into profiles(id,email,name,role,status,timezone) values($1,$2,$1,'sales','active','Asia/Singapore') returning *",
    [id, id + "@example.invalid"],
  );
  return loadAuthorizationForProfile(rows[0]);
}
async function newLead(owner: string, label: string, daysOld = 9, next?: string) {
  const id = randomUUID();
  await db().query(
    `insert into leads(id,company_name,assigned_to,status,created_at,qualification_data)
     values($1,$2,$3,'new',now()-($4::int*interval '1 day'),$5::jsonb)`,
    [
      id,
      "N4 " + label + " " + id.slice(0, 6),
      owner,
      daysOld,
      next ? JSON.stringify({ next_action: next }) : null,
    ],
  );
  return id;
}
async function engagement(owner: string, label: string, day?: number | null) {
  const client = randomUUID();
  const product = randomUUID();
  const id = randomUUID();
  await db().query(
    "insert into clients(id,company_name,account_owner,account_id) values($1,$2,$3,null)",
    [client, "N4 client " + label + " " + client.slice(0, 6), owner],
  );
  await db().query("insert into products(id,name,billing_type) values($1,$2,'retainer')", [
    product,
    "N4 product " + label + " " + product.slice(0, 6),
  ]);
  await db().query(
    `insert into engagements(id,client_id,product_id,owner,billing_period,start_date,renewal_date,status,value,last_touch_at)
     values($1,$2,$3,$4,'monthly',(now() at time zone 'Asia/Singapore')::date,
       case when $5::int is null then null else (now() at time zone 'Asia/Singapore')::date+$5::int end,
       'active',12000,now())`,
    [id, client, product, owner, day === undefined ? null : day],
  );
  return id;
}
async function rank(ctx: RequestAuthorization) {
  const client = await db().connect();
  try {
    await client.query("begin");
    const {
      rows: [clock],
    } = await client.query<{ at: Date; timezone: string | null }>(
      "select now() at,timezone from profiles where id=$1",
      [ctx.actor.profileId],
    );
    const now = new Date(clock.at).toISOString();
    const result = await readRankedSalesActions(
      ctx,
      { now, ...briefingDay(now, clock.timezone) },
      client as unknown as Queryable,
    );
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function issuedQuote(owner: string, lead: string, offset: number, parent?: string) {
  const id = randomUUID();
  const version = randomUUID();
  const {
    rows: [quote],
  } = await db().query(
    `insert into quotes(id,number,lead_id,status,valid_until,created_by,total_value,currency,parent_quote_id)
     values($1,$2,$3,'sent',(now() at time zone 'Asia/Singapore')::date+$4::int,$5,2500,'HKD',$6)
     returning valid_until::text`,
    [id, "N4-QUOTE-" + id.slice(0, 8), lead, offset, owner, parent ?? null],
  );
  await db().query(
    `insert into quote_versions(id,quote_id,version_number,reason,snapshot,created_by)
     values($1,$2,1,'issued',$3::jsonb,$4)`,
    [
      version,
      id,
      JSON.stringify({ id, valid_until: quote.valid_until, currency: "HKD", total_value: 2500 }),
      owner,
    ],
  );
  await db().query("update quotes set issued_version_id=$2 where id=$1", [id, version]);
  return { id, version, due: quote.valid_until as string };
}

describe.runIf(enabled)("N4 owner-confirmed sales calls on isolated PostgreSQL", () => {
  beforeAll(async () => {
    holder.pool = new Pool({
      connectionString: process.env.DATABASE_TEST_URL,
      types: {
        getTypeParser: ((oid: number, format?: "text" | "binary") =>
          oid === 1700 ? Number : types.getTypeParser(oid, format)) as typeof types.getTypeParser,
      },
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
  }, 60_000);
  beforeEach(() => {
    resetMcpRateLimitForTests();
    vi.spyOn(leadAccess, "leadConsent").mockResolvedValue("a".repeat(64));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await holder.pool?.end();
  });

  it("ranks stale leads, expiring quotes and only renewals within 60 days", async () => {
    const ctx = await newSales();
    const owner = ctx.actor.profileId;
    enable(owner);
    await newLead(owner, "stale", 8);
    const quoteLead = await newLead(owner, "quotes", 1);
    for (const offset of [-1, 0, 60, 61]) await issuedQuote(owner, quoteLead, offset);
    for (const offset of [-1, 0, 30, 31, 60, 61, null])
      await engagement(owner, String(offset), offset);
    const { ranked } = await rank(ctx);
    const stale = ranked.find((item) => item.kind === "lead" && item.reason.includes("8 days"));
    expect(stale).toMatchObject({
      kind: "lead",
      call_log_target: "lead",
      reason: expect.stringMatching(/8 days/),
    });
    const quotes = ranked.filter((item) => item.call_log_target === "quote");
    expect(quotes).toHaveLength(2);
    expect(quotes.map((item) => item.amount)).toEqual([
      { currency: "HKD", value: 2500 },
      { currency: "HKD", value: 2500 },
    ]);
    expect(quotes.map((item) => item.why_now)).toEqual([
      "Due today",
      "Upcoming on " + quotes[1].due,
    ]);
    const renewals = ranked.filter(
      (item) => item.kind === "renewal" && item.call_log_target === "engagement",
    );
    expect(renewals).toHaveLength(5);
    expect(renewals.map((item) => item.last_contact)).toEqual(Array(5).fill(expect.any(String)));
    const queue = await getSalesActionCentre(ctx, { view: "actions" });
    expect(queue).toMatchObject({ partial: false, call_logging: true });
    const guide = await getSalesGuide(ctx, { view: "guide" });
    expect(guide.status).toBe("ok");
    expect(guide.items.map(({ reference }) => reference)).toEqual(
      queue.items.slice(0, 3).map(({ reference }) => reference),
    );
  });

  it("tracks an inline renewal confirmation as a promised follow-up", async () => {
    const ctx = await newSales();
    const owner = ctx.actor.profileId;
    enable(owner);
    const target = await engagement(owner, "inline renewal", 8);
    const before = await rank(ctx);
    expect(
      before.ranked.some(
        (item) =>
          item.kind === "renewal" &&
          before.winners.get(item.reference)?.sales_action?.work?.id === target,
      ),
    ).toBe(true);
    const due = (
      await db().query("select ((now() at time zone 'Asia/Singapore')::date+3)::text due")
    ).rows[0].due as string;
    const saved = await confirmSalesCall(ctx, {
      engagementId: target,
      note: "Owner confirmed renewal call.",
      nextDate: due,
      idempotencyKey: randomUUID(),
    });
    expect(saved).toMatchObject({ engagementId: target, nextDate: due });
    const after = await rank(ctx);
    expect(
      after.ranked.some(
        (item) =>
          ["renewal", "inactivity"].includes(item.kind) &&
          after.winners.get(item.reference)?.sales_action?.work?.id === target,
      ),
    ).toBe(false);
    expect(after.ranked).toContainEqual(
      expect.objectContaining({
        reference: refFor(owner, "task:" + saved.taskId),
        kind: "task",
        due,
        reason: "Promised follow-up after a recorded call",
      }),
    );
  });

  it("keeps a legacy confirmed lead call as the contact anchor after its task closes", async () => {
    const ctx = await newSales();
    const owner = ctx.actor.profileId;
    enable(owner);
    const lead = await newLead(owner, "legacy lead contact", 30);
    const prior = await rank(ctx);
    expect(
      prior.ranked.find(
        (item) =>
          item.kind === "lead" &&
          prior.winners.get(item.reference)?.sales_action?.work?.id === lead,
      ),
    ).toMatchObject({ reason: expect.stringMatching(/No recorded contact/) });
    const due = (
      await db().query("select ((now() at time zone 'Asia/Singapore')::date+3)::text due")
    ).rows[0].due as string;
    const saved = await confirmSalesCall(ctx, {
      leadId: lead,
      note: "Legacy lead call confirmed today.",
      occurredAt: new Date().toISOString(),
      nextDate: due,
      idempotencyKey: randomUUID(),
    });
    await db().query("update tasks set status='done' where id=$1", [saved.taskId]);
    const after = await rank(ctx);
    const contact = after.ranked.find(
      (item) =>
        item.kind === "lead" && after.winners.get(item.reference)?.sales_action?.work?.id === lead,
    );
    expect(contact).toMatchObject({ kind: "lead", reason: "No recorded next step" });
    expect(contact?.reason).not.toMatch(/No recorded contact/);
  });

  it("never promotes an unissued or superseded quotation and invalidates its old call review", async () => {
    const ctx = await newSales();
    const owner = ctx.actor.profileId;
    enable(owner);
    const lead = await newLead(owner, "replacement");
    const original = await issuedQuote(owner, lead, 2);
    await db().query(
      `insert into quotes(lead_id,status,valid_until,created_by,total_value,currency)
       values($1,'sent',current_date,$2,2500,'HKD')`,
      [lead, owner],
    );
    const earlier = (await rank(ctx)).ranked.filter((row) => row.call_log_target === "quote");
    expect(earlier).toHaveLength(1);
    const pending = await prepareSalesCall(ctx, {
      action_reference: earlier[0].reference,
      outcome: "connected",
      summary: "Buyer asked about the issued quotation.",
      occurred_at: new Date().toISOString(),
      next_task_title: "Follow up on quotation",
      next_due_date: original.due,
    });
    const replacement = await issuedQuote(owner, lead, 15, original.id);
    const current = (await rank(ctx)).ranked.filter((row) => row.call_log_target === "quote");
    expect(current).toHaveLength(1);
    expect(current[0]).toMatchObject({ reference: earlier[0].reference, due: replacement.due });
    expect(current[0].link?.url).toBe("/quotes/" + replacement.id);
    await expect(reviewSalesCall(owner, pending.review_id, "save")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(
      (await db().query("select count(*)::int n from sales_call_logs where actor_id=$1", [owner]))
        .rows[0].n,
    ).toBe(0);
  });

  it("leaves an issued quotation with a guided send to its existing workflow", async () => {
    const ctx = await newSales();
    const owner = ctx.actor.profileId;
    enable(owner);
    const lead = await newLead(owner, "managed quotation");
    const quote = await issuedQuote(owner, lead, 5);
    const brief = randomUUID();
    const receipt = randomUUID();
    await db().query("insert into sales_briefs(id,lead_id,created_by) values($1,$2,$3)", [
      brief,
      lead,
      owner,
    ]);
    await db().query(
      "insert into command_receipts(id,scope,actor_id,idempotency_key,request_hash,result) values($1,'n4.test',$2,$3,'disposable','{}')",
      [receipt, owner, randomUUID()],
    );
    await db().query(
      `insert into guided_quotation_sends(quote_id,brief_id,version_id,owner_id,channel,reported_sent_at,receipt_id)
       values($1,$2,$3,$4,'email',now(),$5)`,
      [quote.id, brief, quote.version, owner, receipt],
    );
    expect((await rank(ctx)).ranked.some((item) => item.call_log_target === "quote")).toBe(false);
  });

  it("retains legacy lead reminders and does not hide a stale lead behind an undated task", async () => {
    const ctx = await newSales();
    const other = await newSales();
    const owner = ctx.actor.profileId;
    enable(owner);
    const lead = await newLead(owner, "undated promise");
    await newLead(other.actor.profileId, "nonpilot lead");
    expect((await getBriefing(ctx, {})).items).toContainEqual(
      expect.objectContaining({ kind: "lead", reason: "No recorded next step" }),
    );
    await db().query("insert into tasks(title,assigned_to,lead_id) values('Undated',$1,$2)", [
      owner,
      lead,
    ]);
    expect((await rank(ctx)).ranked).toContainEqual(
      expect.objectContaining({ kind: "lead", call_log_target: "lead" }),
    );
    expect((await rank(other)).ranked).toContainEqual(
      expect.objectContaining({ kind: "lead", reason: "No recorded next step" }),
    );
  });

  it("creates one dated Sales handoff for matched attendees and excludes held, unmatched and session-managed rows", async () => {
    const ctx = await newSales();
    const owner = ctx.actor.profileId;
    const marketer = await newSales();
    enable(owner);
    const campaign = randomUUID();
    const account = randomUUID();
    const session = randomUUID();
    const heldEmail = `n4-held-${account}@example.invalid`;
    await db().query(
      "insert into campaigns(id,name,owner,type,status) values($1,'N4 event',$2,'webinar','active')",
      [campaign, marketer.actor.profileId],
    );
    await db().query("insert into accounts(id,name,account_owner) values($1,$2,$3)", [
      account,
      "N4 campaign account " + account.slice(0, 6),
      owner,
    ]);
    await db().query(
      `insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values
       ($1,$2,'Other managed session',now()-interval '2 hours',now()-interval '1 hour','Asia/Singapore')`,
      [session, campaign],
    );
    const members = new Map<string, string>();
    for (const kind of ["eligible", "held", "unmatched", "session"]) {
      const member = randomUUID();
      const contact = kind === "unmatched" ? null : randomUUID();
      if (contact)
        await db().query(
          "insert into account_contacts(id,account_id,name,email) values($1,$2,'Matched contact',$3)",
          [contact, account, kind === "held" ? heldEmail : null],
        );
      await db().query(
        `insert into campaign_members(id,campaign_id,account_id,contact_id,follow_up_owner)
         values($1,$2,$3,$4,$5)`,
        [member, campaign, kind === "unmatched" ? null : account, contact, owner],
      );
      members.set(kind, member);
    }
    await db().query(
      `insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance)
       values($1,$2,$3,'registered','attended')`,
      [session, campaign, members.get("session")],
    );
    await db().query(
      `insert into command_receipts(scope,actor_id,idempotency_key,request_hash,result)
       values('n4.test',$1,$2,'disposable','{}')`,
      [owner, randomUUID()],
    );
    const review = randomUUID();
    const task = randomUUID();
    const receipt = (
      await db().query("select id from command_receipts where scope='n4.test' and actor_id=$1", [
        owner,
      ])
    ).rows[0].id;
    await db().query(
      "insert into tasks(id,title,status,assigned_to) values($1,'Disposable consultation','done',$2)",
      [task, owner],
    );
    await db().query(
      `insert into callback_task_links(task_id,historical_link_receipt_id,actor_id,campaign_id,session_id,member_id)
       values($1,$2,$3,$4,$5,$6)`,
      [task, receipt, owner, campaign, session, members.get("session")],
    );
    await db().query(
      `insert into callback_outcome_reviews(id,task_id,actor_id,consent_digest,state,expires_at,receipt_id)
       values($1,$2,$3,$4,'saved',now()+interval '1 hour',$5)`,
      [review, task, owner, "a".repeat(64), receipt],
    );
    await db().query(
      `insert into callback_contact_holds(review_id,member_id,channel,endpoint_digest)
       values($1,$2,'email',encode(sha256(convert_to($3,'UTF8')),'hex'))`,
      [review, members.get("session"), heldEmail],
    );
    const heldLead = await newLead(owner, "held direct contact");
    await db().query(
      `update leads set account_id=$2, contact_id=(select contact_id from campaign_members where id=$3)
       where id=$1`,
      [heldLead, account, members.get("held")],
    );
    expect((await rank(ctx)).ranked.some((item) => item.call_log_target === "lead")).toBe(false);
    const due = (await db().query("select (now() at time zone 'Asia/Singapore')::date::text due"))
      .rows[0].due;
    const input = { campaignId: campaign, actorId: marketer.actor.profileId };
    await expect(createCampaignFollowUpTasks(input)).rejects.toThrow(/due date/);
    const outcomes = await Promise.all([
      createCampaignFollowUpTasks({ ...input, dueDate: due }),
      createCampaignFollowUpTasks({ ...input, dueDate: due }),
    ]);
    expect(outcomes.map((row) => row.createdTasks).sort()).toEqual([0, 1]);
    const {
      rows: [handoff],
    } = await db().query(
      `select l.member_id,t.id,t.assigned_to,t.due_date::text from campaign_sales_task_links l
       join tasks t on t.id=l.task_id where t.assigned_to=$1`,
      [owner],
    );
    expect(handoff).toMatchObject({
      member_id: members.get("eligible"),
      assigned_to: owner,
      due_date: due,
    });
    expect((await rank(ctx)).ranked).toContainEqual(
      expect.objectContaining({
        reference: refFor(owner, "task:" + handoff.id),
        kind: "task",
        reason: "Task due today",
      }),
    );
  });

  it("keeps N4 readers and browser preparation inactive without its release flag", async () => {
    const ctx = await newSales();
    enable(ctx.actor.profileId);
    vi.stubEnv("CLIENTOPS_SALES_CALL_LOG", "false");
    await newLead(ctx.actor.profileId, "flag-off");
    const { ranked } = await rank(ctx);
    expect(
      ranked.every((item) => item.call_log_target === undefined && item.last_contact === undefined),
    ).toBe(true);
    await expect(
      prepareSalesCall(ctx, {
        outcome: "connected",
        summary: "Fact",
        occurred_at: new Date().toISOString(),
        next_task_title: "Follow up",
        next_due_date: "2099-01-01",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("commits one confirmed call and dated task atomically, preserves replay and unrelated clocks", async () => {
    const ctx = await newSales();
    const owner = ctx.actor.profileId;
    enable(owner);
    const lead = await newLead(owner, "call");
    const unrelated = await engagement(owner, "unrelated", 45);
    const before = (
      await db().query("select last_touch_at,next_action from engagements where id=$1", [unrelated])
    ).rows[0];
    const signal = (await rank(ctx)).ranked.find((item) => item.call_log_target === "lead")!;
    const facts = {
      action_reference: signal.reference,
      outcome: "connected" as const,
      summary: "  Spoke with buyer. Revised scope requested; call Friday.  ",
      occurred_at: new Date(Date.now() - 3600_000).toISOString(),
      next_task_title: "Call buyer Friday",
      next_due_date: (
        await db().query("select ((now() at time zone 'Asia/Singapore')::date+3)::text due")
      ).rows[0].due,
    };
    const prepared = await prepareSalesCall(ctx, facts);
    expect(prepared).toMatchObject({
      status: "awaiting_browser",
      saved: false,
      preview: { target_kind: "lead", outcome: "connected" },
    });
    expect(await prepareSalesCall(ctx, facts)).toMatchObject({ review_id: prepared.review_id });
    const pending = (
      await db().query("select sealed,state from sales_call_reviews where id=$1", [
        prepared.review_id,
      ])
    ).rows[0];
    expect(pending.state).toBe("pending");
    expect(pending.sealed).not.toContain("Spoke with buyer");
    expect(
      (await db().query("select count(*)::int n from tasks where lead_id=$1", [lead])).rows[0].n,
    ).toBe(0);
    const preview = await reviewSalesCall(owner, prepared.review_id);
    expect(preview).toMatchObject({
      kind: "preview",
      outcome: "connected",
      next_task_title: "Call buyer Friday",
    });
    const [saved, duplicate] = await Promise.all([
      reviewSalesCall(owner, prepared.review_id, "save"),
      reviewSalesCall(owner, prepared.review_id, "save"),
    ]);
    expect(saved).toMatchObject({ kind: "saved", receipt: expect.any(String) });
    if (saved.kind !== "saved") throw new Error("expected saved");
    expect(duplicate).toEqual(saved);
    expect(await reviewSalesCall(owner, prepared.review_id, "save")).toEqual(saved);
    const receipt = await getCallReceipt(owner, saved.receipt);
    expect(receipt).toMatchObject({
      status: "saved",
      receipt: saved.receipt,
      outcome: "connected",
      task_status: "open",
      task_due_date: facts.next_due_date,
      target_kind: "lead",
    });
    const { task_id: taskId } = receipt as Awaited<ReturnType<typeof getCallReceipt>> & {
      task_id: string;
    };
    expect(
      (
        await db().query(
          "select assigned_to,lead_id,due_date::text,status,title from tasks where id=$1",
          [taskId],
        )
      ).rows[0],
    ).toEqual({
      assigned_to: owner,
      lead_id: lead,
      due_date: facts.next_due_date,
      status: "open",
      title: "Call buyer Friday",
    });
    expect(
      (
        await db().query(
          "select outcome,summary,occurred_at is not null held,target_kind from sales_call_logs where actor_id=$1",
          [owner],
        )
      ).rows,
    ).toEqual([
      { outcome: "connected", summary: facts.summary.trim(), held: true, target_kind: "lead" },
    ]);
    expect(
      (
        await db().query(
          "select qualification_data->>'next_action' action from leads where id=$1",
          [lead],
        )
      ).rows[0].action,
    ).toBe("Call buyer Friday");
    expect(
      (
        await db().query("select last_touch_at,next_action from engagements where id=$1", [
          unrelated,
        ])
      ).rows[0],
    ).toEqual(before);
    expect(
      (
        await db().query(
          "select count(*)::int n from command_receipts where actor_id=$1 and scope='sales.call_log'",
          [owner],
        )
      ).rows[0].n,
    ).toBe(1);
    const reloaded = (await rank(ctx)).ranked;
    expect(reloaded.some((item) => item.reference === signal.reference)).toBe(false);
    expect(
      reloaded.find((item) => item.reference === refFor(owner, "task:" + taskId)),
    ).toMatchObject({
      kind: "task",
      due: facts.next_due_date,
      reason: "Promised follow-up after a recorded call",
    });
    const other = await newSales();
    await db().query("update leads set assigned_to=$2 where id=$1", [lead, other.actor.profileId]);
    expect(
      (await rank(ctx)).ranked.some((item) => item.reference === refFor(owner, "task:" + taskId)),
    ).toBe(false);
    await expect(getCallReceipt(owner, saved.receipt)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db().query("update leads set assigned_to=$2 where id=$1", [lead, owner]);
    await db().query("update tasks set status='done' where id=$1", [taskId]);
    expect((await rank(ctx)).ranked.some((item) => item.reference === signal.reference)).toBe(
      false,
    );
  });

  it("requires a due date, accepts a backdated call and keeps general notes off engagement clocks", async () => {
    const ctx = await newSales();
    const owner = ctx.actor.profileId;
    enable(owner);
    const engagementId = await engagement(owner, "general", 35);
    const before = (
      await db().query("select last_touch_at,next_action from engagements where id=$1", [
        engagementId,
      ])
    ).rows[0];
    const due = (
      await db().query("select ((now() at time zone 'Asia/Singapore')::date+2)::text due")
    ).rows[0].due;
    const yesterday = (
      await db().query("select ((now() at time zone 'Asia/Singapore')::date-1)::text due")
    ).rows[0].due;
    const future = new Date(Date.now() + 3600_000).toISOString();
    await expect(
      prepareSalesCall(ctx, {
        outcome: "connected",
        summary: "x",
        occurred_at: future,
        next_task_title: "Later",
        next_due_date: due,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(
      prepareSalesCall(ctx, {
        outcome: "connected",
        summary: "x",
        occurred_at: new Date().toISOString(),
        next_task_title: "Later",
        next_due_date: yesterday,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    const prepared = await prepareSalesCall(ctx, {
      outcome: "connected",
      summary: "Backdated factual note with no target.",
      occurred_at: new Date(Date.now() - 20 * 86400000).toISOString(),
      next_task_title: "Renew general follow-up",
      next_due_date: due,
    });
    expect(prepared.preview).toMatchObject({
      target_kind: "general",
      target_label: expect.stringMatching(/General note/),
    });
    const saved = await reviewSalesCall(owner, prepared.review_id, "save");
    if (saved.kind !== "saved") throw new Error("expected saved");
    const receipt = (await getCallReceipt(owner, saved.receipt)) as {
      task_id: string;
      status: string;
    };
    expect(receipt.status).toBe("saved");
    expect(
      (
        await db().query(
          "select assigned_to,lead_id,client_id,due_date::text from tasks where id=$1",
          [receipt.task_id],
        )
      ).rows[0],
    ).toEqual({ assigned_to: owner, lead_id: null, client_id: null, due_date: due });
    expect(
      (
        await db().query(
          "select occurred_at < now()-interval '19 days' old from sales_call_logs where task_id=$1",
          [receipt.task_id],
        )
      ).rows[0].old,
    ).toBe(true);
    expect(
      (
        await db().query("select last_touch_at,next_action from engagements where id=$1", [
          engagementId,
        ])
      ).rows[0],
    ).toEqual(before);
  });

  it("uses the signed browser confirmation and touches only the selected engagement", async () => {
    const ctx = await newSales();
    const owner = ctx.actor.profileId;
    enable(owner);
    const target = await engagement(owner, "browser", 8);
    const other = randomUUID();
    await db().query(
      `insert into engagements(id,client_id,product_id,owner,billing_period,start_date,renewal_date,status,last_touch_at)
       select $2,client_id,product_id,owner,billing_period,start_date,renewal_date+5,status,now()-interval '10 days'
       from engagements where id=$1`,
      [target, other],
    );
    await db().query("update engagements set last_touch_at=now()-interval '12 days' where id=$1", [
      target,
    ]);
    const oldContact = (
      await db().query("select last_touch_at from engagements where id=$1", [other])
    ).rows[0];
    const { ranked, winners } = await rank(ctx);
    const chosen = ranked.find(
      (row) => winners.get(row.reference)?.sales_action?.work?.id === target,
    )!;
    const occurred = new Date(Date.now() - 60_000);
    const due = ranked.find((row) => row.reference === chosen.reference)!.due!;
    const prepared = await prepareSalesCall(ctx, {
      action_reference: chosen.reference,
      outcome: "connected",
      summary: "Buyer asked for <revised> scope.",
      occurred_at: occurred.toISOString(),
      next_task_title: "Follow up on scope",
      next_due_date: due,
    });
    const session = vi.spyOn(browserAuth, "getNeonAuthSession").mockResolvedValue({
      ...ctx.session,
      session: { id: "disposable-sales-session" },
    });
    const get = () => salesCallPage(new Request(prepared.review_url));
    const ready = await get();
    const html = await ready.text();
    expect(ready.status).toBe(200);
    expect(ready.headers.get("cache-control")).toContain("no-store");
    expect(html).toContain("Buyer asked for &lt;revised&gt; scope.");
    const csrf = html.match(/name="csrf" value="([0-9a-f]{64})"/)![1];
    const post = (site: string, proof: string) =>
      salesCallPage(
        new Request(prepared.review_url, {
          method: "POST",
          headers: { origin: site },
          body: new URLSearchParams({ action: "save", csrf: proof }),
        }),
      );
    expect((await post("https://example.invalid", csrf)).status).toBe(403);
    expect((await post(origin, "0".repeat(64))).status).toBe(403);
    vi.mocked(leadAccess.leadConsent).mockResolvedValueOnce("b".repeat(64));
    expect((await post(origin, csrf)).status).toBe(403);
    const {
      rows: [override],
    } = await db().query(
      `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
       values($1,'engagements.update','deny','engagement',$2,'N4 clock write denied',$1) returning id`,
      [owner, target],
    );
    expect((await post(origin, csrf)).status).toBe(403);
    await db().query("delete from permission_overrides where id=$1", [override.id]);
    session.mockResolvedValueOnce(null);
    expect((await get()).status).toBe(403);
    expect(
      (await db().query("select count(*)::int n from sales_call_logs where actor_id=$1", [owner]))
        .rows[0].n,
    ).toBe(0);
    expect((await post(origin, csrf)).status).toBe(303);
    expect((await post(origin, csrf)).status).toBe(303);
    const saved = await (await get()).text();
    expect(saved).toContain("Call and follow-up saved");
    expect(saved).toContain("Nothing was sent");
    expect(
      (await db().query("select last_touch_at from engagements where id=$1", [target])).rows[0]
        .last_touch_at,
    ).toEqual(occurred);
    expect(
      (await db().query("select last_touch_at from engagements where id=$1", [other])).rows[0],
    ).toEqual(oldContact);
    const result = await rank(ctx);
    expect(result.ranked.some((row) => row.reference === chosen.reference)).toBe(false);
    expect(
      result.ranked.some(
        (row) => result.winners.get(row.reference)?.sales_action?.work?.id === other,
      ),
    ).toBe(true);
  });

  it("rechecks reassignment, revoked scope and cancellation without creating tasks or receipts", async () => {
    const ctx = await newSales();
    const owner = ctx.actor.profileId;
    const other = await newSales();
    enable(owner);
    await newLead(owner, "reassign");
    const leadB = await newLead(owner, "revoke");
    const signal = (await rank(ctx)).ranked.find((item) => item.call_log_target === "lead")!;
    const due = (
      await db().query("select ((now() at time zone 'Asia/Singapore')::date+1)::text due")
    ).rows[0].due;
    const facts = {
      action_reference: signal.reference,
      outcome: "connected" as const,
      summary: "Factual call",
      occurred_at: new Date().toISOString(),
      next_task_title: "Try next step",
      next_due_date: due,
    };
    const a = await prepareSalesCall(ctx, facts);
    const firstLead = (
      await db().query("select target_key from sales_call_reviews where id=$1", [a.review_id])
    ).rows[0].target_key as string;
    const leadId = firstLead.split(":")[1];
    await db().query("update leads set assigned_to=$2 where id=$1", [
      leadId,
      other.actor.profileId,
    ]);
    await expect(reviewSalesCall(owner, a.review_id, "save")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await db().query("update leads set assigned_to=$2 where id=$1", [leadId, owner]);
    await db().query("update leads set assigned_to=$2 where id=$1", [leadB, other.actor.profileId]);
    expect(
      (
        await db().query(
          "select count(*)::int n from tasks where title='Try next step' and assigned_to=$1",
          [owner],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(
      (
        await db().query(
          "select count(*)::int n from command_receipts where actor_id=$1 and scope='sales.call_log'",
          [owner],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(
      (
        await db().query(
          "select state,sealed is not null sealed from sales_call_reviews where id=$1",
          [a.review_id],
        )
      ).rows[0],
    ).toEqual({ state: "pending", sealed: true });

    await db().query("update leads set assigned_to=$2 where id=$1", [leadB, owner]);
    const b = await prepareSalesCall(ctx, facts);
    await db().query("update sales_call_reviews set state='cancelled',sealed=null where id=$1", [
      b.review_id,
    ]);
    await expect(reviewSalesCall(owner, b.review_id, "save")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(
      (
        await db().query(
          "select count(*)::int n from tasks where title='Try next step' and assigned_to=$1",
          [owner],
        )
      ).rows[0].n,
    ).toBe(0);

    const c = await prepareSalesCall(ctx, facts);
    const revokedLead = (
      await db().query("select target_key from sales_call_reviews where id=$1", [c.review_id])
    ).rows[0].target_key.split(":")[1];
    await db().query(
      "insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by) values($1,'leads.update','deny','lead',$2,'N4 revoked scope test',$1)",
      [owner, revokedLead],
    );
    await expect(reviewSalesCall(owner, c.review_id, "save")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(
      (await db().query("select state from sales_call_reviews where id=$1", [c.review_id])).rows[0]
        .state,
    ).toBe("pending");
    expect(
      (await db().query("select count(*)::int n from sales_call_logs where actor_id=$1", [owner]))
        .rows[0].n,
    ).toBe(0);
  });

  it("rolls the call, task and receipt back together when the task write fails", async () => {
    const ctx = await newSales();
    const owner = ctx.actor.profileId;
    enable(owner);
    await newLead(owner, "rollback");
    const signal = (await rank(ctx)).ranked.find((item) => item.call_log_target === "lead")!;
    const due = (
      await db().query("select ((now() at time zone 'Asia/Singapore')::date+1)::text due")
    ).rows[0].due;
    const prepared = await prepareSalesCall(ctx, {
      action_reference: signal.reference,
      outcome: "connected",
      summary: "Must roll back",
      occurred_at: new Date().toISOString(),
      next_task_title: "Atomic task",
      next_due_date: due,
    });
    await db().query(
      `create or replace function n4_fail_task_insert() returns trigger language plpgsql as $$ begin raise exception 'disposable task write failure'; end $$`,
    );
    await db().query(
      `create trigger n4_fail_task_insert before insert on tasks for each row execute function n4_fail_task_insert()`,
    );
    try {
      await expect(reviewSalesCall(owner, prepared.review_id, "save")).rejects.toThrow(
        /disposable task write failure/,
      );
    } finally {
      await db().query("drop trigger if exists n4_fail_task_insert on tasks");
      await db().query("drop function if exists n4_fail_task_insert()");
    }
    expect(
      (
        await db().query(
          "select state,sealed is not null sealed,receipt_id from sales_call_reviews where id=$1",
          [prepared.review_id],
        )
      ).rows[0],
    ).toEqual({ state: "pending", sealed: true, receipt_id: null });
    expect(
      (
        await db().query(
          "select count(*)::int n from tasks where title='Atomic task' and assigned_to=$1",
          [owner],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(
      (await db().query("select count(*)::int n from sales_call_logs where actor_id=$1", [owner]))
        .rows[0].n,
    ).toBe(0);
    expect(
      (
        await db().query(
          "select count(*)::int n from command_receipts where actor_id=$1 and scope='sales.call_log'",
          [owner],
        )
      ).rows[0].n,
    ).toBe(0);
    const retried = await reviewSalesCall(owner, prepared.review_id, "save");
    expect(retried).toMatchObject({ kind: "saved" });
  });

  it("exposes prepare_call_log and verifies its saved task through get_call_receipt only for the owner", async () => {
    const ctx = await newSales();
    const owner = ctx.actor.profileId;
    enable(owner);
    await newLead(owner, "mcp");
    const signal = (await rank(ctx)).ranked.find((item) => item.call_log_target === "lead")!;
    async function mcp(
      method: "tools/list" | "tools/call",
      params: Record<string, unknown>,
      auth = ctx,
    ) {
      const reply = await handleMcpRequest(
        new Request(origin + "/api/mcp", {
          method: "POST",
          headers: { Authorization: "Bearer disposable-oauth", "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
        {
          resolveToken: async () => null,
          resolveOAuthToken: async () => ({
            authorization: auth,
            token: {
              credential: { kind: "oauth", clientId },
              profileId: auth.actor.profileId,
              tokenName: "N4 fixture",
              scopes: ["read"],
            },
          }),
        },
      );
      expect(reply.status).toBe(200);
      return (await reply.json()).result;
    }
    const listed = await mcp("tools/list", {});
    const names = listed.tools.map((tool: { name: string }) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["prepare_call_log", "get_call_receipt"]));
    const due = (
      await db().query("select ((now() at time zone 'Asia/Singapore')::date+4)::text due")
    ).rows[0].due;
    const args = {
      action_reference: signal.reference,
      outcome: "follow_up",
      summary: "Buyer requested a Friday call.",
      occurred_at: new Date(Date.now() - 3600_000).toISOString(),
      next_task_title: "Friday buyer call",
      next_due_date: due,
    };
    const raw = await mcp("tools/call", { name: "prepare_call_log", arguments: args });
    expect(raw.isError).not.toBe(true);
    const prepared = JSON.parse(raw.content[0].text);
    expect(prepared).toMatchObject({
      status: "awaiting_browser",
      saved: false,
      review_url: origin + "/api/sales-call-review?id=" + prepared.review_id,
    });
    expect(JSON.stringify(prepared)).not.toContain(
      createHash("sha256").update(clientId).digest("hex"),
    );
    const saved = await reviewSalesCall(owner, prepared.review_id, "save");
    if (saved.kind !== "saved") throw new Error("expected saved");
    const rawReceipt = await mcp("tools/call", {
      name: "get_call_receipt",
      arguments: { receipt: saved.receipt },
    });
    const verified = JSON.parse(rawReceipt.content[0].text);
    expect(verified).toMatchObject({
      status: "saved",
      receipt: saved.receipt,
      outcome: "follow_up",
      task_title: "Friday buyer call",
      task_due_date: due,
      task_status: "open",
      task_id: expect.any(String),
    });
    const other = await newSales();
    const denied = await mcp(
      "tools/call",
      { name: "get_call_receipt", arguments: { receipt: saved.receipt } },
      other,
    );
    expect(denied.isError).toBe(true);
    vi.stubEnv("CLIENTOPS_SALES_CALL_LOG", "false");
    const hidden = await mcp("tools/list", {});
    expect(hidden.tools.map((tool: { name: string }) => tool.name)).not.toContain(
      "prepare_call_log",
    );
  });
});
