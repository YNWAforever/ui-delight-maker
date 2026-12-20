import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  hasProposalDatabase,
  proposalFixture,
  proposalReviewId,
  saveProposalSet,
  useProposalDatabase,
  type ProposalFixture,
} from "./proposal-fixture";
import {
  prepareProposalOptionPromotion,
  readConfirmableProposalPromotions,
  resolveProposalDestinations,
  reviewProposalOptionPromotion,
} from "@/server/commands/proposal-option-promotion.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import type { Profile } from "@/lib/types";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import { updateDeal } from "@/server/repositories/deals";
import {
  listProposalOptions,
  listProposalOpportunities,
  proposalAccess,
  proposalOptionSet,
  readProposalOpportunities,
  rebuildProposalSnapshots,
} from "@/server/commands/proposal-alternatives.server";
import {
  issueQuoteCommand,
  issueQuoteInTransaction,
} from "@/server/commands/quote-lifecycle.server";
import {
  decideGuidedQuote,
  getGuidedQuoteReview,
} from "@/server/commands/guided-quote-decision.server";
import {
  guidedApprovalBatch,
  confirmGuidedApprovalReview,
  readGuidedApprovalReview,
  prepareGuidedApprovalReview,
} from "@/server/commands/guided-quote-approval.server";
import { saveBrief } from "@/server/commands/sales-brief.server";
import { salesDigest } from "@/server/commands/sales-guard.server";
import { saveSalesQuote } from "@/server/commands/sales-quote.server";
import * as database from "@/server/db/neon.server";
import * as receipts from "@/server/commands/receipts.server";

const stale = { status: "stale", saved: false };
const blocked = { status: "blocked", saved: false, reason: expect.any(String) };

async function comparison(kind: "lead" | "client" = "lead", budget: number | null = 200) {
  const fixture = await proposalFixture(kind);
  const { db, rateId, input } = fixture;
  await db.query("update pricing_templates set unit_price=100.05 where id=$1", [rateId]);
  input.planned_budget = budget;
  input.options[0].deliverables = [
    {
      rate_id: rateId,
      description: "Two concepts",
      quantity: 2,
      rights: "Organic use",
      pricing: { mode: "custom_unit_price", unit_price: 99.99, reason: "Fixed launch fee" },
    },
  ];
  input.options[1].deliverables = [
    {
      rate_id: rateId,
      description: "Three concepts",
      quantity: 3,
      rights: "Paid social",
      pricing: { mode: "discount", discount: 10, reason: "Three concept bundle" },
    },
  ];
  const saved = await saveProposalSet(fixture);
  const choices = saved.snapshot.options.map((option) => ({
    option_set_id: saved.option_set_id,
    option_id: option.option_id,
  }));
  return { ...fixture, saved, choices };
}

type Comparison = Awaited<ReturnType<typeof comparison>>;

async function readOnly<T>({ db }: Comparison, read: (client: database.Queryable) => Promise<T>) {
  const client = await db.connect();
  try {
    await client.query("begin transaction read only");
    return await read(client as unknown as database.Queryable);
  } finally {
    await client.query("rollback");
    client.release();
  }
}

async function enableGuided({ db }: Comparison) {
  const managerId = randomUUID();
  await db.query(
    "insert into profiles(id,email,name,role,status,timezone) values($1,$2,'Proposal manager','manager','active','Asia/Singapore')",
    [managerId, managerId + "@example.invalid"],
  );
  vi.stubEnv("CLIENTOPS_QUOTATION_QUOTE_PILOT", "true");
  vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", managerId);
  vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_DECISIONS", "true");
  vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_SIGNER", "ab".repeat(32));
  vi.stubEnv("CLIENTOPS_GUIDED_APPROVAL_SUBMISSION", "true");
  vi.stubEnv("CLIENTOPS_RENEWAL_FOLLOWTHROUGH", "true");
  return managerId;
}

async function prepareApproval({ ownerId }: Comparison, quoteId: string) {
  const prepared = await prepareGuidedApprovalReview(ownerId, quoteId);
  if (prepared.state !== "review") throw new Error(prepared.reason);
  return prepared.review;
}

async function prepare(fixture: Comparison, index = 1) {
  const preview = await prepareProposalOptionPromotion(fixture.ownerId, fixture.choices[index]);
  expect(preview.status).toBe("preview");
  if (preview.status !== "preview") throw new Error("Expected an eligible promotion");
  const id = proposalReviewId(preview.review_url);
  expect(preview.review_url).toBe(
    `https://clientops-uat-20260930.vercel.app/api/proposal-option-promotion?id=${id}`,
  );
  expect(preview.saved).toBe(false);
  return { ...preview, id };
}

async function promote(fixture: Comparison, index = 1) {
  const { id } = await prepare(fixture, index);
  const result = await reviewProposalOptionPromotion(fixture.ownerId, id, "save");
  expect(result.status).toBe("saved");
  if (result.status !== "saved") throw new Error("Expected a saved quotation");
  return { id, result };
}

async function submittedPromotion(fixture: Comparison) {
  const actor = await enableGuided(fixture);
  const {
    result: { quote_id },
  } = await promote(fixture);
  const review = await prepareApproval(fixture, quote_id);
  const confirmed = await confirmGuidedApprovalReview(fixture.ownerId, review.reviewId);
  if (confirmed.state !== "review" || !confirmed.review.receipt)
    throw new Error("Expected pending approval");
  const { approvalId, digest } = confirmed.review.receipt;
  const decision = {
    approvalId,
    actor,
    decision: "approve" as const,
    expectedVersion: 0,
    expectedDigest: digest,
  };
  expect(await getGuidedQuoteReview(approvalId)).toMatchObject({ pendingReady: true });
  return { decision, quote_id, review };
}

async function commercialState({ db, dealId, ownerId }: ProposalFixture) {
  const { rows } = await db.query(
    `select to_jsonb(d) deal,
       (select jsonb_agg(q order by q.id) from quotes q where q.created_by=$2 or q.deal_id=d.id) quotes,
       (select jsonb_agg(b order by b.id) from sales_briefs b where b.created_by=$2) briefs,
       (select count(*)::int from sales_brief_versions where created_by=$2) versions,
       (select jsonb_agg(r order by r.quote_id) from sales_quote_reviews r
          join quotes q on q.id=r.quote_id where q.created_by=$2) reviews,
       (select count(*)::int from human_approvals where requested_by=$2) approvals,
       (select count(*)::int from command_receipts where actor_id=$2) receipts,
       (select count(*)::int from proposal_option_promotions where owner_id=$2) promotions
     from deals d where d.id=$1`,
    [dealId, ownerId],
  );
  return rows[0];
}

async function checkDigest(fixture: ProposalFixture, quoteId: string) {
  const { rows } = await fixture.db.query(
    "select digest from sales_quote_reviews where quote_id=$1",
    [quoteId],
  );
  expect(rows[0].digest).toBe(await database.transaction((db) => salesDigest(db, quoteId)));
}

async function expectRefused(fixture: Comparison, id: string) {
  const { db, ownerId, choices } = fixture;
  const before = await commercialState(fixture);
  expect(await reviewProposalOptionPromotion(ownerId, id, "save")).toEqual(stale);
  expect(await prepareProposalOptionPromotion(ownerId, choices[0])).toEqual(blocked);
  expect(await commercialState(fixture)).toEqual(before);
  expect(
    (
      await db.query(
        "select id from proposal_option_promotion_reviews where owner_id=$1 and state='pending'",
        [ownerId],
      )
    ).rows,
  ).toEqual([{ id }]);
}

describe.runIf(hasProposalDatabase)("proposal promotion", () => {
  useProposalDatabase();

  it("rejects malformed IDs and caller-supplied destination or commercial fields", async () => {
    const { db, ownerId, otherId, choices } = await comparison();
    const selection = choices[0];
    for (const raw of [
      { ...selection, option_id: "bad-id" },
      { ...selection, option_set_id: "bad-id" },
      { ...selection, option_id: randomUUID() },
      { ...selection, quote_id: randomUUID() },
      { ...selection, total: 1 },
    ]) {
      expect(await prepareProposalOptionPromotion(ownerId, raw)).toEqual(blocked);
    }
    expect(await prepareProposalOptionPromotion(otherId, selection)).toEqual(blocked);
    expect(await reviewProposalOptionPromotion(ownerId, "bad-id", "save")).toEqual(stale);
    expect(
      (
        await db.query("select id from proposal_option_promotion_reviews where owner_id=$1", [
          ownerId,
        ])
      ).rows,
    ).toEqual([]);
  });

  it("shows only the public selected option and destination number in model-facing previews", async () => {
    const fixture = await comparison("client");
    const { ownerId, dealId, clientId, accountId, templateId, rateId, saved, choices } = fixture;
    const { result } = await promote(fixture);
    const preview = await prepareProposalOptionPromotion(ownerId, choices[0]);
    if (preview.status !== "preview") throw new Error("Expected a preview");
    const { options, suggestion, ...shared } = saved.snapshot;
    expect(preview).toEqual({
      status: "preview",
      saved: false,
      review_id: new URL(preview.review_url).searchParams.get("id"),
      review_url: expect.any(String),
      expires: expect.any(String),
      summary: {
        ...shared,
        option: options[0],
        destination: { mode: "update", quote_number: result.quote_number },
      },
    });
    for (const internal of [
      ownerId,
      dealId,
      clientId,
      accountId,
      templateId,
      rateId,
      result.quote_id,
      result.brief_id,
      saved.option_set_id,
      saved.receipt,
      result.receipt,
    ])
      expect(JSON.stringify(preview)).not.toContain(internal);
    expect(preview.summary.option.lines[0]).not.toHaveProperty("rate_id");
  });

  it("previews one option and creates one linked client draft and exact receipt on concurrent save", async () => {
    const fixture = await comparison("client");
    const { db, ownerId, dealId, input, saved, service, rateId, clientId, accountId } = fixture;
    const before = await commercialState(fixture);
    const { id, summary, expires } = await prepare(fixture);
    const { options, suggestion, ...shared } = saved.snapshot;
    expect(summary).toEqual({
      ...shared,
      option: options[1],
      destination: { mode: "create", quote_number: null },
    });
    expect(summary).not.toHaveProperty("options");
    expect(summary).not.toHaveProperty("suggestion");
    expect(JSON.stringify(summary)).not.toContain("Fixed launch fee");
    expect(await reviewProposalOptionPromotion(ownerId, id)).toEqual({
      status: "pending",
      expires,
      summary,
    });
    expect(await commercialState(fixture)).toEqual(before);
    expect(
      (
        await db.query(
          `select id,state,target_draft_id,target_digest,expires_at-created_at <= interval '60 minutes' bounded
       from proposal_option_promotion_reviews where owner_id=$1 and opportunity_id=$2`,
          [ownerId, dealId],
        )
      ).rows,
    ).toEqual([
      { id, state: "pending", target_draft_id: null, target_digest: null, bounded: true },
    ]);

    const [first, second] = await Promise.all([
      reviewProposalOptionPromotion(ownerId, id, "save"),
      reviewProposalOptionPromotion(ownerId, id, "save"),
    ]);
    expect(first).toEqual(second);
    expect(first).toEqual({
      status: "saved",
      saved: true,
      receipt: expect.any(String),
      quote_id: expect.any(String),
      quote_number: expect.stringMatching(/^Q\d+$/),
      brief_id: expect.any(String),
      opportunity_reference: input.opportunity_reference,
      option_id: options[1].option_id,
      option_name: options[1].name,
      total: 270.15,
      currency: input.currency,
    });
    if (first.status !== "saved") throw new Error("Expected a saved receipt");
    const state = await commercialState(fixture);
    expect(state).toMatchObject({
      deal: {
        ...before.deal,
        quote_id: first.quote_id,
        value: 270.15,
        updated_at: expect.any(String),
      },
      quotes: [
        {
          id: first.quote_id,
          number: first.quote_number,
          created_by: ownerId,
          status: "draft",
          client_id: clientId,
          lead_id: null,
          deal_id: dealId,
          account_id: accountId,
          sales_brief_id: first.brief_id,
          quote_template_id: input.template_id,
          currency: input.currency,
          total_value: 270.15,
          payment_terms: input.payment_terms,
          valid_until: input.valid_until,
          line_items: [{ service, qty: 3, unit_price: 90.05 }],
        },
      ],
      briefs: [{ id: first.brief_id, client_id: clientId, version: 1 }],
      versions: 1,
      reviews: [
        {
          quote_id: first.quote_id,
          brief_id: first.brief_id,
          brief_version: 1,
          over_budget: true,
          pricing: [
            {
              rateId,
              service,
              quantity: 3,
              description: "Three concepts",
              rights: "Paid social",
              standard: 100.05,
              gross: 100.05,
              discount: 10,
              reason: "Three concept bundle",
              exception: true,
              net: 90.05,
              total: 270.15,
            },
          ],
        },
      ],
      approvals: 0,
      promotions: 1,
      receipts: before.receipts + 3,
    });
    const chosen = input.options[1];
    expect(
      (await db.query("select scope from sales_brief_versions where brief_id=$1", [first.brief_id]))
        .rows,
    ).toEqual([
      {
        scope: {
          title: input.title,
          objective: input.objective,
          audience: input.audience,
          kpi: input.kpi,
          customer_name: saved.snapshot.subject_name,
          currency: input.currency,
          budget: 200,
          timeline: chosen.timeline,
          exclusions: chosen.exclusions,
          dependencies: chosen.dependencies,
          deliverables: [
            {
              service,
              description: "Three concepts",
              quantity: 3,
              rights: "Paid social",
              kind: "priced",
            },
          ],
        },
      },
    ]);
    expect(
      (
        await db.query(
          `select c.id,c.result from command_receipts c
       join proposal_option_promotions p on p.receipt_id=c.id and p.owner_id=c.actor_id
       join proposal_option_promotion_reviews r on r.id=p.review_id and r.receipt_id=c.id
       where c.scope='proposal.options.promote' and c.actor_id=$1 and c.idempotency_key=$2
         and r.state='saved' and r.sealed is null and r.result_quote_id=p.quote_id
         and p.quote_id=$3 and p.brief_id=$4 and p.option_id=$5 and p.option_set_id=$6 and p.opportunity_id=$7`,
          [
            ownerId,
            id,
            first.quote_id,
            first.brief_id,
            first.option_id,
            saved.option_set_id,
            dealId,
          ],
        )
      ).rows,
    ).toEqual([{ id: first.receipt, result: first }]);
    await checkDigest(fixture, first.quote_id);
    expect(await reviewProposalOptionPromotion(ownerId, id, "save")).toEqual(first);
    expect(await commercialState(fixture)).toEqual(state);
  });

  it("updates one draft, supersedes a pending approval review and keeps the earlier receipt exact", async () => {
    const fixture = await comparison();
    const { db, ownerId, otherId, leadId, dealId, choices } = fixture;
    const managerId = await enableGuided(fixture);
    const first = await promote(fixture);
    const { quote_id, quote_number, brief_id } = first.result;
    const approval = await prepareApproval(fixture, quote_id);
    expect(approval).toMatchObject({ state: "pending", reviewerId: managerId, receipt: null });
    expect(
      (
        await db.query(
          "select quote_id, reviewer_id from guided_quote_approval_reviews where owner_id=$1",
          [ownerId],
        )
      ).rows,
    ).toEqual([{ quote_id, reviewer_id: managerId }]);
    const assignments = async () =>
      (
        await db.query(
          "select id,quote_id,reviewer_id,revoked_at from sales_quote_reviewer_assignments where owner_id=$1",
          [ownerId],
        )
      ).rows;
    const assigned = await assignments();
    expect(assigned).toEqual([
      { id: expect.any(String), quote_id, reviewer_id: managerId, revoked_at: null },
    ]);
    expect(await commercialState(fixture)).toMatchObject({
      approvals: 0,
      quotes: [{ status: "draft" }],
    });
    // A new configured manager must not displace the active assignment.
    await enableGuided(fixture);
    const superseded = await prepare(fixture);
    const current = await prepare(fixture, 0);
    expect(current.summary.destination).toEqual({ mode: "update", quote_number });
    const [old, updated] = await Promise.all([
      reviewProposalOptionPromotion(ownerId, superseded.id, "save"),
      reviewProposalOptionPromotion(ownerId, current.id, "save"),
    ]);
    expect(old).toEqual(stale);
    expect(updated).toMatchObject({
      status: "saved",
      quote_id,
      quote_number,
      brief_id,
      total: 199.98,
      option_id: choices[0].option_id,
      receipt: expect.not.stringMatching(first.result.receipt),
    });
    expect(await commercialState(fixture)).toMatchObject({
      deal: { quote_id, value: 199.98 },
      quotes: [
        {
          id: quote_id,
          status: "draft",
          deal_id: dealId,
          lead_id: leadId,
          account_id: null,
          total_value: 199.98,
        },
      ],
      briefs: [{ id: brief_id, version: 2 }],
      versions: 2,
      promotions: 2,
      approvals: 0,
      reviews: [
        {
          brief_version: 2,
          over_budget: false,
          pricing: [
            {
              gross: 99.99,
              discount: 0,
              quantity: 2,
              net: 99.99,
              total: 199.98,
              reason: "Fixed launch fee",
            },
          ],
        },
      ],
    });
    expect(
      (
        await db.query("select state from guided_quote_approval_reviews where quote_id=$1", [
          quote_id,
        ])
      ).rows,
    ).toEqual([{ state: "superseded" }]);
    expect(await assignments()).toEqual(assigned);
    expect(await prepareGuidedApprovalReview(ownerId, quote_id)).toMatchObject({
      state: "blocked",
      reason: "no_reviewer",
    });
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", managerId);
    await prepareApproval(fixture, quote_id);
    await checkDigest(fixture, quote_id);
    expect(await reviewProposalOptionPromotion(ownerId, current.id, "save")).toEqual(updated);
    vi.stubEnv("CLIENTOPS_PROPOSAL_ALTERNATIVES", "false");
    expect(await reviewProposalOptionPromotion(ownerId, first.id)).toEqual(first.result);
    expect(await reviewProposalOptionPromotion(ownerId, first.id, "save")).toEqual(first.result);
    expect(await reviewProposalOptionPromotion(otherId, first.id)).toEqual(stale);
  });

  it("does not assign a fallback reviewer or grant access with the pilot disabled", async () => {
    const fixture = await comparison();
    const manager = await enableGuided(fixture);
    vi.stubEnv("CLIENTOPS_QUOTATION_REVIEWER", manager);
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", "");
    await promote(fixture);
    vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", manager);
    vi.stubEnv("CLIENTOPS_QUOTATION_QUOTE_PILOT", "false");
    await promote(fixture, 0);
    expect(
      (
        await fixture.db.query(
          "select id from sales_quote_reviewer_assignments where owner_id=$1",
          [fixture.ownerId],
        )
      ).rows,
    ).toEqual([]);
  });

  it.each(["lost", "reassigned"])(
    "blocks confirmation when the promoted opportunity is %s",
    async (change) => {
      const fixture = await comparison();
      const { ownerId, dealId, otherId } = fixture;
      await enableGuided(fixture);
      const {
        result: { quote_id },
      } = await promote(fixture);
      const { reviewId } = await prepareApproval(fixture, quote_id);
      await updateDeal(
        dealId,
        change === "lost" ? { status: "lost", stage: "lost" } : { owner: otherId },
      );
      const before = await commercialState(fixture);
      expect(await confirmGuidedApprovalReview(ownerId, reviewId)).toMatchObject({
        state: "blocked",
        reason: "quote_changed",
      });
      expect(await prepareGuidedApprovalReview(ownerId, quote_id)).toMatchObject({
        state: "blocked",
        reason: "quote_changed",
      });
      expect(await readGuidedApprovalReview(ownerId, reviewId)).toBeNull();
      expect(before).toMatchObject({ approvals: 0, quotes: [{ status: "draft" }] });
      expect(await commercialState(fixture)).toEqual(before);
    },
  );

  it.each(["won", "lost", "reassigned"])(
    "blocks manager approval when the promoted opportunity is %s",
    async (change) => {
      const fixture = await comparison();
      const { ownerId, dealId, otherId, db } = fixture;
      const { decision, review, quote_id } = await submittedPromotion(fixture);
      await updateDeal(
        dealId,
        change === "reassigned"
          ? { owner: otherId }
          : change === "won"
            ? { status: "won", stage: "won" }
            : { status: "lost", stage: "lost" },
      );
      await expect(decideGuidedQuote(decision)).rejects.toMatchObject({ code: "INVALID_STATE" });
      expect(await getGuidedQuoteReview(decision.approvalId)).toMatchObject({
        pendingReady: false,
        approvalStatus: "pending",
        quoteStatus: "pending_approval",
        rowVersion: 0,
        decisionReceiptId: null,
        issuedVersionId: null,
        approvedBy: null,
      });
      const read = await readGuidedApprovalReview(ownerId, review.reviewId);
      expect(read?.current.approvalStatus).toBe("pending");
      expect(read?.current.managerUrl).toBeUndefined();
      const batch = await database.transaction((conn) => guidedApprovalBatch(conn, [quote_id]));
      expect(batch.reviews.get(quote_id)?.current).toEqual(read?.current);
      expect(
        (
          await db.query("select id from quote_versions where quote_id=$1 and reason='issued'", [
            quote_id,
          ])
        ).rows,
      ).toEqual([]);
    },
  );

  it("blocks issuance after approval when the promoted opportunity is lost", async () => {
    const fixture = await comparison();
    const { dealId, db } = fixture;
    const { decision, quote_id } = await submittedPromotion(fixture);
    await decideGuidedQuote(decision);
    const adminId = randomUUID();
    const {
      rows: [admin],
    } = await db.query<Profile>(
      "insert into profiles(id,email,name,role,status,timezone) values($1,$2,'Issuer','admin','active','Asia/Singapore') returning *",
      [adminId, adminId + "@example.invalid"],
    );
    const issuer = await loadAuthorizationForProfile(admin, db);
    await updateDeal(dealId, { status: "lost", stage: "lost" });
    await expect(issueQuoteCommand(issuer, { id: quote_id })).rejects.toThrow(/opportunity/i);
    expect(await commercialState(fixture)).toMatchObject({
      quotes: [{ status: "approved", issued_version_id: null }],
      briefs: [{ issued_quote_id: null }],
    });
    await updateDeal(dealId, { status: "open", stage: "qualified" });
    await database.transaction(async (connection) => {
      const issued = await issueQuoteInTransaction(connection, issuer, { id: quote_id });
      expect(issued.version.version_number).toBe(1);
      await expect(
        db.query("select id from deals where id=$1 for no key update nowait", [dealId]),
      ).rejects.toMatchObject({ code: "55P03" });
    });
  });

  it("checks promotion evidence for a twice-promoted quote against the live deal", async () => {
    const fixture = await comparison();
    const { ownerId, dealId, accountId } = fixture;
    await enableGuided(fixture);
    await promote(fixture);
    const {
      result: { quote_id },
    } = await promote(fixture, 0);
    await prepareApproval(fixture, quote_id);
    for (const updates of [
      { value: 1 },
      { value: 199.98, currency: "USD" },
      { currency: "HKD", quote_id: null },
      { quote_id, account_id: accountId },
      { account_id: null, lead_id: null },
    ]) {
      await updateDeal(dealId, updates);
      expect(await prepareGuidedApprovalReview(ownerId, quote_id)).toMatchObject({
        state: "blocked",
        reason: "quote_changed",
      });
    }
  });

  it("preserves a null planned budget through both saves and leaves a fresh digest", async () => {
    const fixture = await comparison("lead", null);
    const first = await promote(fixture);
    const second = await promote(fixture, 0);
    expect(second.result.quote_id).toBe(first.result.quote_id);
    expect(
      (
        await fixture.db.query(
          "select scope->'budget' as budget,scope ? 'budget' as present from sales_brief_versions where brief_id=$1",
          [first.result.brief_id],
        )
      ).rows,
    ).toEqual([
      { budget: null, present: true },
      { budget: null, present: true },
    ]);
    expect((await commercialState(fixture)).reviews).toMatchObject([{ over_budget: false }]);
    await checkDigest(fixture, first.result.quote_id);
  });

  it("refuses foreign, disabled, cancelled and changed-consent confirmations", async () => {
    const fixture = await comparison();
    const { ownerId, otherId, choices, consent } = fixture;
    const before = await commercialState(fixture);
    const pending = await prepare(fixture);
    expect(await reviewProposalOptionPromotion(otherId, pending.id)).toEqual(stale);
    expect(await reviewProposalOptionPromotion(otherId, pending.id, "save")).toEqual(stale);
    vi.stubEnv("CLIENTOPS_PROPOSAL_ALTERNATIVES", "false");
    expect(await prepareProposalOptionPromotion(ownerId, choices[0])).toEqual(blocked);
    expect(await reviewProposalOptionPromotion(ownerId, pending.id, "save")).toEqual(stale);
    vi.stubEnv("CLIENTOPS_PROPOSAL_ALTERNATIVES", "true");
    expect(await reviewProposalOptionPromotion(ownerId, pending.id, "cancel")).toEqual({
      status: "cancelled",
      saved: false,
    });
    expect(await reviewProposalOptionPromotion(ownerId, pending.id, "save")).toEqual(stale);
    const changed = await prepare(fixture);
    consent.mockResolvedValueOnce("9".repeat(64));
    expect(await reviewProposalOptionPromotion(ownerId, changed.id, "save")).toEqual(stale);
    expect(await commercialState(fixture)).toEqual(before);
  });

  it.each([
    ["explicit expiry", "5 minutes", "-1 minute"],
    ["60-minute maximum", "61 minutes", "5 minutes"],
  ])("checks the %s even before cancellation", async (_label, age, expiry) => {
    const fixture = await comparison();
    const { db, ownerId, dealId, choices } = fixture;
    const id = randomUUID();
    await db.query(
      `insert into proposal_option_promotion_reviews
       (id,owner_id,opportunity_id,option_set_id,option_id,client_digest,consent_digest,sealed,created_at,expires_at)
       values($1,$2,$3,$4,$5,$6,repeat('a',64),'expired',clock_timestamp()-$7::interval,clock_timestamp()+$8::interval)`,
      [
        id,
        ownerId,
        dealId,
        choices[0].option_set_id,
        choices[0].option_id,
        process.env.CLIENTOPS_LEAD_DRAFT_CLIENT,
        age,
        expiry,
      ],
    );
    expect(await reviewProposalOptionPromotion(ownerId, id, "cancel")).toEqual(stale);
    expect(await reviewProposalOptionPromotion(ownerId, id, "save")).toEqual(stale);
    expect(await commercialState(fixture)).toMatchObject({
      promotions: 0,
      versions: 0,
      quotes: null,
    });
  });

  it("blocks direct update and receipt readback after a quote-scoped agents.run denial", async () => {
    const fixture = await comparison();
    const { db, ownerId, otherId } = fixture;
    const first = await promote(fixture);
    const pending = await prepare(fixture, 0);
    const {
      rows: [deny],
    } = await db.query(
      "insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by) values($1,'agents.run','deny','quote',$2,'Hidden quotation',$3) returning id",
      [ownerId, first.result.quote_id, otherId],
    );
    try {
      expect((await listProposalOpportunities(ownerId)).items).toMatchObject([
        { promotion_blocker: expect.any(String) },
      ]);
      expect((await listProposalOptions(ownerId)).items).toMatchObject([{ promotions: [] }]);
      expect(await reviewProposalOptionPromotion(ownerId, first.id)).toEqual(stale);
      await expectRefused(fixture, pending.id);
    } finally {
      await db.query("delete from permission_overrides where id=$1 and profile_id=$2", [
        deny.id,
        ownerId,
      ]);
    }
  });

  it("denies saved receipt access when quotation visibility is revoked", async () => {
    const fixture = await comparison();
    const { id, result } = await promote(fixture);
    await fixture.db.query(
      `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
       values($1,'quotes.view','deny','quote',$2,'Hidden quotation',$3)`,
      [fixture.ownerId, result.quote_id, fixture.otherId],
    );
    expect(await reviewProposalOptionPromotion(fixture.ownerId, id)).toEqual(stale);
  });

  it("denies saved receipt access after the lead changes hands", async () => {
    const fixture = await comparison();
    const { id } = await promote(fixture);
    await fixture.db.query("update leads set assigned_to=$1 where id=$2", [
      fixture.otherId,
      fixture.leadId,
    ]);
    expect(await reviewProposalOptionPromotion(fixture.ownerId, id)).toEqual(stale);
  });

  it("does not replay a receipt whose total disagrees with the immutable selected option", async () => {
    const fixture = await comparison();
    const { id, result } = await promote(fixture);
    await fixture.db.query(
      "update command_receipts set result=jsonb_set(result,'{total}','1') where id=$1",
      [result.receipt],
    );
    expect(await reviewProposalOptionPromotion(fixture.ownerId, id, "save")).toEqual(stale);
    expect(await commercialState(fixture)).toMatchObject({ versions: 1, promotions: 1 });
  });

  it.each(["pending_approval", "approved", "sent", "viewed", "accepted", "rejected", "expired"])(
    "protects a %s quotation at preparation and confirmation",
    async (status) => {
      const fixture = await comparison();
      const { result } = await promote(fixture);
      const { id } = await prepare(fixture, 0);
      await fixture.db.query("update quotes set status=$1 where id=$2", [status, result.quote_id]);
      await expectRefused(fixture, id);
    },
  );

  it.each(["issued", "accepted"])("refuses %s version evidence even on a draft", async (reason) => {
    const fixture = await comparison();
    const { result } = await promote(fixture);
    const { id } = await prepare(fixture, 0);
    await fixture.db.query(
      "insert into quote_versions(quote_id,version_number,reason,snapshot) values($1,1,$2,'{}')",
      [result.quote_id, reason],
    );
    await expectRefused(fixture, id);
  });

  it("blocks a submitted approval even with a draft status", async () => {
    const fixture = await comparison();
    const { result } = await promote(fixture);
    const { id } = await prepare(fixture, 0);
    await fixture.db.query(
      `insert into human_approvals(approval_type,requested_by,assigned_to,context_data)
       values('quote_send',$1,$2,jsonb_build_object('quote_id',$3::text))`,
      [fixture.ownerId, fixture.otherId, result.quote_id],
    );
    await expectRefused(fixture, id);
  });

  it("requires a fresh review to update an independently linked, eligible quotation", async () => {
    const fixture = await comparison("client");
    const { db, owner, ownerId, dealId, clientId, accountId, service, rateId, templateId } =
      fixture;
    const { id } = await prepare(fixture);
    const brief = await saveBrief(owner, {
      clientId,
      version: 0,
      receiptId: randomUUID(),
      scope: {
        title: "Independent campaign",
        objective: "Reach",
        audience: "Buyers",
        kpi: "100 views",
        timeline: "A month",
        exclusions: "None",
        dependencies: "Assets",
        currency: "HKD",
        budget: 300,
        deliverables: [
          { kind: "priced", service, description: "Concept", quantity: 1, rights: "Organic" },
        ],
      },
    });
    const quote = await saveSalesQuote(owner, {
      briefId: brief.id,
      version: 1,
      receiptId: randomUUID(),
      templateId,
      prices: [{ rateId, expectedRate: 100.05, unitPrice: null, discount: 0, reason: "" }],
      validUntil: fixture.input.valid_until,
      paymentTerms: "Net 60",
      overBudget: false,
    });
    await db.query("update deals set quote_id=$1 where id=$2", [quote.id, dealId]);
    const before = await commercialState(fixture);
    expect(await reviewProposalOptionPromotion(ownerId, id, "save")).toEqual(stale);
    expect(await commercialState(fixture)).toEqual(before);
    await enableGuided(fixture);
    const { result } = await promote(fixture);
    await prepareApproval(fixture, quote.id);
    expect(result).toMatchObject({ quote_id: quote.id, brief_id: brief.id, total: 270.15 });
    expect(await commercialState(fixture)).toMatchObject({
      quotes: [{ id: quote.id, deal_id: dealId, account_id: accountId }],
      versions: 2,
      promotions: 1,
      approvals: 0,
    });
    await checkDigest(fixture, quote.id);
  });

  it("blocks a sibling quotation sharing the target brief even without a deal link", async () => {
    const fixture = await comparison();
    const { result } = await promote(fixture);
    const { id } = await prepare(fixture, 0);
    await fixture.db.query(
      `insert into quotes(created_by,sales_brief_id,lead_id,created_at)
       values($1,$2,$3,clock_timestamp()-interval '1 day')`,
      [fixture.ownerId, result.brief_id, fixture.leadId],
    );
    await expectRefused(fixture, id);
  });

  it("refuses another linked draft even when the original is still editable", async () => {
    const fixture = await comparison();
    await promote(fixture);
    const { id } = await prepare(fixture, 0);
    await fixture.db.query("insert into quotes(created_by,deal_id,lead_id) values($1,$2,$3)", [
      fixture.ownerId,
      fixture.dealId,
      fixture.leadId,
    ]);
    await expectRefused(fixture, id);
  });

  it("refuses a concurrently locked draft and allows retry after the edit rolls back", async () => {
    const fixture = await comparison();
    const { result } = await promote(fixture);
    const { id } = await prepare(fixture, 0);
    const before = await commercialState(fixture);
    const editor = await fixture.db.connect();
    try {
      await editor.query("begin");
      await editor.query("update quotes set payment_terms='Editing' where id=$1", [
        result.quote_id,
      ]);
      expect(await reviewProposalOptionPromotion(fixture.ownerId, id, "save")).toEqual(stale);
    } finally {
      await editor.query("rollback");
      editor.release();
    }
    expect(await commercialState(fixture)).toEqual(before);
    expect(await reviewProposalOptionPromotion(fixture.ownerId, id, "save")).toMatchObject({
      status: "saved",
      quote_id: result.quote_id,
      total: 199.98,
    });
  });

  it.each([
    "owner",
    "brief subject",
    "second opportunity",
    "detached deal",
    "currency",
    "brief version",
  ])("refuses conflicting destination evidence from a changed %s", async (change) => {
    const fixture = await comparison();
    const { db, ownerId, otherId, leadId, clientId } = fixture;
    const { result } = await promote(fixture);
    const { id } = await prepare(fixture, 0);
    const { quote_id, brief_id } = result;
    switch (change) {
      case "owner":
        await db.query("update quotes set created_by=$1 where id=$2", [otherId, quote_id]);
        break;
      case "brief subject":
        await db.query("update sales_briefs set lead_id=null,client_id=$1 where id=$2", [
          clientId,
          brief_id,
        ]);
        break;
      case "second opportunity":
        await db.query("insert into deals(name,owner,lead_id,quote_id) values('Other',$1,$2,$3)", [
          ownerId,
          leadId,
          quote_id,
        ]);
        break;
      case "detached deal":
        await db.query("update quotes set deal_id=$1 where id=$2", [randomUUID(), quote_id]);
        break;
      case "currency":
        await db.query("update quotes set currency='USD' where id=$1", [quote_id]);
        break;
      case "brief version":
        await db.query("update sales_briefs set version=version+1 where id=$1", [brief_id]);
        break;
    }
    await expectRefused(fixture, id);
  });

  it("rejects an independently edited draft even after its digest is refreshed", async () => {
    const fixture = await comparison();
    const { db, ownerId } = fixture;
    const { result } = await promote(fixture);
    const { id } = await prepare(fixture, 0);
    await db.query("update quotes set payment_terms='Independent edit' where id=$1", [
      result.quote_id,
    ]);
    await expectRefused(fixture, id);
    const digest = await database.transaction((connection) =>
      salesDigest(connection, result.quote_id),
    );
    await db.query("update sales_quote_reviews set digest=$2 where quote_id=$1", [
      result.quote_id,
      digest,
    ]);
    const edited = await commercialState(fixture);
    expect(await reviewProposalOptionPromotion(ownerId, id, "save")).toEqual(stale);
    expect(await commercialState(fixture)).toEqual(edited);
    await db.query("update quotes set status='revised' where id=$1", [result.quote_id]);
    const revised = await promote(fixture, 0);
    expect(revised.result).toMatchObject({
      quote_id: result.quote_id,
      brief_id: result.brief_id,
      total: 199.98,
    });
  });

  it("refuses changed template terms within an isolated transaction", async () => {
    const fixture = await comparison();
    const { id } = await prepare(fixture);
    const connection = await fixture.db.connect();
    const isolated = vi
      .spyOn(database, "transaction")
      .mockImplementation((work) => work(connection as unknown as database.Queryable));
    try {
      await connection.query("begin");
      await connection.query(
        "update quote_templates set default_terms_and_conditions='Changed ' || id where id=$1",
        [fixture.templateId],
      );
      await expectRefused(fixture, id);
    } finally {
      isolated.mockRestore();
      await connection.query("rollback");
      connection.release();
    }
  });

  it.each(["owner", "closed", "renewal", "rate", "validity"])(
    "fails closed after a change to the opportunity or its %s evidence",
    async (change) => {
      const fixture = await comparison("client");
      const { id } = await prepare(fixture);
      const { db, dealId, clientId, otherId, rateId, input } = fixture;
      try {
        switch (change) {
          case "owner":
            await db.query("update deals set owner=$1 where id=$2", [otherId, dealId]);
            break;
          case "closed":
            await db.query("update deals set status='won',stage='won' where id=$1", [dealId]);
            break;
          case "renewal":
            await db.query(
              `with product as (insert into products(name,billing_type) values('Task 5','retainer') returning id),
               engagement as (insert into engagements(client_id,product_id,billing_period)
                 select $1,id,'annual' from product returning id)
               update deals set renewal_engagement_id=engagement.id from engagement where deals.id=$2`,
              [clientId, dealId],
            );
            break;
          case "rate":
            await db.query("update pricing_templates set unit_price=101 where id=$1", [rateId]);
            break;
          case "validity":
            vi.useFakeTimers({ toFake: ["Date"] });
            vi.setSystemTime(new Date(Date.parse(input.valid_until) + 86_400_000));
            break;
        }
        await expectRefused(fixture, id);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("rejects a value change while still permitting a fresh review", async () => {
    const fixture = await comparison();
    const { id } = await prepare(fixture);
    await fixture.db.query("update deals set value=value+1 where id=$1", [fixture.dealId]);
    const changed = await commercialState(fixture);
    expect(await reviewProposalOptionPromotion(fixture.ownerId, id, "save")).toEqual(stale);
    expect(await commercialState(fixture)).toEqual(changed);
    await prepare(fixture);
  });

  it.each(["create", "update"])("rolls back a late %s failure and permits retry", async (mode) => {
    const fixture = await comparison();
    if (mode === "update") await promote(fixture);
    await enableGuided(fixture);
    const { id } = await prepare(fixture, 0);
    const before = await commercialState(fixture);
    const complete = receipts.completeCommandReceipt;
    const failure = vi
      .spyOn(receipts, "completeCommandReceipt")
      .mockImplementation(async (db, ticket, value) => {
        await complete(db, ticket, value);
        if (value && typeof value === "object" && "option_id" in value)
          throw new Error("Injected receipt failure");
      });
    try {
      await expect(reviewProposalOptionPromotion(fixture.ownerId, id, "save")).rejects.toThrow(
        "Injected receipt failure",
      );
    } finally {
      failure.mockRestore();
    }
    expect(await commercialState(fixture)).toEqual(before);
    expect(
      (
        await fixture.db.query(
          "select id from sales_quote_reviewer_assignments where owner_id=$1",
          [fixture.ownerId],
        )
      ).rows,
    ).toEqual([]);
    expect(await reviewProposalOptionPromotion(fixture.ownerId, id, "save")).toMatchObject({
      status: "saved",
      total: 199.98,
    });
  });

  it("reads eligible proposal choices inside a read-only transaction without locks", async () => {
    const fixture = await comparison();
    const { db, ownerId, rateId, dealId, saved, choices, input } = fixture;
    await readOnly(fixture, async (client) => {
      const access = await proposalAccess(ownerId, client, false);
      expect(fixture.consent).toHaveBeenLastCalledWith(ownerId, client, false);
      const set = await proposalOptionSet(client, access, saved.option_set_id, "set", false);
      if (!set) throw new Error("Missing saved comparison");
      expect(set.id).toBe(saved.option_set_id);
      const deals = await readProposalOpportunities(client, access.auth, [dealId]);
      expect(deals.map((deal) => deal.id)).toEqual([dealId]);
      const candidate = { key: set.id, opportunity: deals[0], stored: set.snapshot };
      const current = await rebuildProposalSnapshots(client, access.auth, [candidate], false);
      expect(current.get(set.id)).toEqual(set.snapshot);
      const destinations = await resolveProposalDestinations(client, access, deals, false);
      expect(destinations.get(dealId)).toEqual({ mode: "create" });
    });

    const { id, expires } = await prepare(fixture);
    const prepared = await db.query(
      "select created_at from proposal_option_promotion_reviews where id=$1",
      [id],
    );
    const inspect = () =>
      readOnly(fixture, async (client) => {
        const access = await proposalAccess(ownerId, client, false);
        return readConfirmableProposalPromotions(client, access, [id]);
      });
    expect((await inspect()).get(id)).toEqual({
      review_id: id,
      opportunity_id: dealId,
      ...choices[1],
      title: input.title,
      option_name: "Launch and follow-up",
      prepared_at: prepared.rows[0].created_at.toISOString(),
      expires_at: expires,
    });
    await db.query("update pricing_templates set unit_price=101 where id=$1", [rateId]);
    expect((await inspect()).size).toBe(0);
  });

  it("rejects mismatched deal currency before taking command catalogue locks", async () => {
    const fixture = await comparison();
    const { ownerId, saved, dealId } = fixture;
    await readOnly(fixture, async (client) => {
      const access = await proposalAccess(ownerId, client, false);
      const set = await proposalOptionSet(client, access, saved.option_set_id, "set", false);
      if (!set) throw new Error("Missing saved comparison");
      const [deal] = await readProposalOpportunities(client, access.auth, [dealId]);
      // Default locking would fail in this transaction if the mismatch reached the catalogue.
      const result = await rebuildProposalSnapshots(client, access.auth, [
        { key: set.id, opportunity: { ...deal, currency: "USD" }, stored: set.snapshot },
      ]);
      expect(result.size).toBe(0);
    });
  });

  it("batches distinct destinations and checks each chosen set and sealed review independently", async () => {
    const fixture = await comparison();
    const { db, ownerId, leadId, dealId, input } = fixture;
    const { result } = await promote(fixture);
    const update = await prepare(fixture);
    const other = randomUUID();
    await db.query("insert into deals(id,owner,lead_id,name) values($1,$2,$3,'Spring')", [
      other,
      ownerId,
      leadId,
    ]);
    const second = {
      ...fixture,
      input: {
        ...input,
        title: "Spring campaign",
        opportunity_reference: refFor(ownerId, "proposal-opportunity:" + other),
      },
    };
    const saved = await saveProposalSet(second);
    const selection = {
      option_set_id: saved.option_set_id,
      option_id: saved.snapshot.options[0].option_id,
    };
    await saveProposalSet({
      ...second,
      input: { ...second.input, title: input.title.toUpperCase() },
    });
    const create = await prepareProposalOptionPromotion(ownerId, selection);
    if (create.status !== "preview") throw new Error("Expected earlier comparison to be eligible");
    const createId = proposalReviewId(create.review_url);
    const inspect = () =>
      readOnly(fixture, async (client) => {
        const access = await proposalAccess(ownerId, client, false);
        const deals = await readProposalOpportunities(client, access.auth, null);
        const destinations = await resolveProposalDestinations(client, access, deals, false);
        expect(destinations.get(dealId)).toMatchObject({
          mode: "update",
          quote_id: result.quote_id,
          brief_id: result.brief_id,
        });
        expect(destinations.get(other)).toBeNull();
        const statements = vi.spyOn(client, "query");
        try {
          const reviews = await readConfirmableProposalPromotions(client, access, [
            update.id,
            createId,
            "bad-id",
          ]);
          expect(statements.mock.calls.length).toBeLessThanOrEqual(8);
          return reviews;
        } finally {
          statements.mockRestore();
        }
      });
    const both = await inspect();
    expect(both.get(createId)?.title).toBe("Spring campaign");
    expect(both.get(update.id)?.option_name).toBe("Launch and follow-up");
    await db.query("update deals set value=value+1 where id=$1", [dealId]);
    expect([...(await inspect()).keys()]).toEqual([createId]);
    await db.query("update command_receipts set result=result-'digest' where id=$1", [
      saved.receipt,
    ]);
    expect((await inspect()).size).toBe(0);
  });
});
