import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import type { ClientSessionResult } from "@/lib/client-sessions";
import { readCommercialSalesEvidence } from "../client-session-commercial.server";
import { refFor } from "../briefing-access.server";
import { sealGuide } from "../sales-guide-continuation.server";
import {
  binding,
  clientSessionActors,
  clientSessionFixture,
  clientSessionPool,
  readOnlySession,
  sessionTestTransaction,
} from "@/server/mcp/__tests__/client-session-fixture";
import * as access from "@/server/mcp/lead-draft-access.server";
import * as database from "@/server/db/neon.server";
import { prepareLeadDraft, reviewLeadDraft } from "@/server/commands/lead-draft.server";
import { prepareCampaignBrief, reviewCampaignBrief } from "@/server/commands/campaign-brief.server";
import { openReviewGuard } from "@/server/commands/review-guard.server";
import { linkHistoricalCallback } from "@/server/commands/campaign-callbacks.server";
import { prepareOutcome, reviewOutcome } from "@/server/commands/callback-outcomes.server";
import { prepareQuotation, reviewQuotation } from "@/server/commands/quotation-draft.server";
import { saveBrief } from "@/server/commands/sales-brief.server";
import { saveSalesQuote } from "@/server/commands/sales-quote.server";
import {
  prepareGuidedApprovalReview,
  confirmGuidedApprovalReview,
} from "@/server/commands/guided-quote-approval.server";
import {
  canUseClientSession,
  clientSessionsEnabled,
  getClientSession,
} from "../client-session.server";

type Overrides = NonNullable<Parameters<typeof getClientSession>[2]>;
const clientId = "local-session-reader";
const flags = (names: string[]) => {
  for (const flag of names) vi.stubEnv("CLIENTOPS_" + flag, "true");
};
const ref = (n: number) => n.toString(16).padStart(24, "0");

describe.runIf(!!process.env.DATABASE_TEST_URL)("guided client sessions", () => {
  let pool: Pool, db: PoolClient, actor: Awaited<ReturnType<typeof clientSessionActors>>;
  beforeAll(async () => {
    pool = await clientSessionPool(true);
  }, 60000);
  beforeEach(async () => {
    db = await sessionTestTransaction(pool);
    actor = await clientSessionActors(db);
    flags(["GUIDED_CLIENT_SESSIONS", "SALES_ACTIONS"]);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    await db.query("rollback");
    db.release();
  });
  afterAll(async () => {
    await pool?.end();
  });

  const sql = async (query: string, ...args: unknown[]) => (await db.query(query, args)).rows;
  const find = (selector: string, overrides?: Overrides) => read({ selector }, overrides);
  const turn = (
    page: ClientSessionResult,
    move: string,
    position?: number,
    overrides?: Overrides,
  ) => read({ move, continuation: page.continuation, ...(position && { position }) }, overrides);

  async function read(raw: unknown, overrides?: Overrides) {
    const before = vi.mocked(database.transaction).mock.calls.length;
    const result = await readOnlySession(db, () => getClientSession(actor.sales, raw, overrides));
    expect(vi.mocked(database.transaction).mock.calls.length - before).toBeLessThanOrEqual(1);
    expect(result.read_only).toBe(true);
    expect(result.choices.length).toBeLessThanOrEqual(3);
    if (result.focus) expect(result.choices).toEqual([]);
    if (result.step) expect(result.focus).toBeTruthy();
    if (result.step?.call) {
      expect(result.step.link).toBeUndefined();
      expect(result.step.call.arguments.review_guard).toEqual(expect.any(String));
    }
    expect(JSON.stringify(result).match(/https:\/\//g)?.length ?? 0).toBeLessThanOrEqual(1);
    const labels = JSON.stringify([
      result.notice,
      result.choices.map((c) => [c.title, c.stage]),
      result.focus?.title,
      result.focus?.stage,
      result.step?.label,
      result.step?.reason,
      result.step?.owner,
      result.step?.link?.label,
      result.evidence?.label,
    ]);
    expect(labels).not.toMatch(
      /@|https?:|hiddenMemo|secretEnquiry|privateSubject|privateBody|privateMessage|internalPlan|secretPricing|private exception|[a-f\d]{24}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/i,
    );
    return result;
  }
  function empty(result: ClientSessionResult, status: string) {
    expect(result).toMatchObject({ status, choices: [], focus: null, step: null });
    expect(result).not.toHaveProperty("evidence");
    expect(result).not.toHaveProperty("counts");
    if (status !== "incomplete") expect(result.continuation).toBeNull();
  }

  it("resolves authorized scopes, private history, exact numbers and action references in one bounded snapshot", async () => {
    const data = await clientSessionFixture(db);
    actor = { ...actor, ...data };
    vi.stubEnv("CLIENTOPS_OFFICIAL_QUOTATIONS", "true");
    const queries = vi.spyOn(db, "query");
    const start = performance.now();
    const result = await find("Orchid & Co");
    const elapsed = performance.now() - start;
    console.info(
      "Representative session",
      queries.mock.calls.length,
      "queries",
      Math.round(elapsed),
      "ms",
    );
    expect(elapsed).toBeLessThan(20000);
    expect(queries.mock.calls.length).toBeLessThan(200);
    expect(result.status).toBe("choose");
    expect(result.choices.map((c) => c.kind)).toEqual(["account", "lead", "lead"]);
    const more = await turn(result, "more");
    expect(more.choices.map((c) => c.kind)).toEqual(["lead_draft"]);
    const old = await turn(more, "select", 1);
    expect(old.choices[0]).toMatchObject({
      kind: "brief",
      title: "Café launch",
      date: expect.any(String),
    });
    expect((await turn(old, "back")).choices).toEqual(more.choices);
    expect((await find("Pine Works")).focus?.kind).toBe("account");
    const fresh = await read({
      move: "find",
      selector: "Q-CURRENT",
      continuation: old.continuation,
    });
    expect(fresh.focus?.title).toBe("Q-CURRENT");
    expect((await find("J-ALONE")).focus?.kind).toBe("job");
    const conflict = await read({ selector: "Q-CURRENT", named_client: "Pine Works" });
    empty(conflict, "choose");
    expect(conflict.notice).toMatch(/do not match/);
    expect(JSON.stringify(conflict)).not.toContain("Orchid");
    for (const selector of ["Foreign only", "Unmatched company"])
      empty(await find(selector), "unavailable");
    const pinned = await find(refFor(data.owner, "task:" + data.tasks[0]));
    expect(pinned.focus?.reference).toBe(
      refFor(data.owner, "client-session:task:" + data.tasks[0]),
    );
  });

  async function projects(count: number) {
    const [{ id }] = await sql(
      "insert into accounts(name,account_owner) values('Test Harbour',$1) returning id",
      actor.owner,
    );
    await sql(
      "insert into deals(name,owner,account_id) select 'Plan '||i,$1,$2 from generate_series(1,$3::int) i",
      actor.owner,
      id,
      count,
    );
    return id;
  }

  it("resolves one or several streams, retains a step skip and restores an explicit selection", async () => {
    const id = await projects(1);
    const one = await find("Test Harbour");
    expect(one.focus?.title).toBe("Plan 1");
    const aside = await turn(one, "skip");
    expect(aside.focus).toBeNull();
    await sql("insert into deals(name,owner,account_id) values('Plan 2',$1,$2)", actor.owner, id);
    const choices = await turn(aside, "refresh");
    expect(choices.choices.map((c) => c.title)).toEqual(["Plan 1", "Plan 2"]);
    const second = await turn(choices, "select", 2);
    expect(second.focus?.title).toBe("Plan 2");
    expect((await turn(second, "skip")).focus).toBeNull();
    const restored = await turn(choices, "select", 1);
    expect(restored.focus?.title).toBe("Plan 1");
    expect((await turn(restored, "skip")).focus?.title).toBe("Plan 2");
    const stale = await turn(second, "select", 1);
    expect(stale.choices).toEqual([]);
    expect(stale.notice).toMatch(/refresh/i);
    const reset = await find("Test Harbour");
    expect((await turn(await turn(reset, "select", 2), "skip")).focus?.title).toBe("Plan 1");
  });

  it("retains old pages, rejects removed or changed slots and includes arrivals only on refresh", async () => {
    const id = await projects(5);
    const initial = await find("Test Harbour");
    const named = await read({
      selector: "plan",
      named_client: "Test Harbour",
      hint: "opportunity",
    });
    await sql(
      "insert into deals(name,owner,account_id) values('A new plan',$1,$2)",
      actor.owner,
      id,
    );
    expect((await turn(initial, "more")).choices.map((c) => c.title)).toEqual(["Plan 4", "Plan 5"]);
    expect((await turn(initial, "refresh")).choices[0].title).toBe("A new plan");
    expect((await turn(named, "more")).choices.map((c) => c.title)).toEqual(["Plan 4", "Plan 5"]);
    expect((await turn(named, "refresh")).choices[0].title).toBe("A new plan");
    await sql(
      "update deals set owner=$1 where account_id=$2 and name='Plan 2'",
      actor.other.actor.profileId,
      id,
    );
    const missing = await turn(initial, "select", 2);
    expect(missing.status).toBe("choose");
    expect(missing.notice).toMatch(/again/i);
    expect(missing.focus).toBeNull();
    expect((await turn(initial, "select", 3)).focus?.title).toBe("Plan 3");
    await sql("update deals set name='Different plan' where account_id=$1 and name='Plan 1'", id);
    expect((await turn(initial, "select", 1)).notice).toMatch(/again/i);
  });

  it("bounds broad synthetic results without truncation, retaining all 96 original positions", async () => {
    const large = (count: number): Overrides => ({
      loadClientSessionCatalog: async () => ({
        complete: true,
        unavailable: [],
        nodes: new Map(
          Array.from({ length: count }, (_, i) => {
            const reference = ref(i + 1);
            return [
              reference,
              {
                reference,
                kind: "account",
                title: "Synthetic " + String(i + 1).padStart(3, "0"),
                date: null,
                stage: "active",
                detail: "account",
                aliases: [],
                parentReference: null,
                children: [],
                expandable: false,
                locator: { source: "account", id: randomUUID(), accountId: null },
              },
            ];
          }),
        ),
      }),
      readCommercialSalesEvidence: async (_auth, _db, _day, catalog) => ({
        unavailable: [],
        rankedActionReferences: [],
        evidence: [...catalog.nodes.values()].map(
          ({ locator, reference, title, kind, stage, date }) => ({
            locator,
            work: { reference, title, kind, stage, date, next_owner: "You" },
            step: null,
            actionReferences: [],
            parentReference: null,
          }),
        ),
      }),
    });
    const broad = await find("Synthetic", large(97));
    empty(broad, "choose");
    expect(broad.notice).toMatch(/narrow/i);
    const deps = large(96);
    let page = await find("Synthetic", deps);
    for (let i = 1; i < 32; i++) page = await turn(page, "more", undefined, deps);
    expect((await turn(page, "select", 3, deps)).focus?.title).toBe("Synthetic 096");
  });

  it("restarts on lost, tampered, cross-purpose, cross-owner and different calendar bindings", async () => {
    await projects(1);
    const page = await find("Test Harbour");
    const config = access.leadConfig()!;
    const guide = sealGuide(
      { ...config, consent: binding, date: page.local_date, zone: page.timezone },
      { seen: [], batch: [], skipped: [], focus: null, backThrough: null, stalePositions: false },
    );
    for (const continuation of [
      undefined,
      guide,
      "x" + page.continuation,
      page.continuation!.slice(0, -3),
    ]) {
      empty(await read({ move: "recheck", continuation }), "restart");
    }
    vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", actor.other.actor.profileId);
    empty(
      await getClientSession(actor.other, { move: "back", continuation: page.continuation }),
      "restart",
    );
    vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", actor.owner);
    await sql("update profiles set timezone='Pacific/Kiritimati' where id=$1", actor.owner);
    const east = await find("Test Harbour");
    await sql("update profiles set timezone='Pacific/Pago_Pago' where id=$1", actor.owner);
    const west = await find("Test Harbour");
    expect(west.local_date).not.toBe(east.local_date);
    empty(await turn(east, "refresh"), "restart");
  });

  it("withholds all details on permission loss, missing consent and reassignment", async () => {
    const account = await projects(1);
    const page = await find("Test Harbour");
    expect(clientSessionsEnabled()).toBe(true);
    expect(canUseClientSession(actor.sales)).toBe(true);
    expect(canUseClientSession(actor.other)).toBe(false);
    expect(canUseClientSession(actor.restricted)).toBe(false);
    for (const flag of [
      "NATIVE_CUTOVER",
      "GUIDED_CLIENT_SESSIONS",
      "SALES_ACTIONS",
      "SALES_PILOT",
    ]) {
      vi.stubEnv("CLIENTOPS_" + flag, "TRUE");
      empty(await turn(page, "refresh"), "unavailable");
      flags([flag]);
    }
    vi.mocked(access.leadConsent).mockResolvedValueOnce("");
    empty(await turn(page, "recheck"), "unavailable");
    vi.mocked(access.leadConsent).mockResolvedValueOnce("b".repeat(64));
    empty(await turn(page, "recheck"), "restart");
    await sql(
      "update accounts set account_owner=$1 where id=$2",
      actor.other.actor.profileId,
      account,
    );
    empty(await turn(page, "refresh"), "unavailable");
    await sql("update profiles set status='suspended' where id=$1", actor.owner);
    empty(await turn(page, "back"), "unavailable");
  });

  it("names failed sources without disclosing partial rows, preserving exactly the retry position", async () => {
    await projects(5);
    const page = await find("Test Harbour");
    const fail = async (): Promise<never> => {
      throw Error("hiddenMemo");
    };
    for (const [source, deps] of [
      ["directory", { loadClientSessionCatalog: fail }],
      ["private", { readPrivateSalesEvidence: fail }],
      ["operations", { readOperationsSalesEvidence: fail }],
      ["commercial", { readCommercialSalesEvidence: fail }],
      [
        "tasks",
        {
          readCommercialSalesEvidence: async () => ({
            evidence: [],
            rankedActionReferences: [],
            unavailable: ["tasks", "hiddenMemo"],
          }),
        },
      ],
    ] as const) {
      const failed = await turn(page, "more", undefined, deps);
      empty(failed, "incomplete");
      expect(failed.unavailable_sources).toEqual([source]);
      expect(failed.moves).toEqual(["retry"]);
      expect(failed.continuation).toBe(page.continuation);
      expect(JSON.stringify(failed)).not.toMatch(/hiddenMemo|Test Harbour|Plan [1-5]/);
    }
    expect((await turn(page, "more")).choices[0].title).toBe("Plan 4");
  });

  it("times out a hanging source and releases the read transaction", async () => {
    await projects(1);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let started!: () => void;
    const stuck = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = find("Test Harbour", {
      readPrivateSalesEvidence: async () => {
        started();
        return new Promise<never>(() => {});
      },
    });
    await stuck;
    await vi.advanceTimersByTimeAsync(20000);
    empty(await pending, "incomplete");
  });

  function reader() {
    vi.stubEnv("CLIENTOPS_LEAD_DRAFT_CLIENT", createHash("sha256").update(clientId).digest("hex"));
    return {
      authorization: actor.sales,
      session: actor.sales.session,
      credential: { kind: "oauth" as const, clientId },
      tokenName: "local",
      scopes: ["read" as const],
    };
  }
  it("guards a real brief, pins a rechecked review and offers only the saved brief’s quotation", async () => {
    const ctx = reader();
    const { owner } = actor;
    const { review_id } = await prepareLeadDraft(owner, {
      company: "Disposable Pier",
      source: "email",
      enquiry: "Private plan",
      next_step: "Agree scope",
    });
    const lead = await reviewLeadDraft(owner, review_id, "save");
    const page = await find("Disposable Pier");
    expect(page.step?.call).toMatchObject({
      name: "prepare_campaign_brief",
      arguments: { lead_receipt: lead.receipt },
    });
    const fields = {
      lead_receipt: lead.receipt!,
      title: "Winter webinar",
      objective: "Registrations",
      audience: "Subscribers",
      deliverables: "One invitation",
      timeline: "January",
      kpis: "Attendance",
      budget: "Unknown",
      email_subject: "Invitation",
      email_body: "Register here",
      whatsapp_message: "Join us",
      reminders: "One",
      registration_plan: "Form",
      attendance_plan: "Check in",
      open_questions: "Date",
      review_guard: String(page.step!.call!.arguments.review_guard),
    };
    const prepared = await prepareCampaignBrief(owner, fields, ctx);
    if (!("review_id" in prepared)) throw Error("Expected guarded preview");
    expect(await prepareCampaignBrief(owner, fields, ctx)).toMatchObject({
      review_id: prepared.review_id,
    });
    const pending = await turn(page, "recheck");
    expect(pending.step?.link?.url).toBe(prepared.review_url);
    expect(pending.step?.expectation).toEqual({ review_id: prepared.review_id });
    const verify = {
      move: "verify",
      continuation: pending.continuation,
      expected_review_id: prepared.review_id,
    };
    expect(await read(verify)).toMatchObject({ status: "unverified", step: null });
    const saved = await reviewCampaignBrief(owner, prepared.review_id, "save");
    expect(saved.receipt).toBeTruthy();
    for (const mismatch of [
      { receipt: lead.receipt },
      { expected_review_id: review_id },
      { expected_review_id: randomUUID() },
    ]) {
      const result = await read({ ...verify, receipt: saved.receipt, ...mismatch });
      expect(result.status).toBe("unverified");
      expect(result.step).toBeNull();
      expect(result).not.toHaveProperty("evidence");
    }
    const request = { ...verify, receipt: saved.receipt };
    const failed = await read(request, {
      verifyPrivateSalesStep: async () => {
        throw Error("hiddenMemo");
      },
    });
    empty(failed, "incomplete");
    expect(failed.continuation).toBe(pending.continuation);
    const next = await read(request);
    expect(next).toMatchObject({
      status: "verified",
      focus: { kind: "brief", title: fields.title },
      evidence: { receipt: saved.receipt, resulting_stage: "saved" },
      step: {
        action: "prepare_quotation_draft",
        call: { arguments: { campaign_receipt: saved.receipt } },
      },
    });
    const [brief] = await sql("select id from sales_campaign_briefs where owner_id=$1", owner);
    expect(
      openReviewGuard(
        { ...access.leadConfig()!, consent: binding },
        String(next.step!.call!.arguments.review_guard),
      ),
    ).toMatchObject({
      parentKind: "campaign_brief",
      parentId: brief.id,
      expectedReviewId: null,
      step: next.step!.key,
    });
    expect((await turn(next, "recheck")).focus).toEqual(next.focus);
    expect((await read(request)).evidence).toEqual(next.evidence);
    const changed = await turn(pending, "recheck");
    expect(changed.notice).toMatch(/changed/i);
    expect(changed.step?.link).toBeUndefined();
    expect(changed.step?.expectation).toBeUndefined();
    expect(changed.step?.call).toBeUndefined();
    expect((await read({ ...request, continuation: changed.continuation })).status).toBe(
      "unverified",
    );
    for (const table of ["quotes", "sales_quotation_drafts", "sales_quotation_reviews"]) {
      const column = table === "quotes" ? "created_by" : "owner_id";
      expect(await sql("select id from " + table + " where " + column + "=$1", owner)).toEqual([]);
    }
  });

  it("keeps historical brief proof separate from the later quotation and its manager submission", async () => {
    const { owner } = actor;
    const manager = (await actor.actor("manager")).actor.profileId;
    await sql("update profiles set manager_profile_id=$1 where id=$2", manager, owner);
    const lead = await prepareLeadDraft(owner, {
      company: "Historical sample",
      source: "email",
      enquiry: "Test",
      next_step: "Plan",
    });
    const saved = await reviewLeadDraft(owner, lead.review_id, "save");
    const brief = await prepareCampaignBrief(owner, {
      lead_receipt: saved.receipt!,
      title: "Historical webinar",
      objective: "Registrations",
      audience: "Subscribers",
      deliverables: "One invitation",
      timeline: "January",
      kpis: "Attendance",
      budget: "Unknown",
      email_subject: "Invitation",
      email_body: "Register here",
      whatsapp_message: "Join us",
      reminders: "One",
      registration_plan: "Form",
      attendance_plan: "Check in",
      open_questions: "Date",
    });
    const before = await find("Historical sample");
    const confirmed = await reviewCampaignBrief(owner, brief.review_id, "save");
    const historical = {
      move: "verify",
      continuation: before.continuation,
      expected_review_id: brief.review_id,
      receipt: confirmed.receipt,
    };
    const quote = await prepareQuotation(owner, {
      campaign_receipt: confirmed.receipt!,
      business_unit: "fimmick",
      currency: "HKD",
      valid_days: 30,
      payment_terms: "On delivery",
      rights: "One event",
      exclusions: "No sending",
      lines: [
        {
          service: "Copy",
          description: "Invitation",
          quantity: 1,
          unit_price: 3000,
          discount: 0,
          reason: "secretPricing",
        },
      ],
    });
    const pending = await find("Historical webinar");
    const draft = await reviewQuotation(owner, quote.review_id, "save");
    const request = {
      move: "verify",
      continuation: pending.continuation,
      expected_review_id: quote.review_id,
      receipt: draft.receipt,
    };
    const submission = await read(request);
    expect(submission.step?.action).toBe("quotation_submission");
    expect((await read({ ...request, continuation: submission.continuation })).status).toBe(
      "unverified",
    );
    await reviewQuotation(owner, quote.review_id, "submit");
    const result = await read(historical);
    expect(result.status).toBe("verified");
    expect(result.evidence).toMatchObject({ receipt: confirmed.receipt, resulting_stage: "saved" });
    expect(result.focus?.kind).toBe("quotation");
    expect(result.step?.owner).toBe("Manager");
    expect(result.step?.call).toBeUndefined();
    expect((await read(request)).evidence?.receipt).toBe(draft.receipt);
  });

  it("never verifies advice or copy and preserves a supplied prior version across a new stage", async () => {
    await projects(1);
    const deps = (version: number): Overrides => ({
      readCommercialSalesEvidence: async (...args) => {
        const result = await readCommercialSalesEvidence(...args);
        const item = result.evidence.find((e) => e.locator.source === "deal")!;
        item.step = {
          key: ref(version),
          action: version ? "manual_send" : "read_only",
          owner: "You",
          due: null,
          label: version ? "Record send" : "Copy on request",
          reason: "Approved wording",
          ...(version ? { expectation: { version, review_id: actor.owner } } : {}),
        };
        return result;
      },
      verifyCommercialSalesStep: async (_auth, _db, _day, _work, previous, expected, receipt) => {
        return previous.action === "manual_send" &&
          previous.expectation?.version === 1 &&
          expected.version === 1 &&
          receipt === actor.owner
          ? {
              outcome: "verified",
              evidence: { receipt, label: "Manual send recorded", resulting_stage: "sent" },
            }
          : { outcome: "unverified" };
      },
    });
    const advice = await find("Plan 1", deps(0));
    const request = { move: "verify", expected_version: 1, receipt: actor.owner };
    const copy = await read({ ...request, continuation: advice.continuation }, deps(1));
    expect(copy.status).toBe("unverified");
    expect(copy.step).toBeNull();
    const page = await find("Plan 1", deps(1));
    const verify = { ...request, continuation: page.continuation };
    expect((await read({ ...verify, expected_version: 2 }, deps(2))).status).toBe("unverified");
    expect(await read(verify, deps(2))).toMatchObject({
      status: "verified",
      step: { expectation: { version: 2 } },
    });
  });

  async function callback() {
    flags([
      "CAMPAIGN_OPERATIONS",
      "CAMPAIGN_MESSAGE_REVIEWS",
      "CALLBACK_PREVIEW",
      "CALLBACK_OUTCOMES",
    ]);
    const { owner } = actor;
    const campaign = randomUUID(),
      session = randomUUID(),
      member = randomUUID(),
      task = randomUUID();
    await sql(
      "insert into campaign_pilot_access values($1,true,true,now()+interval '2 days')",
      owner,
    );
    await sql(
      "insert into campaigns(id,name,type,status,owner) values($1,'Spring webinar','webinar','active',$2)",
      campaign,
      owner,
    );
    await sql(
      "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$2,'Session',now()-interval '3 hours',now()-interval '2 hours','Asia/Singapore')",
      session,
      campaign,
    );
    await sql(
      "insert into campaign_members(id,campaign_id,follow_up_owner,follow_up_status) values($1,$2,$3,'task_created')",
      member,
      campaign,
      owner,
    );
    await sql(
      "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation) values($1,$2,$3,'registered','attended',true)",
      session,
      campaign,
      member,
    );
    await sql(
      "insert into tasks(id,title,description,assigned_to,due_date,status) values($1,'Consultation · Operator check · 12 Dec 2026','Pilot guest 1\nCampaign member: '||$2::text,$3,'2099-12-14','open')",
      task,
      member,
      owner,
    );
    expect(await linkHistoricalCallback(owner, task)).toMatchObject({ status: "linked" });
    return task;
  }
  it("keeps expired callbacks on the due date and blocker without a question or call", async () => {
    const { owner } = actor;
    await callback();
    const ready = await find("Consultation callback");
    expect(ready.step?.call?.name).toBe("prepare_callback_outcome");
    await sql(
      "update campaign_pilot_access set expires_at=now()-interval '1 hour' where profile_id=$1",
      owner,
    );
    const expired = await turn(ready, "recheck");
    expect(expired).toMatchObject({
      focus: { stage: "access_expired" },
      step: { due: "2099-12-14", action: "read_only" },
    });
    expect(expired.step?.call).toBeUndefined();
    expect(expired.step?.label).not.toContain("?");
  });

  it("binds a rolled-up callback guard to its task and verifies its disappearance only through completed history", async () => {
    const ctx = reader();
    const { owner } = actor;
    const task = await callback();
    const [{ id }] = await sql(
      "insert into deals(owner,name) values($1,'Selected callback project') returning id",
      owner,
    );
    await sql("update tasks set deal_id=$1 where id=$2", id, task);
    const project = await find("Selected callback project");
    const args = project.step?.call?.arguments;
    expect(project.step?.call?.name).toBe("prepare_callback_outcome");
    const preview = await prepareOutcome(
      owner,
      {
        action_reference: String(args?.action_reference),
        reference: String(args?.reference),
        review_guard: String(args?.review_guard),
        details: { outcome: "interested", summary: "Local interest" },
      },
      ctx,
    );
    if (!("review_id" in preview) || !preview.review_id) throw Error("Expected outcome review");
    const direct = await find("Consultation callback");
    const parent = await turn(project, "recheck");
    expect(direct.step?.link?.url).toBe(preview.review_url);
    expect(parent.step?.link?.url).toBe(direct.step?.link?.url);
    const saved = await reviewOutcome(owner, preview.review_id, "save");
    if (saved.kind !== "saved") throw Error("Missing outcome");
    const request = {
      move: "verify",
      continuation: direct.continuation,
      expected_review_id: preview.review_id,
      receipt: saved.receipt,
    };
    expect(await read(request)).toMatchObject({
      status: "verified",
      step: null,
      evidence: { receipt: saved.receipt },
    });
    const rolled = { ...request, continuation: parent.continuation };
    expect((await read(rolled)).status).toBe("verified");
    await sql("update tasks set deal_id=null where id=$1", task);
    empty(await read(rolled), "unavailable");
  });

  async function draft(label: string, manager: string) {
    const { owner, sales } = actor;
    const {
      rows: [lead],
    } = await db.query<{ id: string }>(
      "insert into leads(company_name,assigned_to,source,status) values($1,$2,'email','new') returning id",
      ["Disposable Session " + label, owner],
    );
    const brief = await saveBrief(sales, {
      leadId: lead.id,
      version: 0,
      receiptId: randomUUID(),
      scope: {
        title: "Session action quote",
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
    } = await db.query<{ id: string }>(
      "select id from quote_templates where active and business_unit='fimmick' order by id limit 1",
    );
    const saved = await saveSalesQuote(sales, {
      briefId: brief.id,
      version: 1,
      templateId: template.id,
      prices: [
        { rateId: null, unitPrice: 1100, discount: 10, reason: "Session private exception" },
      ],
      paymentTerms: "30 days",
      validUntil: "2099-10-01",
      overBudget: false,
      receiptId: randomUUID(),
    });
    await db.query(
      "insert into sales_quote_reviewer_assignments(quote_id,owner_id,reviewer_id,reason) values($1,$2,$3,'Disposable Session sample')",
      [saved.id, owner, manager],
    );
    return { ...saved, reference: refFor(owner, "quote:" + brief.id + ":routing") };
  }

  it("uses the actual submission fingerprint and never gives the salesperson a manager decision", async () => {
    const { owner } = actor;
    const manager = (await actor.actor("manager")).actor.profileId;
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", manager);
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_SIGNER", "ab".repeat(32));
    flags([
      "DEAL_FOLLOW_UP",
      "QUOTATION_QUOTE_PILOT",
      "GUIDED_QUOTE_DECISIONS",
      "GUIDED_APPROVAL_SUBMISSION",
    ]);
    const ctx = reader();
    const q = await draft("Decision", manager);
    const focus = await find(q.reference);
    expect(focus.step?.call?.name).toBe("prepare_quotation_draft");
    const prepared = await prepareGuidedApprovalReview(owner, q.id, {
      ctx,
      token: String(focus.step!.call!.arguments.review_guard),
    });
    if (prepared.state !== "review") throw Error("Expected approval preview");
    const current = await turn(focus, "recheck");
    expect(current.step?.action).toBe("quotation_submission");
    expect(current.step?.expectation?.review_id).toBe(prepared.review.reviewId);
    const saved = await confirmGuidedApprovalReview(owner, prepared.review.reviewId);
    if (saved.state !== "review" || !saved.review.receipt)
      throw Error("Expected a submitted review");
    const pending = await read({
      move: "verify",
      continuation: current.continuation,
      expected_review_id: prepared.review.reviewId,
      receipt: saved.review.receipt.receiptId,
    });
    expect(pending).toMatchObject({
      status: "verified",
      step: { owner: "Manager", action: "quotation_decision" },
    });
    expect(pending.step?.call).toBeUndefined();
    expect(pending.step?.link?.audience).toBe("manager");
  });
});
