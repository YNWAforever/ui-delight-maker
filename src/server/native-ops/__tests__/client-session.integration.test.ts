import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import { AdminError } from "@/lib/admin/errors";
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
import { prepareRenewalDraft, reviewRenewalDraft } from "@/server/commands/renewal-draft.server";
import {
  prepareProposalAlternatives,
  reviewProposalOptions,
} from "@/server/commands/proposal-alternatives.server";
import {
  prepareProposalOptionPromotion,
  reviewProposalOptionPromotion,
} from "@/server/commands/proposal-option-promotion.server";
import {
  prepareQuotation,
  reviewQuotation,
  managerQuotation,
} from "@/server/commands/quotation-draft.server";
import { decideGuidedQuote } from "@/server/commands/guided-quote-decision.server";
import { guidedQuotationPdf } from "@/server/commands/guided-quotation-pdf.server";
import { guidedQuotationIssue } from "@/server/commands/guided-quotation-issue.server";
import {
  recordManualSend,
  recordQuotationOutcome,
} from "@/server/commands/guided-quotation-followthrough.server";
import {
  revisionState,
  saveGuidedRevision,
} from "@/server/commands/guided-quotation-revision.server";
import { acceptVerifiedRenewal } from "@/server/commands/renewal-acceptance.server";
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
      const disabled = await turn(page, "refresh");
      empty(disabled, "restart");
      expect(disabled.moves).toEqual(["find"]);
      flags([flag]);
    }
    vi.mocked(access.leadConsent).mockResolvedValueOnce("");
    empty(await turn(page, "recheck"), "unavailable");
    vi.mocked(access.leadConsent).mockRejectedValueOnce(new AdminError("FORBIDDEN", "hiddenMemo"));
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

  it("never echoes a tampered continuation when the connection is unavailable", async () => {
    await projects(5);
    const page = await find("Test Harbour");
    vi.mocked(database.transaction).mockRejectedValue(Error("connection unavailable"));
    for (const continuation of ["bad", "x" + page.continuation, page.continuation!.slice(0, -3)])
      empty(await read({ move: "more", continuation }), "restart");
  });

  it.each(["connection failure", "connection timeout", "profile failure", "consent failure"])(
    "preserves the pending move after %s",
    async (failure) => {
      await projects(5);
      const page = await find("Test Harbour");
      expect(page.continuation).toEqual(expect.any(String));
      const transaction = vi.mocked(database.transaction);
      const error = Error("hiddenMemo");
      let failed: ClientSessionResult;
      if (failure === "connection timeout") {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        let started!: () => void;
        const acquiring = new Promise<void>((resolve) => {
          started = resolve;
        });
        transaction.mockImplementationOnce(() => {
          started();
          return new Promise<never>(() => {});
        });
        const pending = turn(page, "more");
        await acquiring;
        await vi.advanceTimersByTimeAsync(19000);
        failed = await pending;
        vi.useRealTimers();
      } else {
        if (failure === "connection failure") transaction.mockRejectedValueOnce(error);
        if (failure === "profile failure")
          vi.spyOn(database, "queryOne").mockRejectedValueOnce(error);
        if (failure === "consent failure")
          vi.mocked(access.leadConsent).mockRejectedValueOnce(error);
        failed = await turn(page, "more");
      }
      empty(failed, "incomplete");
      expect(failed.moves).toEqual(["retry"]);
      expect(failed.unavailable_sources).toEqual([
        failure === "consent failure" ? "consent" : "profile",
      ]);
      expect(JSON.stringify(failed)).not.toMatch(
        /hiddenMemo|Test Harbour|Plan [1-5]|"link"|"call"/,
      );
      expect(failed.continuation).toBe(page.continuation);
      const resumed = await turn(failed, "more");
      expect(resumed.choices.map((choice) => choice.title)).toEqual(["Plan 4", "Plan 5"]);
    },
  );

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

  // The reads finish, then the connection drops while the transaction closes.
  function failCleanup() {
    vi.mocked(database.transaction).mockImplementationOnce(async (work) => {
      await work(db);
      throw Error("hiddenMemo");
    });
  }

  it.each([
    ["unavailable", "consent is missing", ""],
    ["restart", "consent has changed", "b".repeat(64)],
  ])("keeps a definitive %s when %s and cleanup then fails", async (status, _reason, consent) => {
    await projects(5);
    const page = await find("Test Harbour");
    vi.mocked(access.leadConsent).mockResolvedValueOnce(consent);
    failCleanup();
    empty(await turn(page, "more"), status);
  });

  it("keeps a thrown denial when the rollback also fails", async () => {
    await projects(5);
    const page = await find("Test Harbour");
    vi.mocked(access.leadConsent).mockRejectedValueOnce(new AdminError("FORBIDDEN", "hiddenMemo"));
    vi.mocked(database.transaction).mockImplementationOnce(async (work) => {
      await work(db).catch(() => {});
      throw Error("hiddenMemo");
    });
    empty(await turn(page, "more"), "unavailable");
  });

  it("returns the choices already read when only cleanup fails", async () => {
    await projects(5);
    const page = await find("Test Harbour");
    failCleanup();
    const next = await turn(page, "more");
    expect(next.choices.map((choice) => choice.title)).toEqual(["Plan 4", "Plan 5"]);
  });

  it("never lets a statement run past the session deadline", async () => {
    await projects(1);
    const started = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: started });
    const limits: { left: number; ms: number }[] = [];
    await find("Test Harbour", {
      readPrivateSalesEvidence: async (_auth, connection) => {
        for (const left of [16500, 9000, 6000, 1000]) {
          vi.setSystemTime(started + 18000 - left);
          const { rows } = await connection.query<{ ms: number }>(
            "select setting::int ms from pg_settings where name='statement_timeout'",
          );
          limits.push({ left, ms: rows[0].ms });
        }
        return [];
      },
    });
    expect(limits).toHaveLength(4);
    for (const { left, ms } of limits) {
      // PostgreSQL reads zero as "no limit".
      expect(ms).toBeGreaterThan(0);
      expect(ms).toBeLessThanOrEqual(left);
    }
  });

  it("restores the statement limit after a source rolls back", async () => {
    await projects(1);
    const started = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: started });
    let limit = 0,
      recovered = false;
    await find("Test Harbour", {
      readPrivateSalesEvidence: async (_auth, connection) => {
        const at = (left: number) => vi.setSystemTime(started + 18000 - left);
        at(16500);
        await connection.query("savepoint source");
        at(9000);
        await connection.query("select 1");
        await connection.query("rollback to savepoint source");
        at(8500);
        const { rows } = await connection.query<{ ms: number }>(
          "select setting::int ms from pg_settings where name='statement_timeout'",
        );
        limit = rows[0].ms;
        await expect(connection.query("select 1/0")).rejects.toThrow("division by zero");
        at(3000);
        await connection.query("rollback to savepoint source");
        recovered = true;
        return [];
      },
    });
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThanOrEqual(8500);
    expect(recovered).toBe(true);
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
    for (const company of ["Disposable Bay", "Disposable Port"]) {
      const draft = await prepareLeadDraft(owner, {
        company,
        source: "email",
        enquiry: "Private plan",
        next_step: "Agree scope",
      });
      await reviewLeadDraft(owner, draft.review_id, "save");
    }
    const original = await find("Disposable");
    expect(original.choices).toHaveLength(3);
    const page = await turn(await turn(original, "select", 1), "skip");
    expect(page.focus?.title).toBe("Disposable Pier");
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
    const priorList = await turn(failed, "back");
    expect(priorList.choices.map((c) => c.title)).toEqual(original.choices.map((c) => c.title));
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
    const back = await turn(next, "back");
    expect(back.choices.map((c) => c.title)).toEqual(original.choices.map((c) => c.title));
    const afterSkip = await turn(await turn(back, "select", 3), "skip");
    expect(afterSkip.focus?.title).not.toBe("Disposable Bay");
    expect(afterSkip.focus?.reference).toBe(next.focus?.reference);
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

  async function privateQuotationReview(assignManager = true) {
    const { owner } = actor;
    const manager = (await actor.actor("manager")).actor.profileId;
    if (assignManager)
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
    return { owner, historical, quote, manager };
  }

  it("submits a saved unassigned private quotation through a fresh review and preserves its draft receipt", async () => {
    const { owner, quote, manager } = await privateQuotationReview(false);
    const pending = await find("Historical webinar");
    const draft = await reviewQuotation(owner, quote.review_id, "save");
    expect(draft.offer?.reviewer_id).toBeNull();
    const verifySave = {
      move: "verify",
      continuation: pending.continuation,
      expected_review_id: quote.review_id,
      receipt: draft.receipt,
    };
    const initial = await read(verifySave);
    expect(initial.step?.label).toBe("Check the reviewer");
    await sql(
      "update sales_quotation_reviews set expires_at=now()-interval '1 hour' where id=$1",
      quote.review_id,
    );
    await expect(reviewQuotation(owner, quote.review_id, "submit")).rejects.toThrow();
    vi.stubEnv("CLIENTOPS_QUOTATION_REVIEWER", manager);
    vi.stubEnv("CLIENTOPS_PRIVATE_QUOTATION_REVIEWER_DRAFTS", randomUUID());
    expect((await turn(initial, "recheck")).step?.label).toBe("Check the reviewer");
    vi.stubEnv("CLIENTOPS_PRIVATE_QUOTATION_REVIEWER_DRAFTS", draft.quotationId);
    const ready = await turn(initial, "recheck");
    expect(ready.step).toMatchObject({
      action: "quotation_submission",
      label: "Review and submit for approval",
      link: { url: quote.review_url, audience: "you" },
      expectation: { review_id: quote.review_id },
    });
    const view = await reviewQuotation(owner, quote.review_id);
    expect(view.assignedSubmission?.reviewerId).toBe(manager);
    expect(view.offer?.reviewer_id).toBe(manager);
    const confirmation = { ...view.assignedSubmission!, expires: Date.now() + 60000 };
    await expect(
      reviewQuotation(owner, quote.review_id, "submit-assigned", {
        ...confirmation,
        expires: Date.now() - 1000,
      }),
    ).rejects.toThrow();
    await expect(
      reviewQuotation(owner, quote.review_id, "submit-assigned", {
        ...confirmation,
        reviewerId: randomUUID(),
      }),
    ).rejects.toThrow();
    const submitted = await reviewQuotation(
      owner,
      quote.review_id,
      "submit-assigned",
      confirmation,
    );
    expect(submitted).toMatchObject({ status: "pending_manager", receipt: draft.receipt });
    expect(submitted.submissionReceipt).toEqual(expect.any(String));
    expect(submitted.submissionReceipt).not.toBe(draft.receipt);
    expect(
      await reviewQuotation(owner, quote.review_id, "submit-assigned", confirmation),
    ).toMatchObject({ submissionReceipt: submitted.submissionReceipt });
    const verifySubmission = { ...verifySave, continuation: ready.continuation };
    expect((await read(verifySubmission)).status).toBe("unverified");
    const waiting = await read({ ...verifySubmission, receipt: submitted.submissionReceipt });
    expect(waiting).toMatchObject({
      status: "verified",
      evidence: { receipt: submitted.submissionReceipt, resulting_stage: "pending_manager" },
      step: { action: "waiting", owner: "Manager" },
    });
    expect(
      await sql(
        "select offer,receipt_id from sales_quotation_drafts where id=$1",
        draft.quotationId,
      ),
    ).toEqual([{ offer: draft.offer, receipt_id: draft.receipt }]);
    const separatePilot = randomUUID();
    await expect(managerQuotation(owner, draft.quotationId!)).rejects.toThrow();
    const managerView = await managerQuotation(
      manager,
      draft.quotationId!,
      undefined,
      separatePilot,
    );
    const decision = await managerQuotation(
      manager,
      draft.quotationId!,
      {
        action: "approve",
        digest: managerView.digest,
        notes: "Verified disposable quotation",
      },
      separatePilot,
    );
    expect(decision).toMatchObject({
      status: "approved",
      receipt: draft.receipt,
      decisionReceipt: expect.any(String),
    });
    expect(await sql("select id from quotes where created_by=$1", owner)).toEqual([]);
    expect(
      (
        await read({
          ...verifySubmission,
          continuation: waiting.continuation,
          receipt: decision.decisionReceipt,
        })
      ).status,
    ).toBe("verified");
  });

  it("retains Back at 95 references and retires history at 96 without losing a private quotation save", async () => {
    const { owner, quote } = await privateQuotationReview();
    // One draft and 93 standalone tasks on the root list, then its single
    // brief. Another matching task takes the second selection to the bound.
    await sql(
      "insert into tasks(title,assigned_to) select 'Historical sample task '||i,$1 from generate_series(1,93) i",
      owner,
    );
    const at95 = await turn(await find("Historical sample"), "select", 1);
    await sql(
      "insert into tasks(title,assigned_to) values('Historical sample task extra',$1)",
      owner,
    );
    const at96 = await turn(await find("Historical sample"), "select", 1);
    for (const page of [at95, at96]) {
      expect(page.focus?.kind).toBe("brief");
      expect(page.step?.expectation?.review_id).toBe(quote.review_id);
    }
    const saved = await reviewQuotation(owner, quote.review_id, "save");
    const request = { move: "verify", expected_review_id: quote.review_id, receipt: saved.receipt };
    const first = await read({ ...request, continuation: at95.continuation });
    expect(first.status).toBe("verified");
    expect(first.evidence?.receipt).toBe(saved.receipt);
    expect(first.focus?.kind).toBe("quotation");
    expect(first.step?.action).toBe("quotation_submission");
    expect((await turn(first, "back")).choices[0].kind).toBe("brief");
    const mismatch = await read({
      ...request,
      continuation: at96.continuation,
      receipt: randomUUID(),
    });
    expect(mismatch.status).toBe("unverified");
    expect(mismatch.focus?.reference).toBe(at96.focus!.reference);
    expect(mismatch.continuation === at96.continuation).toBe(true);
    expect(mismatch.step).toBeNull();
    const full = await read({ ...request, continuation: mismatch.continuation });
    expect(full.status).toBe("verified");
    expect(full.evidence).toEqual(first.evidence);
    expect(full.continuation).toBeNull();
    expect(full.choices).toEqual([]);
    expect(full.step).toBeNull();
    expect(full.moves).toEqual(["find"]);
    expect(full.notice).toMatch(/fresh|find|look up/i);
  });

  it("keeps historical brief proof separate from the later quotation and its manager submission", async () => {
    const { owner, historical, quote } = await privateQuotationReview();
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
    expect(result.evidence).toMatchObject({
      receipt: historical.receipt,
      resulting_stage: "saved",
    });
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
    expect(advice.notice).toMatch(/Next/);
    expect(advice.moves).not.toContain("verify");
    const again = await turn(advice, "recheck", undefined, deps(0));
    expect(again.focus).toEqual(advice.focus);
    expect(again.notice).toMatch(/Next/);
    expect(again.evidence).toBeUndefined();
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
    expect(parent.step?.expectation).toEqual({
      review_id: preview.review_id,
      version: expect.any(Number),
    });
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
    const rolled = {
      ...request,
      continuation: parent.continuation,
      expected_version: parent.step!.expectation!.version,
    };
    expect((await read({ ...rolled, receipt: undefined })).status).toBe("unverified");
    expect((await read({ ...rolled, expected_review_id: undefined })).status).toBe("unverified");
    expect((await read(rolled)).status).toBe("verified");
    await sql("update tasks set deal_id=null where id=$1", task);
    empty(await read(rolled), "unavailable");
    const moved = await read(request);
    expect(moved.status).toBe("unverified");
    expect(moved.step).toBeNull();
    expect(moved.evidence).toBeUndefined();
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

  it("revalidates a named account on focused, numbered and refreshed root selections", async () => {
    const id = await projects(2);
    const [{ id: other }] = await sql(
      "insert into accounts(name,account_owner) values('Other Harbour',$1) returning id",
      actor.owner,
    );
    const scope = { named_client: "Test Harbour", hint: "opportunity" };
    const page = await read({ ...scope, selector: "Plan" });
    const direct = await read({ ...scope, selector: "Plan 1" });
    expect(direct.focus?.title).toBe("Plan 1");
    expect((await turn(direct, "recheck")).focus).toEqual(direct.focus);
    const selected = await turn(page, "select", 1);
    await sql("update deals set account_id=$1 where account_id=$2", other, id);
    for (const result of [
      await turn(direct, "recheck"),
      await turn(selected, "refresh"),
      await turn(page, "refresh"),
      await turn(page, "select", 1),
      await turn(page, "more"),
    ])
      empty(result, "unavailable");
    await sql("update accounts set name='Former Harbour' where id=$1", id);
    await sql("update accounts set name='Test Harbour' where id=$1", other);
    empty(await turn(direct, "recheck"), "unavailable");
    expect((await read({ ...scope, selector: "Plan 1" })).status).toBe("focused");
  });

  async function renewalFixture() {
    const account = randomUUID(),
      client = randomUUID(),
      engagement = randomUUID(),
      product = randomUUID(),
      rate = randomUUID();
    await sql(
      "insert into accounts(id,name,account_owner) values($1,'Pier',$2)",
      account,
      actor.owner,
    );
    await sql(
      "insert into clients(id,company_name,account_owner,account_id) values($1,'Pier',$2,$3)",
      client,
      actor.owner,
      account,
    );
    await sql(
      "insert into products(id,name,billing_type) values($1,'Support','retainer')",
      product,
    );
    await sql(
      "insert into engagements(id,client_id,product_id,owner,value,billing_period,renewal_date,status) values($1,$2,$3,$4,2000,'monthly',current_date+180,'active')",
      engagement,
      client,
      product,
      actor.owner,
    );
    await sql(
      "insert into pricing_templates(id,service,currency,unit_price,active) values($1,'Pier service','HKD',500,true)",
      rate,
    );
    return { account, client, engagement, rate };
  }
  async function prepareRenewal(engagement: string, rate: string, title = "Pier renewal") {
    const preview = await prepareRenewalDraft(actor.owner, {
      engagement_id: engagement,
      goal: "renew",
      title,
      objective: "Renew support",
      audience: "Existing clients",
      kpi: "One report",
      timeline: "Monthly",
      exclusions: "Ads",
      dependencies: "Access",
      rights: "Internal use",
      payment_terms: "Monthly in advance",
      valid_days: 30,
      planned_budget: 3000,
      lines: [{ rate_id: rate, quantity: 1, description: "Pier support" }],
    });
    if (preview.status !== "awaiting_browser") throw Error("Expected renewal preview");
    return preview;
  }
  it("verifies the renewal through its new opportunity and offers the exact saved quotation", async () => {
    const manager = (await actor.actor("manager")).actor.profileId;
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", manager);
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_SIGNER", "ab".repeat(32));
    flags([
      "RENEWAL_PLANNER",
      "RENEWAL_DRAFTS",
      "RENEWAL_FOLLOWTHROUGH",
      "DEAL_FOLLOW_UP",
      "QUOTATION_QUOTE_PILOT",
      "GUIDED_QUOTE_DECISIONS",
      "GUIDED_APPROVAL_SUBMISSION",
    ]);
    const { engagement, rate } = await renewalFixture();
    const reference = refFor(actor.owner, "client-session:renewal:" + engagement);
    const start = await find(reference);
    expect(start.step?.call?.name).toBe("prepare_renewal_draft");
    const account = await find("Pier");
    const nested = await turn(
      account,
      "select",
      account.choices.findIndex((c) => c.kind === "renewal") + 1,
    );
    expect(nested.focus?.reference).toBe(reference);
    const preview = await prepareRenewal(engagement, rate);
    const pending = await turn(start, "recheck");
    expect(pending.step?.expectation?.review_id).toBe(preview.review_id);
    const saved = await reviewRenewalDraft(actor.owner, preview.review_id, "save");
    if (saved.status !== "saved") throw Error("Expected renewal save");
    for (const page of [start, pending, nested]) {
      const request = {
        move: "verify",
        continuation: page.continuation,
        expected_review_id: preview.review_id,
        receipt: saved.receipt,
      };
      expect((await read({ ...request, receipt: randomUUID() })).status).toBe("unverified");
      const current = await read(request);
      expect(current.status).toBe("verified");
      expect(current.evidence?.receipt).toBe(saved.receipt);
      expect(current.focus?.reference).toBe(reference);
      expect(current.step?.call?.name).toBe("prepare_quotation_draft");
      expect(
        openReviewGuard(
          { ...access.leadConfig()!, consent: binding },
          String(current.step?.call?.arguments.review_guard),
        )?.parentId,
      ).toBe(saved.quotation.quote_id);
      if (page === nested) {
        const again = await turn(current, "recheck");
        expect(again.focus?.reference).toBe(reference);
        const back = await turn(again, "back");
        expect(back.choices.map((c) => c.kind)).toEqual(["client", "opportunity"]);
      }
    }
  });

  async function sentRenewal() {
    const manager = (await actor.actor("manager")).actor.profileId;
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", manager);
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_SIGNER", "ab".repeat(32));
    flags([
      "RENEWAL_PLANNER",
      "RENEWAL_DRAFTS",
      "RENEWAL_FOLLOWTHROUGH",
      "DEAL_FOLLOW_UP",
      "QUOTATION_QUOTE_PILOT",
      "GUIDED_QUOTE_DECISIONS",
      "GUIDED_APPROVAL_SUBMISSION",
    ]);
    const { engagement, rate } = await renewalFixture();
    flags([
      "GUIDED_QUOTE_PDFS",
      "GUIDED_QUOTE_ISSUANCE",
      "QUOTE_FOLLOWTHROUGH",
      "OFFICIAL_QUOTATIONS",
      "GUIDED_QUOTE_REVISIONS",
    ]);
    const page = await find("Pier");
    const selected = await turn(
      page,
      "select",
      page.choices.findIndex((c) => c.kind === "renewal") + 1,
    );
    const preview = await prepareRenewal(engagement, rate);
    const saved = await reviewRenewalDraft(actor.owner, preview.review_id, "save");
    if (saved.status !== "saved") throw Error("Missing renewal");
    const nested = await read({
      move: "verify",
      continuation: selected.continuation,
      expected_review_id: preview.review_id,
      receipt: saved.receipt,
    });
    expect(nested.focus?.kind).toBe("renewal");
    const id = saved.quotation.quote_id;
    await sql("update quotes set created_at=now()-interval '2 minutes' where id=$1", id);
    const owner = actor.owner;
    const approvalPreview = await prepareGuidedApprovalReview(owner, id);
    if (approvalPreview.state !== "review") throw Error("No approval review");
    const confirmed = await confirmGuidedApprovalReview(owner, approvalPreview.review.reviewId);
    if (confirmed.state !== "review" || !confirmed.review.receipt)
      throw Error("Missing submission");
    const receipt = confirmed.review.receipt;
    const [approval] = await sql(
      "select row_version from human_approvals where id=$1",
      receipt.approvalId,
    );
    const result = await decideGuidedQuote({
      actor: manager,
      approvalId: receipt.approvalId,
      decision: "approve",
      expectedVersion: approval.row_version,
      expectedDigest: receipt.digest,
      notes: "Local decision for session testing",
    });
    const expires = Date.now() + 3500000;
    const pdf = await guidedQuotationPdf(owner, id, { digest: receipt.digest, expires });
    await sql(
      "insert into guided_quotation_issue_grants(owner_id,quote_id,decision_receipt,pdf_receipt,granted_by,reason) values($1,$2,$3,$4,$5,'Local issue')",
      owner,
      id,
      result.receiptId,
      pdf.receipt,
      manager,
    );
    const ready = await guidedQuotationIssue(owner, id);
    if (ready.status !== "ready") throw Error("Missing grant");
    const issued = await guidedQuotationIssue(owner, id, { digest: ready.digest, expires });
    if (issued.status !== "issued") throw Error("Missing issued version");
    const review = { digest: issued.reviewDigest, expires };
    const sent = await recordManualSend(owner, id, {
      review,
      channel: "email",
      reportedSentAt: new Date().toISOString(),
      followUpDate: actor.day.date,
      expectedSendId: "none",
      idempotencyKey: randomUUID(),
    });
    return {
      issued,
      review,
      expectedSendId: sent.sendId,
      id,
      nested,
      engagement,
      rate,
      deal: refFor(actor.owner, "client-session:opportunity:" + saved.opportunity.deal_id),
    };
  }

  it("verifies named and unscoped Accounting after closure and removes only the closed opportunity from renewal navigation", async () => {
    const { id, deal, issued, review, expectedSendId, nested } = await sentRenewal();
    await recordQuotationOutcome(actor.owner, id, {
      review,
      expectedSendId,
      expectedOutcomeId: "none",
      kind: "client_indicated_acceptance",
      idempotencyKey: randomUUID(),
    });
    const direct = await find(deal);
    const named = await read({ selector: deal, named_client: "Pier" });
    const renewal = await turn(nested, "recheck");
    for (const page of [direct, named, renewal])
      expect(page.step?.action).toBe("accounting_handoff");
    const accepted = await acceptVerifiedRenewal(actor.restricted, {
      quoteId: id,
      issuedVersionId: issued.versionId,
      evidence: { kind: "signed_document", reference: "Local signed renewal" },
    });
    const request = {
      move: "verify",
      expected_version: issued.version,
      receipt: accepted.receiptId,
    };
    for (const page of [direct, named, renewal]) {
      const wrong = await read({
        ...request,
        continuation: page.continuation,
        receipt: randomUUID(),
      });
      expect.soft(wrong.status).toBe("unverified");
      expect.soft(wrong.continuation === page.continuation).toBe(true);
      expect.soft(wrong.evidence).toBeUndefined();
      expect.soft(wrong.step).toBeNull();
      const result = await read({ ...request, continuation: page.continuation });
      expect.soft(result.status).toBe("verified");
      expect.soft(result.evidence?.receipt).toBe(accepted.receiptId);
      if (page === renewal) {
        expect.soft(result.focus?.reference).toBe(nested.focus?.reference);
        if (result.continuation) {
          const again = await turn(result, "recheck");
          expect(again.focus?.reference).toBe(nested.focus?.reference);
          const back = await turn(again, "back");
          expect(back.choices.map((c) => c.kind)).toEqual(["account"]);
        } else expect.fail("Expected retained account history");
      }
    }
    // The quote remains authorized but neither the original account nor
    // its client alias may be substituted by a different named scope.
    await sql("update accounts set name='Changed company' where account_owner=$1", actor.owner);
    await sql(
      "update clients set company_name='Changed company' where account_owner=$1",
      actor.owner,
    );
    empty(await read({ ...request, continuation: named.continuation }), "unavailable");
  });

  it("keeps Accounting evidence on the closed deal when the nested engagement has a newer opportunity", async () => {
    const { id, review, expectedSendId, nested, engagement, rate, issued, deal } =
      await sentRenewal();
    await recordQuotationOutcome(actor.owner, id, {
      review,
      expectedSendId,
      expectedOutcomeId: "none",
      kind: "client_indicated_acceptance",
      idempotencyKey: randomUUID(),
    });
    const handoff = await turn(nested, "recheck");
    const renewal = refFor(actor.owner, "client-session:renewal:" + engagement);
    expect(handoff.focus?.reference).toBe(renewal);
    expect(handoff.step?.action).toBe("accounting_handoff");
    // A direct lookup has no opportunity frame to invalidate when the deal closes.
    const direct = await find(renewal);
    expect(direct.focus?.reference).toBe(renewal);
    expect((await turn(direct, "recheck")).step?.action).toBe("accounting_handoff");
    const accepted = await acceptVerifiedRenewal(actor.restricted, {
      quoteId: id,
      issuedVersionId: issued.versionId,
      evidence: { kind: "signed_document", reference: "Local first renewal" },
    });

    // The original deal is won. Save a distinct open deal for this same
    // engagement before Sales returns to the original Accounting handoff.
    const preview = await prepareRenewal(engagement, rate, "Pier next period");
    const later = await reviewRenewalDraft(actor.owner, preview.review_id, "save");
    if (later.status !== "saved") throw Error("Expected a second saved renewal");
    const freshDeal = refFor(
      actor.owner,
      "client-session:opportunity:" + later.opportunity.deal_id,
    );
    expect(freshDeal).not.toBe(deal);
    const request = {
      move: "verify",
      continuation: handoff.continuation,
      expected_version: issued.version,
      receipt: accepted.receiptId,
    };
    const wrong = await read({ ...request, receipt: later.receipt });
    expect(wrong.status).toBe("unverified");
    expect(wrong.focus).toBeNull();
    expect(wrong.step).toBeNull();
    expect(wrong.evidence).toBeUndefined();
    expect(wrong.continuation === handoff.continuation).toBe(true);

    const historical = await read(request);
    expect(historical.status).toBe("verified");
    expect(historical.evidence).toEqual({
      label: "Client acceptance verified by Accounting",
      resulting_stage: "acceptance_verified",
      receipt: accepted.receiptId,
    });
    expect(historical.step?.call?.name).toBeUndefined();
    expect(historical.step).toBeNull();
    expect(historical.focus).toBeNull();
    expect(historical.choices).toEqual([]);
    expect(historical.continuation).toBeNull();
    expect(historical.moves).toEqual(["find"]);
    expect(historical.notice).toMatch(/fresh lookup/i);
    empty(await turn(handoff, "recheck"), "restart");

    // Revoke the agent's access to just the original quotation. The engagement
    // and its new deal are still actionable, but only from a fresh selection.
    await sql(
      "insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by) values($1,'agents.run','deny','quote',$2,'Original quotation revoked',$3)",
      actor.owner,
      id,
      actor.restricted.actor.profileId,
    );
    empty(await read({ ...request, continuation: direct.continuation }), "unavailable");
    const stale = await turn(direct, "recheck");
    expect(stale.step?.call?.name).toBeUndefined();
    empty(stale, "restart");
    expect(stale.moves).toEqual(["find"]);
    const current = await find(renewal);
    expect(current.focus?.reference).toBe(renewal);
    expect(current.step?.call?.name).toBe("prepare_quotation_draft");

    const account = await find("Pier");
    const position = account.choices.findIndex((c) => c.reference === freshDeal) + 1;
    expect(position).toBeGreaterThan(0);
    const fresh = await turn(account, "select", position);
    expect(fresh.focus?.reference).toBe(freshDeal);
    expect(fresh.step?.call?.name).toBe("prepare_quotation_draft");
    expect(
      openReviewGuard(
        { ...access.leadConfig()!, consent: binding },
        String(fresh.step?.call?.arguments.review_guard),
      )?.parentId,
    ).toBe(later.quotation.quote_id);
  });

  it("follows a replacement quotation under the selected account and opportunity and preserves Back", async () => {
    const { id, review, expectedSendId, deal } = await sentRenewal();
    await recordQuotationOutcome(actor.owner, id, {
      review,
      kind: "changes_requested",
      summary: "Adjust schedule",
      expectedSendId,
      expectedOutcomeId: "none",
      idempotencyKey: randomUUID(),
    });
    const account = await find("Pier");
    const page = await turn(
      account,
      "select",
      account.choices.findIndex((c) => c.reference === deal) + 1,
    );
    expect(page.focus?.reference).toBe(deal);
    expect(page.step?.action).toBe("quotation_revision");
    const state = await revisionState(actor.owner, id);
    if (!state.seed) throw Error("Missing revision");
    const revised = await saveGuidedRevision(
      actor.owner,
      id,
      { ...state.seed, scope: { ...state.seed.scope, timeline: "Three weeks" } },
      { expectedState: state.binding, idempotencyKey: randomUUID() },
    );
    const current = await revisionState(actor.owner, id);
    if (!current.savedReceipt) throw Error("Missing replacement receipt");
    const saved = { id: revised.quoteId, receipt: current.savedReceipt.id };
    const request = {
      move: "verify",
      continuation: page.continuation,
      expected_review_id: page.step!.expectation!.review_id,
      receipt: saved.receipt,
    };
    const wrong = await read({ ...request, receipt: randomUUID() });
    expect(wrong.status).toBe("unverified");
    expect(wrong.focus?.reference).toBe(deal);
    expect(wrong.continuation === page.continuation).toBe(true);
    const result = await read(request);
    expect(result.status).toBe("verified");
    expect(result.evidence?.receipt).toBe(saved.receipt);
    expect(result.focus?.reference).toBe(
      refFor(actor.owner, "client-session:quotation:" + saved.id),
    );
    const again = await turn(result, "recheck");
    expect(again.focus?.reference).toBe(result.focus!.reference);
    const back = await turn(again, "back");
    expect(back.choices.map((c) => c.reference)).toEqual(account.choices.map((c) => c.reference));
  });

  async function proposalFixture() {
    const dealId = randomUUID(),
      lead = randomUUID(),
      rateId = randomUUID();
    await sql(
      "insert into leads(id,company_name,assigned_to,source) values($1,'Harbour Retail',$2,'email')",
      lead,
      actor.owner,
    );
    await sql(
      "insert into deals(id,owner,lead_id,name,stage,probability,value,expected_close_date) values($1,$2,$3,'Winter launch','qualified',40,400,'2099-02-01')",
      dealId,
      actor.owner,
      lead,
    );
    await sql(
      "insert into pricing_templates(id,service,currency,unit_price,active) values($1,'Session artwork','HKD',100.01,true)",
      rateId,
    );
    const [{ id: templateId }] = await sql(
      "select id from quote_templates where active and business_unit='fimmick' limit 1",
    );
    const line = {
      rate_id: rateId,
      quantity: 1,
      description: "Launch artwork",
      rights: "Owned channels",
    };
    const input = {
      opportunity_reference: refFor(actor.owner, "proposal-opportunity:" + dealId),
      title: "Winter campaign " + dealId.slice(0, 8),
      objective: "Generate retail enquiries",
      audience: "Local shoppers",
      kpi: "80 enquiries",
      template_id: templateId,
      currency: "HKD",
      planned_budget: 150,
      payment_terms: "Net 30",
      valid_until: "2099-01-31",
      preference: "within_budget",
      options: [
        {
          name: "Launch",
          summary: "One launch visual",
          timeline: "One week",
          dependencies: "Approved copy",
          exclusions: "Photography",
          deliverables: [{ ...line, pricing: { mode: "standard" } }],
        },
        {
          name: "Launch and follow-up",
          summary: "Two campaign visuals",
          timeline: "Two weeks",
          dependencies: "Product images",
          exclusions: "Paid media",
          deliverables: [
            {
              ...line,
              quantity: 2,
              description: "Launch and reminder artwork",
              pricing: { mode: "discount", discount: 12.5, reason: "Reuse approved layout" },
            },
          ],
        },
      ],
    };
    return { dealId, input };
  }
  function separateComparisonTime() {
    vi.mocked(database.transaction).mockImplementationOnce((work) =>
      work({
        query: (text, params) =>
          (db as database.Queryable).query(
            text.includes("insert into proposal_option_sets(")
              ? text
                  .replace("proposal_option_sets(", "proposal_option_sets(created_at,")
                  .replace("values(", "values(statement_timestamp(),")
              : text,
            params,
          ),
      }),
    );
  }
  it("keeps the exact pending comparison receipt without offering a different saved set", async () => {
    reader();
    flags(["PROPOSAL_ALTERNATIVES"]);
    const { input } = await proposalFixture();
    const first = await prepareProposalAlternatives(actor.owner, input);
    const pending = await find("Winter launch");
    expect(pending.step?.action).toBe("proposal_comparison");
    expect(pending.step?.expectation?.review_id).toBe(first.review_id);
    const a = await reviewProposalOptions(actor.owner, first.review_id, "save");
    if (a.status !== "saved") throw Error("Missing first comparison");
    const verify = {
      move: "verify",
      continuation: pending.continuation,
      expected_review_id: first.review_id,
      receipt: a.receipt,
    };
    const same = await read(verify);
    expect(same.status).toBe("verified");
    expect(same.step?.call?.arguments.option_set_id).toBe(a.option_set_id);
    const second = await prepareProposalAlternatives(actor.owner, {
      ...input,
      title: "Another comparison",
    });
    separateComparisonTime();
    const b = await reviewProposalOptions(actor.owner, second.review_id, "save");
    if (b.status !== "saved") throw Error("Missing second comparison");
    const wrong = await read({ ...verify, receipt: b.receipt });
    expect(wrong.status).toBe("unverified");
    expect(wrong.continuation === pending.continuation).toBe(true);
    expect(wrong.step).toBeNull();
    const historical = await read(verify);
    expect(historical.status).toBe("verified");
    expect(historical.evidence?.receipt).toBe(a.receipt);
    expect(historical.step?.call?.name).toBeUndefined();
    expect(historical.step).toBeNull();
    expect(historical.notice).toMatch(/choose|select/i);
    expect(historical.moves).toContain("select");
    const selected = await turn(historical, "select", 1);
    expect(selected.step?.call?.arguments.option_set_id).toBe(b.option_set_id);
  });
  it("requires the rechecked promotion review to verify a saved proposal choice", async () => {
    const ctx = reader();
    flags(["PROPOSAL_ALTERNATIVES"]);
    const { input } = await proposalFixture();
    const preview = await prepareProposalAlternatives(actor.owner, input);
    const set = await reviewProposalOptions(actor.owner, preview.review_id, "save");
    if (set.status !== "saved") throw Error("Expected saved options");
    const choice = await find("Winter launch");
    const call = choice.step?.call;
    expect(call?.name).toBe("prepare_proposal_option_promotion");
    const prepared = await prepareProposalOptionPromotion(
      actor.owner,
      {
        option_set_id: String(call!.arguments.option_set_id),
        option_id: set.snapshot.options[0].option_id,
        review_guard: String(call!.arguments.review_guard),
      },
      ctx,
    );
    if (prepared.status !== "preview") throw Error("Expected promotion preview");
    const current = await turn(choice, "recheck");
    expect(current.step?.expectation?.review_id).toBe(prepared.review_id);
    expect(current.step?.link?.url === prepared.review_url).toBe(true);
    const saved = await reviewProposalOptionPromotion(actor.owner, prepared.review_id, "save");
    if (saved.status !== "saved") throw Error("Expected saved promotion");
    const verify = {
      move: "verify",
      expected_review_id: prepared.review_id,
      receipt: saved.receipt,
    };
    expect((await read({ ...verify, continuation: choice.continuation })).status).toBe(
      "unverified",
    );
    expect((await read({ ...verify, continuation: current.continuation })).status).toBe("verified");
  });

  it("binds the saved option set to the displayed slot, skip, focus and promotion guard", async () => {
    const ctx = reader();
    flags(["PROPOSAL_ALTERNATIVES"]);
    const { input } = await proposalFixture();
    async function save(title: string, later = false) {
      const preview = await prepareProposalAlternatives(actor.owner, { ...input, title });
      if (later) separateComparisonTime();
      const set = await reviewProposalOptions(actor.owner, preview.review_id, "save");
      if (set.status !== "saved") throw Error("Expected saved options");
      return { option_set_id: set.option_set_id, option_id: set.snapshot.options[0].option_id };
    }
    const first = await save("First comparison");
    const current = await find("Winter launch");
    const args = current.step?.call?.arguments;
    expect(args?.option_set_id).toBe(first.option_set_id);
    const unchanged = await turn(current, "recheck");
    expect(unchanged.step?.key).toBe(current.step?.key);
    expect(unchanged.step?.call?.arguments.option_set_id).toBe(first.option_set_id);
    const guard = String(args!.review_guard);
    await sql("insert into deals(owner,name) values($1,'Winter project')", actor.owner);
    const choices = await find("Winter");
    expect(choices.choices[0].title).toBe("Winter launch");
    const next = await turn(await turn(choices, "select", 1), "skip");
    expect(next.focus?.title).toBe("Winter project");
    expect((await turn(next, "skip")).focus).toBeNull();
    // Model a second browser request without updating immutable saved sets.
    const second = await save("Second comparison", true);
    const changed = await turn(current, "recheck");
    expect.soft(changed.notice).toMatch(/changed|again/i);
    expect.soft(!!changed.step?.call).toBe(false);
    expect.soft((await turn(choices, "select", 1)).status).toBe("choose");
    expect.soft((await turn(next, "skip")).focus?.title).toBe("Winter launch");
    const fresh = await find("Winter launch");
    expect.soft(fresh.step?.key).not.toBe(current.step?.key);
    expect(fresh.step?.call?.arguments.option_set_id).toBe(second.option_set_id);
    const attempt = (selection: typeof first, review_guard: string) =>
      prepareProposalOptionPromotion(actor.owner, { ...selection, review_guard }, ctx);
    for (const selection of [first, second]) {
      const outcome = await attempt(selection, guard);
      expect.soft(outcome.status).not.toBe("preview");
    }
    expect((await attempt(second, String(fresh.step?.call?.arguments.review_guard))).status).toBe(
      "preview",
    );
  });

  it("withholds promotion when the latest comparison no longer matches current consent", async () => {
    reader();
    flags(["PROPOSAL_ALTERNATIVES"]);
    const { input } = await proposalFixture();
    const preview = await prepareProposalAlternatives(actor.owner, input);
    expect((await reviewProposalOptions(actor.owner, preview.review_id, "save")).status).toBe(
      "saved",
    );
    expect((await find("Winter launch")).step?.call?.name).toBe(
      "prepare_proposal_option_promotion",
    );
    vi.mocked(access.leadConsent).mockResolvedValue("d".repeat(64));
    expect((await find("Winter launch")).step?.call?.name).toBeUndefined();
  });

  it("rechecks a private revision through the rejected quote and its expanded brief", async () => {
    const ctx = reader();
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
    const confirmed = await reviewCampaignBrief(owner, brief.review_id, "save");
    const fields = {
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
    };
    const initial = await prepareQuotation(owner, fields);
    const original = await reviewQuotation(owner, initial.review_id, "submit");
    const { digest } = await managerQuotation(manager, original.quotationId!);
    await managerQuotation(manager, original.quotationId!, {
      digest,
      action: "reject",
      notes: "Revise",
    });
    const direct = await find(
      refFor(owner, "client-session:quotation:private:" + original.quotationId),
    );
    const expanded = await find("Historical webinar");
    expect(expanded.focus?.reference).toBe(direct.focus?.reference);
    const preview = await prepareQuotation(
      owner,
      { ...fields, review_guard: String(direct.step?.call?.arguments.review_guard) },
      ctx,
    );
    if (!("review_id" in preview)) throw Error("Expected guarded revision");
    const checked = [];
    for (const page of [direct, expanded]) {
      const current = await turn(page, "recheck");
      expect.soft(current.status).toBe("focused");
      expect.soft(current.step?.expectation?.review_id).toBe(preview.review_id);
      expect.soft(current.step?.link?.url === preview.review_url).toBe(true);
      expect.soft(current.step?.call?.name).toBeUndefined();
      checked.push(current);
    }
    const savedRevision = await reviewQuotation(owner, preview.review_id, "save");
    for (const page of checked) {
      const request = {
        move: "verify",
        continuation: page.continuation,
        expected_review_id: preview.review_id,
        receipt: savedRevision.receipt,
      };
      expect((await read({ ...request, receipt: original.receipt })).status).toBe("unverified");
      const current = await read(request);
      expect(current.status).toBe("verified");
      expect(current.focus?.reference).toBe(
        refFor(owner, "client-session:quotation:private:" + savedRevision.quotationId),
      );
      expect(current.step?.action).toBe("quotation_submission");
    }
  });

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
    const verify = {
      move: "verify",
      expected_review_id: prepared.review.reviewId,
      receipt: saved.review.receipt.receiptId,
    };
    expect((await read({ ...verify, continuation: focus.continuation })).status).toBe("unverified");
    const pending = await read({ ...verify, continuation: current.continuation });
    expect(pending).toMatchObject({
      status: "verified",
      step: { owner: "Manager", action: "quotation_decision" },
    });
    expect(pending.step?.call).toBeUndefined();
    expect(pending.step?.link?.audience).toBe("manager");
  });
});
