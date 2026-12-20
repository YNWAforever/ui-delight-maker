import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import type { Queryable } from "@/server/db/neon.server";
import {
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
  it("leaves a saved comparison text-only until the salesperson chooses an option", async () => {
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
  it("verifies a saved renewal through its exact engagement, deal and quotation", async () => {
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
      "insert into engagements(id,client_id,product_id,owner,value,billing_period,renewal_date,status) values($1,$2,$3,$4,2000,'monthly',current_date+10,'active')",
      engagement,
      client,
      product,
      f.owner,
    );
    await sql(
      "insert into pricing_templates(id,service,currency,unit_price,active) values($1,'Pier service','HKD',500,true)",
      rate,
    );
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
