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
import { localDay } from "@/lib/sales-briefing";
import {
  listProposalOpportunities,
  listProposalOptions,
  prepareProposalAlternatives,
  proposalAccess,
  proposalAlternativesEnabled,
  proposalOptionSet,
  reviewProposalOptions,
} from "@/server/commands/proposal-alternatives.server";
import * as receipts from "@/server/commands/receipts.server";
import { saveBrief } from "@/server/commands/sales-brief.server";
import { saveSalesQuote } from "@/server/commands/sales-quote.server";
import { transaction } from "@/server/db/neon.server";
import { refFor } from "@/server/native-ops/briefing-access.server";

const stale = { status: "stale", saved: false };

async function prepare({ ownerId, input }: ProposalFixture) {
  const preview = await prepareProposalAlternatives(ownerId, input);
  return { ...preview, id: proposalReviewId(preview.review_url) };
}

async function state({ db, ownerId, dealId }: ProposalFixture) {
  return (
    await db.query(
      `select to_jsonb(d) deal,
         (select count(*)::int from proposal_option_sets where owner_id=$1) sets,
         (select count(*)::int from command_receipts where actor_id=$1) receipts,
         (select count(*)::int from sales_briefs where created_by=$1) briefs,
         (select count(*)::int from quotes where created_by=$1 or deal_id=$2) quotes,
         (select count(*)::int from sales_quote_reviews r join quotes q on q.id=r.quote_id
            where q.created_by=$1) pricing,
         (select count(*)::int from human_approvals where requested_by=$1) approvals,
         (select count(*)::int from tasks where assigned_to=$1 or deal_id=$2) tasks,
         (select count(*)::int from job_sheets where sales_owner=$1) jobs
       from deals d where d.id=$2`,
      [ownerId, dealId],
    )
  ).rows[0];
}

async function addRenewals({ db, accountId, clientId, ownerId }: ProposalFixture) {
  const engagement = randomUUID();
  const review = randomUUID();
  const savedDeal = randomUUID();
  const linkedDeal = randomUUID();
  await db.query(
    `with product as (
       insert into products(name,billing_type) values($1,'retainer') returning id
     )
     insert into engagements(id,client_id,product_id,owner,billing_period,start_date,status)
     select $2,$3,id,$4,'monthly',current_date,'active' from product`,
    ["Renewal " + engagement, engagement, clientId, ownerId],
  );
  await db.query(
    `insert into deals(id,account_id,owner,name,renewal_engagement_id)
     values ($1,$3,$4,'Linked renewal',$5),($2,$3,$4,'Saved renewal',null)`,
    [linkedDeal, savedDeal, accountId, ownerId, engagement],
  );
  await db.query(
    `insert into sales_renewal_reviews(id,owner_id,engagement_id,client_digest,consent_digest,state,expires_at)
     values ($1,$2,$3,repeat('b',64),repeat('a',64),'saved',now()+interval '1 hour')`,
    [review, ownerId, engagement],
  );
  await db.query(
    `with brief as (
       insert into sales_briefs(client_id,created_by) values($1,$2) returning id
     ), quotation as (
       insert into quotes(client_id,created_by,deal_id,sales_brief_id)
       select $1,$2,$3,id from brief returning id,sales_brief_id
     ), receipt as (
       insert into command_receipts(actor_id,scope,idempotency_key,request_hash)
       values($2,'sales.renewal.draft',$4::uuid::text,repeat('d',64)) returning id
     )
     insert into sales_renewal_drafts(owner_id,client_id,deal_id,review_id,engagement_id,account_id,
       quote_id,brief_id,receipt_id,proposal)
     select $2,$1,$3,$4,$5,$6,quotation.id,quotation.sales_brief_id,receipt.id,$7
     from quotation,receipt`,
    [
      clientId,
      ownerId,
      savedDeal,
      review,
      engagement,
      accountId,
      {
        company: "Harbour Studio",
        goal: "renew",
        title: "Renewal",
        currency: "HKD",
        lines: [],
        total: 0,
        source_hash: "c".repeat(64),
      },
    ],
  );
  return { linkedDeal, savedDeal, engagement };
}

async function linkEditableQuote(fixture: ProposalFixture) {
  const { db, owner, leadId, dealId, input, templateId, service, rateId } = fixture;
  const brief = await saveBrief(owner, {
    leadId,
    receiptId: randomUUID(),
    version: 0,
    scope: {
      title: input.title,
      objective: input.objective,
      audience: input.audience,
      kpi: input.kpi,
      currency: input.currency,
      budget: 150,
      timeline: "One week",
      dependencies: "Copy",
      exclusions: "Media",
      deliverables: [
        { service, kind: "priced", quantity: 1, description: "Art", rights: "Digital" },
      ],
    },
  });
  const quote = await saveSalesQuote(owner, {
    briefId: brief.id,
    version: brief.version,
    receiptId: randomUUID(),
    templateId,
    prices: [{ rateId, expectedRate: 100.01, unitPrice: 100.01, discount: 0, reason: "" }],
    overBudget: false,
    validUntil: input.valid_until,
    paymentTerms: input.payment_terms,
  });
  await db.query("update deals set quote_id=$1 where id=$2", [quote.id, dealId]);
  return quote.id;
}

describe.runIf(hasProposalDatabase)("proposal options", () => {
  useProposalDatabase();

  it("lists only eligible owner references and refuses foreign, closed and renewal deals", async () => {
    const fixture = await proposalFixture();
    const { db, ownerId, otherId, leadId, input, dealId } = fixture;
    const { linkedDeal, savedDeal } = await addRenewals(fixture);
    const excluded = await db.query<{ id: string }>(
      `insert into deals(owner,name,status,stage,lead_id) values
       ($1,'Won','won','won',$3),($1,'Lost','lost','lost',$3),($1,'Closed stage','open','lost',$3),
       ($2,'Foreign','open','new',$3),($1,'No subject','open','new',null) returning id`,
      [ownerId, otherId, leadId],
    );
    expect(await listProposalOpportunities(ownerId)).toEqual({
      items: [
        {
          reference: refFor(ownerId, "proposal-opportunity:" + dealId),
          name: "Winter launch",
          subject_type: "lead",
          subject_name: "Harbour Retail",
          stage: "qualified",
          currency: "HKD",
          expected_close_date: "2099-02-01",
          promotion_blocker: null,
        },
      ],
      truncated: false,
    });
    for (const id of [linkedDeal, savedDeal, ...excluded.rows.map((row) => row.id)])
      await expect(
        prepareProposalAlternatives(ownerId, {
          ...input,
          opportunity_reference: refFor(ownerId, "proposal-opportunity:" + id),
        }),
      ).rejects.toThrow("Sales record unavailable");
    await expect(
      prepareProposalAlternatives(ownerId, {
        ...input,
        opportunity_reference: refFor(otherId, "proposal-opportunity:" + dealId),
      }),
    ).rejects.toThrow("Sales record unavailable");
    expect(
      (await db.query("select id from proposal_option_reviews where owner_id=$1", [ownerId])).rows,
    ).toEqual([]);
  });

  it("requires one owned client for an account and uses an explicit owned lead first", async () => {
    const fixture = await proposalFixture("client");
    const { db, ownerId, accountId, dealId, leadId, clientId, otherId } = fixture;
    expect((await listProposalOpportunities(ownerId)).items[0]).toMatchObject({
      subject_type: "client",
      subject_name: "Harbour Studio",
    });
    const review = await prepare(fixture);
    await db.query("update clients set account_owner=$1 where id=$2", [otherId, clientId]);
    expect((await listProposalOpportunities(ownerId)).items).toEqual([]);
    expect(await reviewProposalOptions(ownerId, review.id, "save")).toEqual(stale);
    await db.query("update clients set account_owner=$1 where id=$2", [ownerId, clientId]);
    await db.query(
      "insert into clients(company_name,account_id,account_owner) values('Other',$1,$2)",
      [accountId, ownerId],
    );
    expect((await listProposalOpportunities(ownerId)).items).toEqual([]);
    await expect(prepare(fixture)).rejects.toThrow("Sales record unavailable");
    expect(await reviewProposalOptions(ownerId, review.id, "save")).toEqual(stale);
    await db.query("update deals set lead_id=$1 where id=$2", [leadId, dealId]);
    expect((await prepare(fixture)).snapshot.subject_type).toBe("lead");
    await db.query("update accounts set account_owner=$1 where id=$2", [otherId, accountId]);
    expect((await listProposalOpportunities(ownerId)).items).toEqual([]);
    expect((await state(fixture)).sets).toBe(0);
  });

  it("distinguishes an editable guided draft from a submitted approval", async () => {
    const fixture = await proposalFixture();
    const { db, ownerId } = fixture;
    const quoteId = await linkEditableQuote(fixture);
    const blocker = async () =>
      (await listProposalOpportunities(ownerId)).items[0].promotion_blocker;
    expect(await blocker()).toBeNull();
    await db.query(
      `insert into human_approvals(approval_type,requested_by,context_data)
       values('quote_send',$1,jsonb_build_object('quote_id',$2::text))`,
      [ownerId, quoteId],
    );
    expect(await blocker()).toEqual(expect.any(String));
    expect((await prepare(fixture)).status).toBe("preview");
    await db.query("update human_approvals set status='rejected' where requested_by=$1", [ownerId]);
    expect(await blocker()).toEqual(expect.any(String));
  });

  it("blocks an editable draft with a recorded send, even after the send was superseded", async () => {
    const fixture = await proposalFixture();
    const { db, ownerId } = fixture;
    const quoteId = await linkEditableQuote(fixture);
    await db.query(
      `with version as (
         insert into quote_versions(quote_id,version_number,reason,snapshot) values($1,1,'revised','{}') returning id
       ), receipt as (
         insert into command_receipts(actor_id,scope,idempotency_key,request_hash)
         values($2,'test.send',$3,repeat('a',64)) returning id
       )
       insert into guided_quotation_sends(quote_id,brief_id,version_id,owner_id,channel,reported_sent_at,receipt_id,superseded_at)
       select q.id,q.sales_brief_id,version.id,$2,'email',now(),receipt.id,now()
       from quotes q,version,receipt where q.id=$1`,
      [quoteId, ownerId, randomUUID()],
    );
    expect((await listProposalOpportunities(ownerId)).items[0].promotion_blocker).toEqual(
      expect.any(String),
    );
  });

  it("blocks a second quote in the same brief even without a second deal link", async () => {
    const fixture = await proposalFixture();
    const { db, ownerId } = fixture;
    const quoteId = await linkEditableQuote(fixture);
    await db.query(
      `insert into quotes(created_by,lead_id,sales_brief_id)
       select created_by,lead_id,sales_brief_id from quotes where id=$1`,
      [quoteId],
    );
    expect((await listProposalOpportunities(ownerId)).items[0].promotion_blocker).toEqual(
      expect.any(String),
    );
  });

  it.each(["approved", "pending_approval", "sent", "accepted", "expired", "rejected"])(
    "reports a promotion blocker for status %s with only the quote's deal link",
    async (status) => {
      const { db, ownerId, leadId, dealId } = await proposalFixture();
      await db.query("insert into quotes(lead_id,created_by,deal_id,status) values($1,$2,$3,$4)", [
        leadId,
        ownerId,
        dealId,
        status,
      ]);
      expect((await listProposalOpportunities(ownerId)).items[0].promotion_blocker).toEqual(
        expect.any(String),
      );
    },
  );

  it("seals only a private review, prices in cents and exposes no internal IDs", async () => {
    const fixture = await proposalFixture("client");
    const { db, ownerId, dealId, input, rateId, templateId, clientId, accountId } = fixture;
    const before = await state(fixture);
    const { snapshot, status, saved, review_url, id, expires } = await prepare(fixture);
    expect({ status, saved, review_url }).toEqual({
      status: "preview",
      saved: false,
      review_url: `https://clientops-uat-20260930.vercel.app/api/proposal-options?id=${id}`,
    });
    expect(snapshot).toMatchObject({
      title: input.title,
      subject_name: "Harbour Studio",
      subject_type: "client",
      opportunity_reference: input.opportunity_reference,
      opportunity_name: "Winter launch",
      audience: input.audience,
      objective: input.objective,
      kpi: input.kpi,
      business_unit: "fimmick",
      payment_terms: "Net 30",
      valid_until: input.valid_until,
      currency: "HKD",
      planned_budget: 150,
      preference: "within_budget",
      options: [
        { total: 100.01, over_budget: false, budget_variance: 49.99 },
        {
          total: 175.02,
          over_budget: true,
          budget_variance: -25.02,
          lines: [
            { reason: "Reuse approved layout", standard: 100.01, discount: 12.5, net: 87.51 },
          ],
        },
      ],
      suggestion: { option_id: snapshot.options[0].option_id, basis: "within_budget" },
    });
    for (const internal of [ownerId, dealId, rateId, templateId, clientId, accountId])
      expect(JSON.stringify(snapshot)).not.toContain(internal);
    const reviews = await db.query(
      `select id,state,sealed,expires_at,expires_at <= created_at+interval '1 hour' capped
       from proposal_option_reviews where owner_id=$1`,
      [ownerId],
    );
    expect(reviews.rows).toEqual([
      {
        id,
        state: "pending",
        sealed: expect.any(String),
        expires_at: new Date(expires),
        capped: true,
      },
    ]);
    expect(reviews.rows[0].sealed).not.toContain("Reuse approved layout");
    expect(await reviewProposalOptions(ownerId, id)).toEqual({
      status: "pending",
      expires,
      snapshot,
    });
    expect(await state(fixture)).toEqual(before);
  });

  it("confirms one immutable version under concurrent clicks and replays the exact receipt", async () => {
    const fixture = await proposalFixture();
    const { ownerId, input, db, rateId, dealId, leadId } = fixture;
    const before = await state(fixture);
    const review = await prepare(fixture);
    const confirm = () => reviewProposalOptions(ownerId, review.id, "save");
    const [saved, concurrent] = await Promise.all([confirm(), confirm()]);
    if (saved.status !== "saved") throw new Error("Expected saved comparison");
    expect(saved).toMatchObject({ saved: true, snapshot: review.snapshot });
    expect(concurrent).toEqual(saved);
    expect(await confirm()).toEqual(saved);
    expect(await reviewProposalOptions(ownerId, review.id)).toEqual(saved);
    expect(await state(fixture)).toEqual({ ...before, sets: 1, receipts: 1 });
    const stored = await db.query(
      `select s.snapshot,r.state,r.sealed,c.scope,c.idempotency_key from proposal_option_sets s
       join proposal_option_reviews r on r.id=s.review_id join command_receipts c on c.id=s.receipt_id
       where s.id=$1 and c.id=$2 and c.actor_id=$3 and c.result is not null`,
      [saved.option_set_id, saved.receipt, ownerId],
    );
    expect(stored.rows[0]).toMatchObject({
      snapshot: { input, opportunity: { id: dealId, lead_id: leadId } },
      scope: "proposal.options.save",
      idempotency_key: review.id,
      state: "saved",
      sealed: null,
    });
    expect(stored.rows[0].snapshot.options[1].lines[0].rate_id).toBe(rateId);
    input.title = "Second comparison";
    const next = await saveProposalSet(fixture);
    expect(next.option_set_id).not.toBe(saved.option_set_id);
    expect(next.receipt).not.toBe(saved.receipt);
    expect(await confirm()).toEqual(saved);
    expect(await state(fixture)).toEqual({ ...before, sets: 2, receipts: 2 });
  });

  it("supersedes pending work under concurrent prepares and lets only one review proceed", async () => {
    const fixture = await proposalFixture();
    const { db, ownerId } = fixture;
    const first = await prepare(fixture);
    await Promise.all([prepare(fixture), prepare(fixture)]);
    const reviews = await db.query(
      "select id,state,sealed from proposal_option_reviews where owner_id=$1",
      [ownerId],
    );
    const pending = reviews.rows.filter((row) => row.state === "pending");
    expect(pending).toHaveLength(1);
    expect(
      reviews.rows.filter((row) => row.state === "superseded" && row.sealed === null),
    ).toHaveLength(2);
    expect(await reviewProposalOptions(ownerId, first.id, "save")).toEqual(stale);
    expect(await reviewProposalOptions(ownerId, pending[0].id, "cancel")).toEqual({
      status: "cancelled",
      saved: false,
    });
    expect(await reviewProposalOptions(ownerId, pending[0].id, "save")).toEqual(stale);
    expect(await state(fixture)).toMatchObject({ sets: 0, receipts: 0 });
  });

  it("orders a save racing a replacement review without losing either receipt", async () => {
    const fixture = await proposalFixture();
    const { ownerId } = fixture;
    const first = await prepare(fixture);
    const [original, replacement] = await Promise.all([
      reviewProposalOptions(ownerId, first.id, "save"),
      prepare(fixture),
    ]);
    expect(["saved", "stale"]).toContain(original.status);
    expect(await reviewProposalOptions(ownerId, first.id, "save")).toEqual(original);
    expect((await reviewProposalOptions(ownerId, replacement.id, "save")).status).toBe("saved");
    const expected = original.status === "saved" ? 2 : 1;
    expect(await state(fixture)).toMatchObject({ sets: expected, receipts: expected });
  });

  it("refuses expired work even with an otherwise active owner and consent", async () => {
    const fixture = await proposalFixture();
    const { ownerId, db, dealId } = fixture;
    const id = randomUUID();
    await db.query(
      `insert into proposal_option_reviews(id,owner_id,opportunity_id,client_digest,consent_digest,sealed,created_at,expires_at)
       values($1,$2,$3,$4,repeat('a',64),'expired',clock_timestamp(),clock_timestamp()+interval '200 milliseconds')`,
      [id, ownerId, dealId, process.env.CLIENTOPS_LEAD_DRAFT_CLIENT],
    );
    await db.query("select pg_sleep(0.25)");
    expect(await reviewProposalOptions(ownerId, id, "cancel")).toEqual(stale);
    expect(await reviewProposalOptions(ownerId, id, "save")).toEqual(stale);
    expect(await state(fixture)).toMatchObject({ sets: 0, receipts: 0 });
  });

  it("checks local validity, deal currency, active catalogue and caller-supplied totals before superseding", async () => {
    const fixture = await proposalFixture();
    const { ownerId, db, input, rateId } = fixture;
    input.valid_until = localDay(new Date(), "Asia/Singapore");
    const review = await prepare(fixture);
    for (const change of [
      { valid_until: "2000-01-01" },
      { currency: "USD" },
      { total: 1 },
      { planned_budget: -1 },
      { template_id: randomUUID() },
    ])
      await expect(prepareProposalAlternatives(ownerId, { ...input, ...change })).rejects.toThrow();
    await db.query("update pricing_templates set active=false where id=$1", [rateId]);
    await expect(prepare(fixture)).rejects.toThrow();
    expect(await reviewProposalOptions(ownerId, review.id, "save")).toEqual(stale);
    expect(
      (await db.query("select id,state from proposal_option_reviews where owner_id=$1", [ownerId]))
        .rows,
    ).toEqual([{ id: review.id, state: "pending" }]);
  });

  it.each([
    ["price", "update pricing_templates set unit_price=110 where id=$1", "rateId"],
    ["service", "update pricing_templates set service='Changed' where id=$1", "rateId"],
    ["currency", "update deals set currency='USD' where id=$1", "dealId"],
    ["stage", "update deals set stage='proposal' where id=$1", "dealId"],
    ["status", "update deals set status='won' where id=$1", "dealId"],
    ["value", "update deals set value=500 where id=$1", "dealId"],
    ["owner", "update deals set owner=null where id=$1", "dealId"],
    ["subject", "update leads set assigned_to=null where id=$1", "leadId"],
    ["company", "update leads set company_name='Changed' where id=$1", "leadId"],
  ] as const)("rejects a changed %s on read and confirmation", async (_field, sql, key) => {
    const fixture = await proposalFixture();
    const review = await prepare(fixture);
    await fixture.db.query(sql, [fixture[key]]);
    expect(await reviewProposalOptions(fixture.ownerId, review.id)).toEqual(stale);
    expect(await reviewProposalOptions(fixture.ownerId, review.id, "save")).toEqual(stale);
    expect(await state(fixture)).toMatchObject({ sets: 0, receipts: 0 });
  });

  it("rejects changed template terms and a new renewal link", async () => {
    const fixture = await proposalFixture("client");
    const { db, ownerId, templateId, dealId } = fixture;
    const { engagement, linkedDeal } = await addRenewals(fixture);
    const review = await prepare(fixture);
    const terms = "update quote_templates set default_terms_and_conditions=$2 where id=$1";
    const original = (
      await db.query("select default_terms_and_conditions from quote_templates where id=$1", [
        templateId,
      ])
    ).rows[0];
    try {
      await db.query(terms, [templateId, "Revised terms " + randomUUID()]);
      expect(await reviewProposalOptions(ownerId, review.id, "save")).toEqual(stale);
    } finally {
      await db.query(terms, [templateId, original.default_terms_and_conditions]);
    }
    await db.query("update deals set status='lost' where id=$1", [linkedDeal]);
    await db.query("update deals set renewal_engagement_id=$1 where id=$2", [engagement, dealId]);
    expect(await reviewProposalOptions(ownerId, review.id, "save")).toEqual(stale);
    expect((await state(fixture)).sets).toBe(0);
  });

  it("revalidates permissions, owner and consent on reads and actions", async () => {
    const fixture = await proposalFixture();
    const { ownerId, otherId, consent, leadId, db } = fixture;
    const review = await prepare(fixture);
    await expect(reviewProposalOptions(otherId, review.id)).rejects.toThrow(
      "Sales record unavailable",
    );
    vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", otherId);
    await expect(reviewProposalOptions(otherId, review.id, "save")).rejects.toThrow(
      "Sales record unavailable",
    );
    vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", ownerId);
    consent.mockResolvedValueOnce("b".repeat(64));
    await expect(reviewProposalOptions(ownerId, review.id, "save")).rejects.toThrow(
      "Sales record unavailable",
    );
    await db.query(
      `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
       values($1,'leads.view','deny','lead',$2,'Private lead',$3)`,
      [ownerId, leadId, otherId],
    );
    expect((await listProposalOpportunities(ownerId)).items).toEqual([]);
    expect(await reviewProposalOptions(ownerId, review.id, "save")).toEqual(stale);
    expect(await state(fixture)).toMatchObject({ sets: 0, receipts: 0 });
  });

  it("keeps owner history readable while disabled and blocks pending actions", async () => {
    const fixture = await proposalFixture();
    const { ownerId, input, db, otherId, rateId } = fixture;
    const review = await prepare(fixture);
    const saved = await reviewProposalOptions(ownerId, review.id, "save");
    if (saved.status !== "saved") throw new Error("Expected saved options");
    const pending = await prepare(fixture);
    vi.stubEnv("CLIENTOPS_PROPOSAL_ALTERNATIVES", "TRUE");
    expect(proposalAlternativesEnabled()).toBe(false);
    expect((await listProposalOpportunities(ownerId)).items[0].reference).toBe(
      input.opportunity_reference,
    );
    await expect(prepare(fixture)).rejects.toThrow("Sales record unavailable");
    await expect(reviewProposalOptions(ownerId, pending.id, "save")).rejects.toThrow(
      "Sales record unavailable",
    );
    await db.query("update pricing_templates set active=false where id=$1", [rateId]);
    expect(await reviewProposalOptions(ownerId, review.id)).toEqual(saved);
    const history = await listProposalOptions(ownerId, input.opportunity_reference);
    expect(history.items).toHaveLength(1);
    expect(history.items[0]).toEqual({
      option_set_id: saved.option_set_id,
      receipt: saved.receipt,
      opportunity_reference: input.opportunity_reference,
      title: input.title,
      currency: "HKD",
      planned_budget: 150,
      created_at: expect.any(String),
      promotions: [],
      suggestion: saved.snapshot.suggestion,
      options: saved.snapshot.options.map(
        ({ option_id, name, total, over_budget, budget_variance }) => ({
          option_id,
          name,
          total,
          over_budget,
          budget_variance,
        }),
      ),
    });
    expect((await listProposalOptions(ownerId, "0".repeat(24))).items).toEqual([]);
    vi.stubEnv("CLIENTOPS_LEAD_DRAFT_OWNER", otherId);
    expect((await listProposalOptions(otherId)).items).toEqual([]);
    await expect(reviewProposalOptions(otherId, review.id)).rejects.toThrow(
      "Sales record unavailable",
    );
    expect(await state(fixture)).toMatchObject({ sets: 1, receipts: 1 });
  });

  it("withholds saved sets from both history and promotion after the account changes hands", async () => {
    const fixture = await proposalFixture("client");
    const { db, ownerId, otherId, accountId } = fixture;
    const preview = await prepare(fixture);
    const saved = await reviewProposalOptions(ownerId, preview.id, "save");
    if (saved.status !== "saved") throw new Error("Expected saved options");
    const load = () =>
      transaction(async (connection) =>
        proposalOptionSet(
          connection,
          await proposalAccess(ownerId, connection),
          saved.option_set_id,
        ),
      );
    expect(await load()).toMatchObject({ id: saved.option_set_id });
    await db.query("update accounts set account_owner=$1 where id=$2", [otherId, accountId]);
    expect((await listProposalOptions(ownerId)).items).toEqual([]);
    await expect(reviewProposalOptions(ownerId, preview.id)).rejects.toThrow(
      "Sales record unavailable",
    );
    expect(await load()).toBeNull();
  });

  it("refuses to replay an inconsistent command receipt", async () => {
    const fixture = await proposalFixture();
    const { db, ownerId } = fixture;
    const preview = await prepare(fixture);
    const saved = await reviewProposalOptions(ownerId, preview.id, "save");
    if (saved.status !== "saved") throw new Error("Expected saved options");
    await db.query(
      "update command_receipts set result=jsonb_set(result,'{receipt}',to_jsonb($2::text)) where id=$1",
      [saved.receipt, randomUUID()],
    );
    expect((await listProposalOptions(ownerId)).items).toEqual([]);
    await expect(reviewProposalOptions(ownerId, preview.id, "save")).rejects.toThrow(
      "Sales record unavailable",
    );
    expect(await state(fixture)).toMatchObject({ sets: 1, receipts: 1 });
  });

  it("holds source rows through save and rolls back a failed receipt before retry", async () => {
    const fixture = await proposalFixture("client");
    const { db, ownerId, rateId, templateId, clientId, accountId, dealId } = fixture;
    const review = await prepare(fixture);
    const failure = vi
      .spyOn(receipts, "completeCommandReceipt")
      .mockImplementationOnce(async () => {
        const locks = await db.query(
          `select exists(select 1 from pricing_templates where id=$1 for update skip locked) rate,
           exists(select 1 from quote_templates where id=$2 for update skip locked) template,
           exists(select 1 from clients where id=$3 for update skip locked) client,
           exists(select 1 from accounts where id=$4 for update skip locked) account,
           exists(select 1 from deals where id=$5 for update skip locked) deal`,
          [rateId, templateId, clientId, accountId, dealId],
        );
        expect(locks.rows[0]).toEqual({
          rate: false,
          template: false,
          client: false,
          account: false,
          deal: false,
        });
        throw new Error("Receipt write failed");
      });
    try {
      await expect(reviewProposalOptions(ownerId, review.id, "save")).rejects.toThrow(
        "Receipt write failed",
      );
    } finally {
      failure.mockRestore();
    }
    expect(await state(fixture)).toMatchObject({ sets: 0, receipts: 0 });
    expect((await reviewProposalOptions(ownerId, review.id, "save")).status).toBe("saved");
  });
});
