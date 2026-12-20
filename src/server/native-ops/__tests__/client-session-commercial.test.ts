import { createHash, randomUUID } from "node:crypto";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import { leadConfig } from "@/server/mcp/lead-draft-access.server";
import { sealReviewGuardForSnapshot } from "@/server/commands/review-guard.server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import type { Queryable } from "@/server/db/neon.server";
import { transaction } from "@/server/db/neon.server";
import {
  binding,
  clientSessionActors,
  clientSessionPool,
  readOnlySession,
  sessionTestTransaction,
} from "@/server/mcp/__tests__/client-session-fixture";
import { loadClientSessionCatalog } from "../client-session-directory.server";
import { refFor } from "../briefing-access.server";
import type { ClientSessionEvidence } from "../client-session-evidence.types";
import {
  readCommercialSalesEvidence,
  verifyCommercialSalesStep,
  matchRankedClientSessionCatalog,
  withClientSessionActions,
} from "../client-session-commercial.server";
import { getSalesActionCentre, getSalesGuide, getBriefing } from "../briefing.server";
import { saveBrief } from "@/server/commands/sales-brief.server";
import { saveSalesQuote } from "@/server/commands/sales-quote.server";
import {
  approvalPreparationStep,
  confirmGuidedApprovalReview,
  prepareGuidedApprovalReview,
} from "@/server/commands/guided-quote-approval.server";
import { decideGuidedQuote } from "@/server/commands/guided-quote-decision.server";
import { guidedQuotationPdf } from "@/server/commands/guided-quotation-pdf.server";
import { guidedQuotationIssue } from "@/server/commands/guided-quotation-issue.server";
import {
  recordManualSend,
  recordQuotationOutcome,
} from "@/server/commands/guided-quotation-followthrough.server";
import {
  prepareProposalAlternatives,
  reviewProposalOptions,
} from "@/server/commands/proposal-alternatives.server";
import {
  prepareProposalOptionPromotion,
  reviewProposalOptionPromotion,
} from "@/server/commands/proposal-option-promotion.server";
import { prepareRenewalDraft, reviewRenewalDraft } from "@/server/commands/renewal-draft.server";
import { clientSessionFixture } from "@/server/mcp/__tests__/client-session-fixture";
import {
  revisionState,
  saveGuidedRevision,
} from "@/server/commands/guided-quotation-revision.server";
import { acceptVerifiedRenewal } from "@/server/commands/renewal-acceptance.server";
import { acceptQuoteCommand } from "@/server/commands/quote-lifecycle.server";

describe.runIf(Boolean(process.env.DATABASE_TEST_URL))("commercial client sessions", () => {
  let pool: Pool, db: PoolClient, f: Awaited<ReturnType<typeof clientSessionActors>>;
  beforeAll(async () => {
    pool = await clientSessionPool(true);
  }, 60000);
  beforeEach(async () => {
    db = await sessionTestTransaction(pool);
    f = await clientSessionActors(db);
    vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await db.query("rollback");
    db.release();
  });
  afterAll(async () => {
    await pool?.end();
  });
  const catalog = () => loadClientSessionCatalog(f.sales, db, f.day);
  const read = () =>
    readOnlySession(db, async () =>
      readCommercialSalesEvidence(f.sales, db, f.day, await catalog()),
    );
  async function item(id: string) {
    const result = await read();
    expect(result.unavailable).toEqual([]);
    const row = result.evidence.find((e) => e.locator.id === id);
    if (!row) throw Error("Missing selected evidence");
    return row;
  }
  const sql = async (text: string, ...params: unknown[]) => (await db.query(text, params)).rows;
  const reviewId = (url: string) => new URL(url).searchParams.get("id")!;

  let manager: string;
  beforeEach(async () => {
    manager = (await f.actor("manager")).actor.profileId;
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", manager);
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_SIGNER", "ab".repeat(32));
    for (const flag of [
      "DEAL_FOLLOW_UP",
      "QUOTATION_QUOTE_PILOT",
      "GUIDED_QUOTE_DECISIONS",
      "GUIDED_APPROVAL_SUBMISSION",
      "GUIDED_QUOTE_PDFS",
      "GUIDED_QUOTE_ISSUANCE",
      "QUOTE_FOLLOWTHROUGH",
      "OFFICIAL_QUOTATIONS",
      "PROPOSAL_ALTERNATIVES",
      "RENEWAL_PLANNER",
      "RENEWAL_DRAFTS",
      "RENEWAL_FOLLOWTHROUGH",
      "GUIDED_QUOTE_REVISIONS",
    ])
      vi.stubEnv("CLIENTOPS_" + flag, "true");
  });
  function verify(
    e: ClientSessionEvidence,
    receipt?: string,
    expected = e.step!.expectation!,
    ctx = f.sales,
  ) {
    return readOnlySession(db, () =>
      verifyCommercialSalesStep(ctx, db, f.day, e.work, e.step!, expected, receipt),
    );
  }
  async function draft(label: string) {
    const { owner, sales } = f;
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
  async function submit(id: string) {
    const preview = await prepareGuidedApprovalReview(f.owner, id);
    if (preview.state !== "review") throw Error("No approval review");
    const confirmed = await confirmGuidedApprovalReview(f.owner, preview.review.reviewId);
    if (confirmed.state !== "review" || !confirmed.review.receipt)
      throw Error("Missing submission");
    return confirmed.review.receipt;
  }

  async function decide(id: string, decision: "approve" | "reject") {
    const receipt = await submit(id);
    const [approval] = await sql(
      "select row_version from human_approvals where id=$1",
      receipt.approvalId,
    );
    const result = await decideGuidedQuote({
      actor: manager,
      approvalId: receipt.approvalId,
      decision,
      expectedVersion: approval.row_version,
      expectedDigest: receipt.digest,
      notes: "Local decision for session testing",
    });
    return { receipt, result };
  }

  async function issueAndSend(id: string) {
    const owner = f.owner;
    const { receipt, result } = await decide(id, "approve");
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
      followUpDate: f.day.date,
      expectedSendId: "none",
      idempotencyKey: randomUUID(),
    });
    return { issued, review, expectedSendId: sent.sendId };
  }

  async function revise(original: string, timeline: string) {
    const state = await revisionState(f.owner, original);
    if (!state.seed) throw Error("Missing revision");
    const saved = await saveGuidedRevision(
      f.owner,
      original,
      { ...state.seed, scope: { ...state.seed.scope, timeline } },
      { expectedState: state.binding, idempotencyKey: randomUUID() },
    );
    const current = await revisionState(f.owner, original);
    if (!current.savedReceipt) throw Error("Missing replacement receipt");
    return { id: saved.quoteId, receipt: current.savedReceipt.id };
  }

  async function replacement() {
    const q = await draft("changes");
    await sql("update quotes set created_at=now()-interval '2 minutes' where id=$1", q.id);
    const { review, expectedSendId } = await issueAndSend(q.id);
    await recordQuotationOutcome(f.owner, q.id, {
      review,
      kind: "changes_requested",
      summary: "Adjust schedule",
      expectedSendId,
      expectedOutcomeId: "none",
      idempotencyKey: randomUUID(),
    });
    const original = await item(q.id);
    const first = await revise(q.id, "Three weeks");
    return { original, first, id: q.id };
  }

  it("C2 reauthorizes the exact replacement before verifying the original's revision", async () => {
    const { original, first } = await replacement();
    expect((await verify(original, first.receipt)).outcome).toBe("verified");
    f.sales.overrides.push({
      profileId: f.owner,
      capability: "quotes.view",
      effect: "deny",
      resourceType: "quote",
      resourceId: first.id,
    });
    expect((await verify(original, first.receipt)).outcome).not.toBe("verified");
  });

  it("I2 follows the rejected replacement as the exact predecessor of the next save", async () => {
    const { original, first, id } = await replacement();
    await sql("update quotes set created_at=now()-interval '1 minute' where id=$1", first.id);
    await decide(first.id, "reject");
    const rejected = await item(first.id);
    expect(rejected.step?.action).toBe("quotation_revision");
    const second = await revise(id, "Four weeks");
    expect(second.id).not.toBe(first.id);
    expect.soft((await verify(rejected, second.receipt)).outcome).toBe("verified");
    expect.soft((await verify(original, second.receipt)).outcome).not.toBe("verified");
    expect((await verify(rejected, first.receipt)).outcome).not.toBe("verified");
  });

  it("I2 rejects a prior unrelated command that names the same replacement", async () => {
    const { first, id } = await replacement();
    // These commands share one test transaction. Model separate browser
    // requests so the canonical latest-receipt read cannot tie on now().
    await sql(
      "update command_receipts set created_at=now()-interval '1 minute' where id=$1",
      first.receipt,
    );
    const editable = await item(first.id);
    const updated = await revise(id, "Updated schedule");
    expect(updated.receipt).not.toBe(first.receipt);
    const [other] = await sql(
      "insert into command_receipts(scope,actor_id,idempotency_key,request_hash,result,created_at) values('sales.quote',$1,$2,repeat('a',64),$3,now()-interval '1 day') returning id",
      f.owner,
      randomUUID(),
      { quoteId: first.id },
    );
    const wrong = {
      ...editable,
      step: {
        ...editable.step!,
        expectation: { ...editable.step!.expectation, review_id: other.id },
      },
    };
    expect((await verify(wrong, updated.receipt)).outcome).not.toBe("verified");
    expect((await verify(editable, updated.receipt)).outcome).toBe("verified");
  });

  it("I5 never verifies a pending submission after manager readiness expires", async () => {
    const q = await draft("expired");
    const preview = await prepareGuidedApprovalReview(f.owner, q.id);
    if (preview.state !== "review") throw Error("Missing preview");
    const step = await item(q.id);
    const confirmed = await confirmGuidedApprovalReview(f.owner, preview.review.reviewId);
    if (confirmed.state !== "review" || !confirmed.review.receipt)
      throw Error("Missing submission");
    const receipt = confirmed.review.receipt.receiptId;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2099-10-02T00:00:00+08:00"));
      expect((await verify(step, receipt)).outcome).not.toBe("verified");
      const current = await item(q.id);
      expect(current.step?.action).not.toBe("quotation_decision");
      expect(current.step?.link).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("I5 does not claim manager approval against conflicting quotation status", async () => {
    const q = await draft("conflict");
    const receipt = await submit(q.id);
    const pending = await item(q.id);
    const [approval] = await sql(
      "select row_version from human_approvals where id=$1",
      receipt.approvalId,
    );
    const approvalResult = await decideGuidedQuote({
      actor: manager,
      approvalId: receipt.approvalId,
      decision: "approve",
      expectedVersion: approval.row_version,
      expectedDigest: receipt.digest,
      notes: "Confirmed locally",
    });
    await sql("update quotes set status='pending_approval' where id=$1", q.id);
    expect((await verify(pending, approvalResult.receiptId)).outcome).not.toBe("verified");
  });

  // Exercise the actual ranked reader. A saved replacement and the two
  // renewal parents can all have a different fingerprint from the quote.
  it.each(["replacement", "opportunity", "engagement"] as const)(
    "R2 I5 accepts the verified %s submission focus",
    async (kind) => {
      const { owner, sales } = f;
      const clientId = "disposable-reader";
      vi.stubEnv(
        "CLIENTOPS_LEAD_DRAFT_CLIENT",
        createHash("sha256").update(clientId).digest("hex"),
      );
      const ctx: McpToolContext = {
        authorization: sales,
        session: sales.session,
        credential: { kind: "oauth", clientId },
        tokenName: "fixture",
        scopes: ["read"],
      };
      let quote: string, focus: string;
      if (kind === "replacement") {
        const { first } = await replacement();
        quote = focus = first.id;
      } else {
        const { engagement, rate } = await renewalFixture();
        const preview = await prepareRenewal(engagement, rate);
        const saved = await reviewRenewalDraft(owner, preview.review_id, "save");
        if (saved.status !== "saved") throw Error("Missing saved renewal");
        quote = saved.quotation.quote_id;
        focus = kind === "engagement" ? engagement : saved.opportunity.deal_id;
      }
      const { key, client } = leadConfig()!;
      const actor = { owner, client, consent: binding };
      const issue = (expectedReviewId: string | null) =>
        readOnlySession(db, async () => {
          const [{ number, digest }] = await sql(
            "select q.number,r.digest from quotes q join sales_quote_reviews r on r.quote_id=q.id where q.id=$1",
            quote,
          );
          let step = approvalPreparationStep(owner, quote, number, digest);
          if (expectedReviewId) {
            const result = await readCommercialSalesEvidence(sales, db, f.day, await catalog());
            expect(result.unavailable).toEqual([]);
            const projected = result.evidence.find((e) => e.locator.id === focus)?.step;
            expect(projected?.action).toBe("quotation_submission");
            expect(projected?.expectation?.review_id).toBe(expectedReviewId);
            if (kind === "replacement")
              expect(projected?.reason).toBe("Replacement draft saved by Sales");
            else
              expect(projected?.key).not.toBe(
                result.evidence.find((e) => e.locator.id === quote)?.step?.key,
              );
            step = projected!.key;
          }
          const token = await sealReviewGuardForSnapshot(
            db,
            { key, ...actor },
            {
              ...actor,
              purpose: "client-session-preview",
              parentKind: "quote",
              parentId: quote,
              step,
              expectedReviewId,
            },
          );
          if (!token) throw Error("Missing approval guard");
          return { token, ctx };
        });
      const prepared = await prepareGuidedApprovalReview(owner, quote, await issue(null));
      if (prepared.state !== "review") throw Error("Missing guarded approval: " + prepared.reason);
      const pin = await issue(prepared.review.reviewId);
      const retried = await prepareGuidedApprovalReview(owner, quote, pin);
      expect(retried.state).toBe("review");
      expect(retried).toEqual(prepared);
      if (kind !== "replacement") {
        const [deal] = await sql(
          "select deal_id from sales_renewal_drafts where quote_id=$1",
          quote,
        );
        await sql(
          "insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by) values($1,'agents.run','deny','deal',$2,'Parent revoked',$3)",
          owner,
          deal.deal_id,
          manager,
        );
        expect((await prepareGuidedApprovalReview(owner, quote, pin)).state).toBe("blocked");
      }
      expect(
        await sql("select id,state from guided_quote_approval_reviews where quote_id=$1", quote),
      ).toEqual([{ id: prepared.review.reviewId, state: "pending" }]);
    },
  );
  it("I9 reports absent guided approval storage instead of exposing an ordinary draft", async () => {
    const q = await draft("storage");
    await prepareGuidedApprovalReview(f.owner, q.id);
    expect((await item(q.id)).step?.action).toBe("quotation_submission");
    const result = await readOnlySession(db, async () =>
      readCommercialSalesEvidence(
        f.sales,
        {
          query: (text, values) =>
            (db as Queryable).query(
              text.includes("to_regclass('public.guided_quote_approval_reviews')")
                ? "select false as present"
                : text,
              values,
            ),
        },
        f.day,
        await catalog(),
      ),
    );
    expect(result.unavailable).toEqual(["guided_quote_approval_reviews"]);
    expect(result.evidence).toEqual([]);
    expect(result.rankedActionReferences).toEqual([]);
  });

  it("I8 keeps permitted commitments and safe project names beside a ranked lead action", async () => {
    const lead = randomUUID();
    await sql(
      "insert into leads(id,company_name,assigned_to,source,status) values($1,'Workspace owner',$2,'email','new')",
      lead,
      f.owner,
    );
    for (const title of ["Autumn workshop", "Phone 91234567"]) {
      await saveBrief(f.sales, {
        leadId: lead,
        version: 0,
        receiptId: randomUUID(),
        scope: {
          title,
          objective: "Test outreach",
          audience: "Guests",
          kpi: "One signup",
          timeline: "One month",
          exclusions: "None",
          dependencies: "Assets",
          currency: "HKD",
          budget: 1200,
          deliverables: [
            {
              service: "Creative",
              description: "Poster",
              quantity: 1,
              rights: "Web",
              kind: "priced",
            },
          ],
        },
      });
    }
    const ranked = await item(lead);
    expect(ranked.actionReferences).toHaveLength(1);
    expect.soft(ranked.step?.reason).toContain("Autumn workshop");
    await sql(
      "update leads set qualification_data=$1 where id=$2",
      { next_action: "Send intro deck" },
      lead,
    );
    const [task] = await sql(
      "insert into tasks(assigned_to,lead_id,title,due_date) values($1,$2,'Private task detail','2099-10-15') returning id",
      f.owner,
      lead,
    );
    const facts = await item(lead);
    expect.soft(facts.step?.reason).toContain("Send intro deck");
    expect.soft(facts.step?.reason).toContain("2099-10-15");
    expect.soft(JSON.stringify(facts.step)).not.toMatch(/91234567|Private task detail/);
    f.sales.overrides.push({
      profileId: f.owner,
      capability: "agents.run",
      effect: "deny",
      resourceType: "task",
      resourceId: task.id,
    });
    expect((await item(lead)).step?.reason).not.toContain("2099-10-15");
  });

  it("includes deal-only and project-only commitments on the authorized account", async () => {
    const fixture = await clientSessionFixture(db);
    f = { ...fixture, actor: f.actor };
    await sql("update tasks set due_date='2099-08-01' where id=$1", fixture.work);
    const [project] = await sql(
      "insert into projects(owner,account_id,name) values($1,$2,'Delivery') returning id",
      f.owner,
      fixture.account,
    );
    await sql(
      "insert into tasks(assigned_to,project_id,title,due_date) values($1,$2,'Internal delivery note','2099-08-02')",
      f.owner,
      project.id,
    );
    const account = await item(fixture.account);
    expect.soft(account.step?.reason).toContain("2099-08-01");
    expect.soft(account.step?.reason).toContain("2099-08-02");
    expect(JSON.stringify(account)).not.toMatch(/Summer artwork|Internal delivery note/);
    const other = await item(fixture.second);
    expect(JSON.stringify(other.step)).not.toMatch(/2099-08-0[12]/);
    await sql("update deals set status='won',stage='won' where id=$1", fixture.first);
    expect.soft((await item(fixture.account)).step?.reason).toContain("2099-08-01");
    f.sales.overrides.push(
      {
        profileId: f.owner,
        capability: "accounts.view",
        effect: "deny",
        resourceType: "deal",
        resourceId: fixture.first,
      },
      {
        profileId: f.owner,
        capability: "engagements.view",
        effect: "deny",
        resourceType: "project",
        resourceId: project.id,
      },
    );
    expect(JSON.stringify((await item(fixture.account)).step)).not.toMatch(/2099-08-0[12]/);
  });
  it("uses the whole ranking and the exact project, without exposing internal associations", async () => {
    const fixture = await clientSessionFixture(db);
    f = { ...fixture, actor: f.actor };
    await sql("update tasks set due_date=current_date-1 where id=$1", fixture.work);
    const result = await read();
    const refs: string[] = [];
    for (let page = 1; ; page++) {
      const current = await getSalesActionCentre(f.sales, { view: "actions", page });
      expect(JSON.stringify(current)).not.toContain(fixture.work);
      refs.push(...current.items.map((e) => e.reference));
      if (!current.next_page) break;
    }
    expect(refs.length).toBeGreaterThan(50);
    expect(result.rankedActionReferences).toEqual(refs);
    const selected = (id: string) => result.evidence.find((e) => e.locator.id === id)!;
    const ref = refFor(f.owner, "task:" + fixture.work);
    expect(selected(fixture.work).actionReferences).toEqual([ref]);
    expect(
      [...withClientSessionActions(await catalog(), result).nodes.values()]
        .filter((n) => n.aliases.includes(ref))
        .map((n) => n.locator.id),
    ).toEqual([fixture.work]);
    expect(selected(fixture.first).actionReferences).toContain(ref);
    expect(selected(fixture.next).actionReferences).not.toContain(ref);
    const leadAction = refFor(f.owner, "lead:" + fixture.backed);
    const directory = await catalog();
    expect(
      matchRankedClientSessionCatalog(directory, result, leadAction.toUpperCase()).matches,
    ).toEqual([selected(fixture.backed).work.reference]);
    expect(
      matchRankedClientSessionCatalog(directory, result, leadAction, { namedClient: "Pine Works" }),
    ).toEqual({ matches: [], conflict: "named_client" });
    const other = await readCommercialSalesEvidence(f.other, db, f.day, await catalog());
    expect(other.evidence).toEqual([]);
    expect(selected(fixture.quote).actionReferences).toEqual([]);
    expect(selected(fixture.quote).step?.link).toBeUndefined();
    expect(selected(fixture.lead).work.kind).toBe("lead");
    expect(selected(fixture.linked).work.kind).toBe("client");
    expect(selected(fixture.job).work.next_owner).toBe("Accounting");
    for (const page of [
      await getSalesGuide(f.sales, { view: "guide", move: "start" }),
      await getBriefing(f.sales, {}),
    ]) {
      expect(JSON.stringify(page)).not.toMatch(/source_key|workId|locator|hiddenMemo/);
      expect(JSON.stringify(page)).not.toContain(fixture.tasks[0]);
    }
    await sql("update deals set stage='won',status='won' where id=$1", fixture.first);
    const closed = await read();
    expect(closed.evidence.some((e) => e.locator.id === fixture.first)).toBe(false);
    expect(closed.evidence.some((e) => e.locator.id === fixture.work)).toBe(true);
    await sql("update quotes set accepted_version_id=null where id=$1", fixture.accepted);
    expect((await read()).evidence.some((e) => e.locator.id === fixture.job)).toBe(false);
  });
  it.each([false, true])(
    "verifies wrong contact followed by decline with correction=%s only while the task stays done",
    async (correction) => {
      const { id } = await draft("contact correction");
      const { review, expectedSendId } = await issueAndSend(id);
      const start = await item(id);
      const wrong = await recordQuotationOutcome(f.owner, id, {
        review,
        expectedSendId,
        expectedOutcomeId: "none",
        kind: "wrong_contact",
        summary: "Contact mismatch",
        idempotencyKey: randomUUID(),
      });
      expect((await verify(start, wrong.receiptId)).outcome).toBe("verified");
      const next = await item(id);
      expect(next.step?.action).toBe("client_outcome");
      // now() is frozen for the entire rollback fixture. Give the second insert
      // its own statement time, as it would have in a second browser request.
      vi.mocked(transaction).mockImplementationOnce((work) =>
        work({
          query: (text, params) =>
            (db as Queryable).query(
              text.includes("insert into guided_quotation_outcomes(")
                ? text
                    .replace("guided_quotation_outcomes(", "guided_quotation_outcomes(created_at,")
                    .replace("values(", "values(statement_timestamp(),")
                : text,
              params,
            ),
        }),
      );
      const decline = await recordQuotationOutcome(f.owner, id, {
        review,
        expectedSendId,
        expectedOutcomeId: wrong.outcomeId,
        kind: "declined",
        correction,
        previousOutcomeId: correction ? wrong.outcomeId : undefined,
        summary: "Client declined",
        idempotencyKey: randomUUID(),
      });
      const [closed] = await sql(
        "select task_id,last_outcome_id,state from guided_quotation_followups where send_id=$1",
        expectedSendId,
      );
      expect(closed).toMatchObject({ state: "completed", last_outcome_id: wrong.outcomeId });
      expect.soft(await verify(next, decline.receiptId)).toMatchObject({
        outcome: "verified",
        evidence: { resulting_stage: "declined", receipt: decline.receiptId },
      });
      expect((await verify(next, wrong.receiptId)).outcome).not.toBe("verified");
      expect((await verify(start, decline.receiptId)).outcome).not.toBe("verified");
      await sql("update tasks set status='open' where id=$1", closed.task_id);
      expect((await verify(next, decline.receiptId)).outcome).not.toBe("verified");
    },
  );
  it.each(["acceptance", "revision", "decline"])(
    "separates submission, decision, PDF, issuance, send and %s evidence",
    async (route) => {
      const q = await draft("official");
      // All commands share a rollback transaction. Give the original an
      // earlier creation time so PostgreSQL now() cannot tie the replacement.
      await sql("update quotes set created_at=now()-interval '1 minute' where id=$1", q.id);
      const { owner } = f;
      const prepared = await prepareGuidedApprovalReview(owner, q.id);
      if (prepared.state !== "review") throw Error("No approval review");
      const submission = await item(q.id);
      expect(submission.actionReferences).toEqual([q.reference]);
      expect(submission.step).toMatchObject({
        action: "quotation_submission",
        expectation: { review_id: prepared.review.reviewId },
        link: { audience: "you" },
      });
      expect((await verify(submission)).outcome).not.toBe("verified");
      const confirmed = await confirmGuidedApprovalReview(owner, prepared.review.reviewId);
      if (confirmed.state !== "review" || !confirmed.review.receipt)
        throw Error("Missing submission");
      const { receiptId, approvalId } = confirmed.review.receipt;
      expect((await verify(submission, receiptId)).outcome).toBe("verified");
      expect((await verify(submission, receiptId, { review_id: randomUUID() })).outcome).not.toBe(
        "verified",
      );
      expect(
        (await verify(submission, receiptId, submission.step!.expectation, f.other)).outcome,
      ).not.toBe("verified");
      const waiting = await item(q.id);
      expect(waiting.work.next_owner).toBe("Manager");
      expect(waiting.step?.link?.audience).toBe("manager");
      expect(waiting.step?.call).toBeUndefined();
      expect((await verify(waiting, receiptId)).outcome).not.toBe("verified");
      const [approval] = await sql(
        "select row_version from human_approvals where id=$1",
        approvalId,
      );
      const decision = await decideGuidedQuote({
        actor: manager,
        approvalId,
        decision: "approve",
        expectedVersion: approval.row_version,
        expectedDigest: confirmed.review.digest,
        notes: "Private approval",
      });
      expect((await verify(waiting, decision.receiptId)).outcome).toBe("verified");
      const pdfStep = await item(q.id);
      expect(pdfStep.step?.action).toBe("quotation_pdf");
      const expires = Date.now() + 3500000;
      const pdf = await guidedQuotationPdf(owner, q.id, {
        digest: confirmed.review.digest,
        expires,
      });
      expect((await verify(pdfStep, decision.receiptId)).outcome).not.toBe("verified");
      expect((await verify(pdfStep, pdf.receipt)).outcome).toBe("verified");
      const unissued = await item(q.id);
      expect(unissued.step?.link).toBeUndefined();
      await sql(
        "insert into guided_quotation_issue_grants(owner_id,quote_id,decision_receipt,pdf_receipt,granted_by,reason) values($1,$2,$3,$4,$5,'Local issue')",
        owner,
        q.id,
        decision.receiptId,
        pdf.receipt,
        manager,
      );
      const issueStep = await item(q.id);
      expect(issueStep.step?.action).toBe("quotation_issue");
      const ready = await guidedQuotationIssue(owner, q.id);
      if (ready.status !== "ready") throw Error("Expected issue grant");
      const issued = await guidedQuotationIssue(owner, q.id, { digest: ready.digest, expires });
      if (issued.status !== "issued") throw Error("Expected issuance");
      expect((await verify(issueStep, pdf.receipt)).outcome).not.toBe("verified");
      expect((await verify(issueStep, issued.receipt)).outcome).toBe("verified");
      expect((await verify(issueStep, issued.receipt, { version: issued.version })).outcome).toBe(
        "verified",
      );
      expect(
        (await verify(issueStep, issued.receipt, { version: issued.version + 1 })).outcome,
      ).not.toBe("verified");
      const send = await item(q.id);
      expect(send.step?.action).toBe("manual_send");
      const review = { digest: issued.reviewDigest, expires };
      const recorded = await recordManualSend(owner, q.id, {
        review,
        channel: "email",
        reportedSentAt: new Date().toISOString(),
        followUpDate: f.day.date,
        expectedSendId: "none",
        idempotencyKey: randomUUID(),
      });
      expect((await verify(send, issued.receipt)).outcome).not.toBe("verified");
      expect((await verify(send, recorded.receiptId)).outcome).toBe("verified");
      expect(
        (await verify(send, recorded.receiptId, { version: issued.version + 1 })).outcome,
      ).not.toBe("verified");
      const follow = await item(q.id);
      expect(follow.step?.action).toBe("client_outcome");
      if (route === "decline") {
        const declined = await recordQuotationOutcome(owner, q.id, {
          review,
          kind: "declined",
          summary: "No longer proceeding",
          expectedSendId: recorded.sendId,
          expectedOutcomeId: "none",
          idempotencyKey: randomUUID(),
        });
        expect((await verify(follow, declined.receiptId)).outcome).toBe("verified");
        await sql("update tasks set status='open' where id=$1", recorded.followUpTaskId);
        expect((await verify(follow, declined.receiptId)).outcome).not.toBe("verified");
        const current = await item(q.id);
        expect(current.work.stage).toBe("declined");
        expect(current.actionReferences).toEqual([]);
        expect(current.step?.link ?? current.step?.call).toBeUndefined();
        return;
      }
      if (route === "revision") {
        const change = await recordQuotationOutcome(owner, q.id, {
          review,
          kind: "changes_requested",
          summary: "Change timing",
          expectedSendId: recorded.sendId,
          expectedOutcomeId: "none",
          idempotencyKey: randomUUID(),
        });
        const step = await item(q.id);
        expect(step.step?.action).toBe("quotation_revision");
        const state = await revisionState(owner, q.id);
        if (!state.seed) throw Error("Missing revision");
        const saved = await saveGuidedRevision(
          owner,
          q.id,
          { ...state.seed, scope: { ...state.seed.scope, timeline: "Three weeks" } },
          { expectedState: state.binding, idempotencyKey: randomUUID() },
        );
        const revised = await revisionState(owner, q.id);
        expect((await verify(step, change.receiptId)).outcome).not.toBe("verified");
        expect((await verify(step, revised.savedReceipt!.id)).outcome).toBe("verified");
        const replacement = await item(saved.quoteId);
        expect(replacement.actionReferences).toEqual([q.reference]);
        const directory = withClientSessionActions(await catalog(), await read());
        expect(
          [...directory.nodes.values()]
            .filter((n) => n.aliases.includes(q.reference))
            .map((n) => n.locator.id),
        ).toEqual([saved.quoteId]);
        const original = await item(q.id);
        expect(original.actionReferences).toEqual([]);
        expect(original.step?.link).toBeUndefined();
        await acceptQuoteCommand(f.restricted, {
          id: q.id,
          acceptanceEvidence: { reference: "Local signed original" },
        });
        const stopped = await item(saved.quoteId);
        expect(stopped.work.next_owner).toBe("Authorized reviewer");
        expect(stopped.step?.link ?? stopped.step?.call).toBeUndefined();
        expect((await item(q.id)).actionReferences).toEqual([]);
        return;
      }
      const retry = await recordQuotationOutcome(owner, q.id, {
        review,
        kind: "no_response",
        nextFollowUpDate: f.day.date,
        expectedSendId: recorded.sendId,
        expectedOutcomeId: "none",
        idempotencyKey: randomUUID(),
      });
      expect((await verify(follow, retry.receiptId)).outcome).toBe("verified");
      const again = await item(q.id);
      expect((await verify(again, retry.receiptId)).outcome).not.toBe("verified");
      const outcome = await recordQuotationOutcome(owner, q.id, {
        review,
        kind: "client_indicated_acceptance",
        summary: "Confirmed by phone",
        expectedSendId: recorded.sendId,
        expectedOutcomeId: retry.outcomeId,
        correction: true,
        previousOutcomeId: retry.outcomeId,
        idempotencyKey: randomUUID(),
      });
      expect((await verify(follow, recorded.receiptId)).outcome).not.toBe("verified");
      expect((await verify(follow, outcome.receiptId)).outcome).not.toBe("verified");
      expect((await verify(again, outcome.receiptId)).outcome).toBe("verified");
      await sql("update tasks set status='open' where id=$1", recorded.followUpTaskId);
      expect((await verify(again, outcome.receiptId)).outcome).not.toBe("verified");
      await sql("update tasks set status='done' where id=$1", recorded.followUpTaskId);
      const accounting = await item(q.id);
      expect(accounting.work.next_owner).toBe("Accounting");
      expect(accounting.step?.call).toBeUndefined();
      expect(JSON.stringify(accounting.step)).not.toContain("Private approval");
      expect((await verify(accounting, outcome.receiptId)).outcome).not.toBe("verified");
      await sql(
        "update tasks set assigned_to=$1 where id=$2",
        f.other.actor.profileId,
        recorded.followUpTaskId,
      );
      expect((await verify(again, outcome.receiptId)).outcome).not.toBe("verified");
    },
  );
  async function proposalFixture() {
    const dealId = randomUUID(),
      lead = randomUUID(),
      rateId = randomUUID();
    await sql(
      "insert into leads(id,company_name,assigned_to,source) values($1,'Harbour Retail',$2,'email')",
      lead,
      f.owner,
    );
    await sql(
      "insert into deals(id,owner,lead_id,name,stage,probability,value,expected_close_date) values($1,$2,$3,'Winter launch','qualified',40,400,'2099-02-01')",
      dealId,
      f.owner,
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
      opportunity_reference: refFor(f.owner, "proposal-opportunity:" + dealId),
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

    return { dealId, rateId, input };
  }
  it("I1 binds a new comparison to the next immutable option set after a pricing change", async () => {
    const { dealId, rateId, input } = await proposalFixture();
    async function save() {
      const preview = await prepareProposalAlternatives(f.owner, input);
      const review_id = reviewId(preview.review_url);
      const result = await reviewProposalOptions(f.owner, review_id, "save");
      if (result.status !== "saved") throw Error("Comparison missing");
      return { review_id, receipt: result.receipt };
    }
    const old = await save();
    await sql("update pricing_templates set unit_price=110.01 where id=$1", rateId);
    const start = await item(dealId);
    expect(start.step?.action).toBe("prepare_proposal_alternatives");
    expect
      .soft((await verify(start, old.receipt, { review_id: old.review_id })).outcome)
      .not.toBe("verified");
    const fresh = await save();
    expect
      .soft((await verify(start, old.receipt, { review_id: old.review_id })).outcome)
      .not.toBe("verified");
    expect((await verify(start, fresh.receipt, { review_id: fresh.review_id })).outcome).toBe(
      "verified",
    );
  });
  it("leaves a saved comparison text-only until the salesperson chooses an option", async () => {
    const { dealId, input } = await proposalFixture();
    const start = await item(dealId);
    expect(start.step?.call?.name).toBe("prepare_proposal_alternatives");
    const preview = await prepareProposalAlternatives(f.owner, input);
    const id = reviewId(preview.review_url);
    const pendingComparison = await item(dealId);
    expect(pendingComparison.step?.link?.url).toBe(preview.review_url);
    const set = await reviewProposalOptions(f.owner, id, "save");
    if (set.status !== "saved") throw Error("Missing comparison");
    expect((await verify(start, set.receipt, { review_id: id })).outcome).toBe("verified");
    const choice = await item(dealId);
    expect(choice.step?.action).toBe("proposal_comparison");
    expect(choice.step?.link ?? choice.step?.call).toBeUndefined();
    expect((await verify(choice, set.receipt, { review_id: id })).outcome).not.toBe("verified");
    const promotion = await prepareProposalOptionPromotion(f.owner, {
      option_set_id: set.option_set_id,
      option_id: set.snapshot.options[1].option_id,
    });
    if (promotion.status !== "preview") throw Error("Missing choice");
    const pending = await item(dealId);
    expect(pending.step?.link?.url).toBe(promotion.review_url);
    const saved = await reviewProposalOptionPromotion(
      f.owner,
      reviewId(promotion.review_url),
      "save",
    );
    if (saved.status !== "saved") throw Error("Missing promotion");
    expect((await verify(pending, set.receipt)).outcome).not.toBe("verified");
    expect((await verify(pending, saved.receipt)).outcome).toBe("verified");
    expect((await item(dealId)).step?.link?.url).not.toBe(promotion.review_url);
  });
  async function renewalFixture() {
    const account = randomUUID(),
      client = randomUUID(),
      engagement = randomUUID(),
      product = randomUUID(),
      rate = randomUUID();
    await sql("insert into accounts(id,name,account_owner) values($1,'Pier',$2)", account, f.owner);
    await sql(
      "insert into clients(id,company_name,account_owner,account_id) values($1,'Pier',$2,$3)",
      client,
      f.owner,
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
      f.owner,
    );
    await sql(
      "insert into pricing_templates(id,service,currency,unit_price,active) values($1,'Pier service','HKD',500,true)",
      rate,
    );
    return { account, client, engagement, rate };
  }
  async function prepareRenewal(engagement: string, rate: string) {
    const preview = await prepareRenewalDraft(f.owner, {
      engagement_id: engagement,
      goal: "renew",
      title: "Pier renewal",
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
  it("I7 keeps inactivity ahead of an unrelated private renewal or open review", async () => {
    const { engagement, rate } = await renewalFixture();
    await sql(
      "update engagements set start_date=current_date-100,last_touch_at=current_date-80 where id=$1",
      engagement,
    );
    const check = async () => {
      const e = await item(engagement);
      expect(e.actionReferences).toHaveLength(1);
      const winner = await getSalesActionCentre(f.sales, {
        view: "actions",
        reference: e.actionReferences[0],
      });
      expect(winner.items[0].kind).toBe("inactivity");
      expect.soft(e.step?.label).toBe(winner.items[0].next);
      expect.soft(e.step?.link ?? e.step?.call).toBeUndefined();
    };
    await check();
    await prepareRenewal(engagement, rate);
    await check();
  });

  it("keeps the saved renewal stage when a ranked reminder or the quote wins", async () => {
    const { engagement, rate } = await renewalFixture();
    await sql("update engagements set renewal_date=current_date+10 where id=$1", engagement);
    const reminder = await item(engagement);
    expect(reminder.actionReferences).toHaveLength(1);
    const preview = await prepareRenewal(engagement, rate);
    const saved = await reviewRenewalDraft(f.owner, preview.review_id, "save");
    if (saved.status !== "saved") throw Error("Missing renewal");
    const id = saved.quotation.quote_id;
    const prepared = await prepareGuidedApprovalReview(f.owner, id);
    if (prepared.state !== "review") throw Error("Missing approval preview");
    const quotation = await item(id);
    const draft = await item(engagement);
    expect(draft.actionReferences).toEqual([
      ...quotation.actionReferences,
      ...reminder.actionReferences,
    ]);
    expect(draft.step?.link?.url).toBe(quotation.step?.link?.url);
    expect.soft(draft.work.stage).toBe("draft");
    await confirmGuidedApprovalReview(f.owner, prepared.review.reviewId);
    const pending = await item(engagement);
    expect(pending.actionReferences[0]).toBe(reminder.actionReferences[0]);
    expect(pending.step?.label).toBe(reminder.step?.label);
    expect(pending.step?.link ?? pending.step?.call).toBeUndefined();
    expect.soft(pending.work.stage).toBe("awaiting_manager");
  });

  async function acceptedRenewal() {
    const { engagement, rate, account } = await renewalFixture();
    const preview = await prepareRenewal(engagement, rate);
    const saved = await reviewRenewalDraft(f.owner, preview.review_id, "save");
    if (saved.status !== "saved") throw Error("Expected renewal save");
    const id = saved.quotation.quote_id;
    const { issued, review, expectedSendId } = await issueAndSend(id);
    await recordQuotationOutcome(f.owner, id, {
      review,
      expectedSendId,
      expectedOutcomeId: "none",
      kind: "client_indicated_acceptance",
      idempotencyKey: randomUUID(),
    });
    const deal = await item(saved.opportunity.deal_id),
      renewal = await item(engagement),
      quote = await item(id);
    for (const e of [deal, renewal, quote]) expect(e.step?.action).toBe("accounting_handoff");
    const accepted = await acceptVerifiedRenewal(f.restricted, {
      quoteId: id,
      issuedVersionId: issued.versionId,
      evidence: { kind: "signed_document", reference: "Local signed renewal" },
    });
    return { deal, renewal, quote, account, issued, accepted };
  }
  it("I3 and I6 bind Accounting acceptance to the focused renewal and issued version after close", async () => {
    const { deal, renewal, quote, account, issued, accepted } = await acceptedRenewal();
    const receipt = accepted.receiptId;
    expect((await catalog()).nodes.has(deal.work.reference)).toBe(false);
    for (const e of [deal, renewal, quote])
      expect.soft((await verify(e, receipt, { version: issued.version })).outcome).toBe("verified");
    for (const wrong of [
      { review_id: randomUUID() },
      { review_id: randomUUID(), version: issued.version },
      { version: issued.version + 1 },
    ]) {
      expect.soft((await verify(quote, receipt, wrong)).outcome).not.toBe("verified");
    }
    f.sales.overrides.push({
      profileId: f.owner,
      capability: "tasks.view",
      effect: "deny",
      resourceType: "account",
      resourceId: account,
    });
    expect((await verify(renewal, receipt, { version: issued.version })).outcome).not.toBe(
      "verified",
    );
  });

  it("C1 keeps job stage and billing checks out of a quote when delivery is restricted", async () => {
    const { account, accepted } = await acceptedRenewal();
    const fixture = { account, accepted: accepted.quoteId, job: accepted.jobSheetId };
    const beforeDenial = await catalog();
    const quote = await item(fixture.accepted);
    expect(quote.step?.owner).toBe("Accounting");
    for (const denial of [
      { capability: "tasks.view", resourceType: "account", resourceId: fixture.account },
      { capability: "job_sheets.view", resourceType: "job_sheet", resourceId: fixture.job },
    ] as const) {
      f.sales.overrides.push({ ...denial, profileId: f.owner, effect: "deny" });
      const restricted = await read();
      expect(restricted.evidence.some((e) => e.locator.id === fixture.job)).toBe(false);
      const safe = restricted.evidence.find((e) => e.locator.id === fixture.accepted);
      expect.soft(safe?.work.stage).toBe("accepted");
      expect.soft(safe?.step).toBeNull();
      expect.soft(safe?.actionReferences).toEqual([]);
      const refreshed = await readOnlySession(db, () =>
        readCommercialSalesEvidence(f.sales, db, f.day, beforeDenial),
      );
      expect
        .soft(refreshed.evidence.find((e) => e.locator.id === fixture.accepted)?.step)
        .toBeNull();
      f.sales.overrides.pop();
    }
  });
  it("verifies a saved renewal through its exact engagement, deal and quotation", async () => {
    const { engagement, rate } = await renewalFixture();
    const start = await item(engagement);
    expect(start.step?.call?.name).toBe("prepare_renewal_draft");
    await expect(
      readCommercialSalesEvidence(
        f.sales,
        {
          query: (text, values) => {
            if (text.includes("from pricing_templates")) throw Error("renewal pricing");
            return (db as Queryable).query(text, values);
          },
        },
        f.day,
        await catalog(),
      ),
    ).rejects.toThrow(/pricing/i);
    const preview = await prepareRenewal(engagement, rate);
    expect((await item(engagement)).step?.link?.url).toBe(preview.review_url);
    await sql("update pricing_templates set active=false where id=$1", rate);
    expect((await item(engagement)).step?.link).toBeUndefined();
    await sql("update pricing_templates set active=true where id=$1", rate);
    const saved = await reviewRenewalDraft(f.owner, preview.review_id, "save");
    if (saved.status !== "saved") throw Error("Expected renewal save");
    const expected = { review_id: preview.review_id };
    expect((await verify(start, randomUUID(), expected)).outcome).not.toBe("verified");
    expect((await verify(start, saved.receipt, expected)).outcome).toBe("verified");
    expect((await item(engagement)).step?.action).not.toBe("prepare_renewal_draft");
    await sql(
      "update deals set owner=$1 where id=$2",
      f.other.actor.profileId,
      saved.opportunity.deal_id,
    );
    expect((await verify(start, saved.receipt, expected)).outcome).not.toBe("verified");
  });
  it("drops all results and identifies the unavailable ranking source", async () => {
    const nodes = await catalog();
    const result = await readCommercialSalesEvidence(
      f.sales,
      {
        query: (text, values) => {
          if (text.includes("select t.id,t.status,t.created_at created"))
            throw Error("Unavailable tasks");
          return (db as Queryable).query(text, values);
        },
      },
      f.day,
      nodes,
    );
    expect(result).toMatchObject({
      unavailable: ["tasks"],
      evidence: [],
      rankedActionReferences: [],
    });
  });
});
