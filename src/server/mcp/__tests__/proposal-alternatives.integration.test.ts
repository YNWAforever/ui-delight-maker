import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";

describe.runIf(Boolean(process.env.DATABASE_TEST_URL))("proposal persistence", () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_TEST_URL });
  let db: PoolClient;

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_TEST_URL!);
    if (
      !/^postgres(?:ql)?:$/.test(target.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) ||
      target.pathname !== "/clientops_uat" ||
      target.search ||
      target.hash
    )
      throw new Error("Proposal schema tests require a disposable loopback clientops_uat database");
    await runClientOpsMigrations(
      pool,
      await Promise.all(
        CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
          path,
          sql: await readFile(path, "utf8"),
        })),
      ),
    );
  }, 60000);

  beforeEach(async () => {
    db = await pool.connect();
    await db.query("begin isolation level repeatable read");
  });

  afterEach(async () => {
    try {
      await db.query("rollback");
    } finally {
      db.release();
    }
  });

  afterAll(() => pool.end());

  async function rejected(sql: string, values: unknown[], code = "23514") {
    await db.query("savepoint invalid_write");
    await expect(
      db.query(sql, values).then(() => db.query("set constraints all immediate")),
    ).rejects.toMatchObject({ code });
    await db.query("rollback to invalid_write");
    await db.query("release invalid_write");
  }

  async function receipt(owner: string, scope: string, review: string) {
    const id = randomUUID();
    await db.query(
      `insert into command_receipts(id, actor_id, scope, idempotency_key, request_hash, result)
       values ($1, $2, $3, $4, repeat('a', 64), '{}')`,
      [id, owner, scope, review],
    );
    return id;
  }

  it("proposal alternatives schema rejects duplicate pending work and protects saved records", async () => {
    const owner = `proposal-${randomUUID()}`;
    const other = `other-${randomUUID()}`;
    const lead = randomUUID();
    const deal = randomUUID();
    const otherDeal = randomUUID();
    const review = randomUUID();
    const set = randomUUID();
    const option = randomUUID();
    const alternative = randomUUID();
    const snapshot = {
      opportunity: { id: deal },
      options: [{ option_id: option }, { option_id: alternative }],
    };
    await db.query("insert into profiles(id) values ($1), ($2)", [owner, other]);
    await db.query("insert into leads(id, company_name, assigned_to) values ($1, 'Test', $2)", [
      lead,
      owner,
    ]);
    await db.query(
      `insert into deals(id, owner, name, lead_id)
       values ($1, $2, 'Proposal', $3), ($4, $2, 'Other', $3)`,
      [deal, owner, lead, otherDeal],
    );
    const prepare = `insert into proposal_option_reviews
      (id, owner_id, opportunity_id, client_digest, consent_digest, sealed, expires_at)
      values ($1, $2, $3, repeat('a', 64), repeat('b', 64), $4, clock_timestamp() + interval '1 hour')`;
    await db.query(prepare, [review, owner, deal, "sealed"]);
    await rejected(prepare, [randomUUID(), owner, deal, "sealed"], "23505");
    await rejected(prepare, [randomUUID(), other, deal, "sealed"]);
    await rejected(prepare, [randomUUID(), owner, otherDeal, null]);
    await rejected("update proposal_option_reviews set state='cancelled' where id=$1", [review]);
    await rejected("update proposal_option_reviews set opportunity_id=$1 where id=$2", [
      otherDeal,
      review,
    ]);

    const savedReceipt = await receipt(owner, "proposal.options.save", review);
    const save = `insert into proposal_option_sets
      (id, owner_id, opportunity_id, review_id, receipt_id, snapshot)
      values ($1, $2, $3, $4, $5, $6)`;
    const savedValues = [set, owner, deal, review, savedReceipt, snapshot];
    await rejected(save, savedValues);
    await rejected("update proposal_option_reviews set state='saved', sealed=null where id=$1", [
      review,
    ]);
    await db.query("update proposal_option_reviews set state='saved', sealed=null where id=$1", [
      review,
    ]);
    await rejected(save, [set, other, deal, review, savedReceipt, snapshot], "23503");
    await rejected(save, [set, owner, otherDeal, review, savedReceipt, snapshot]);
    for (const wrongReceipt of [
      await receipt(other, "proposal.options.save", review),
      await receipt(owner, "proposal.options.promote", review),
      await receipt(owner, "proposal.options.save", randomUUID()),
    ]) {
      await rejected(save, [set, owner, deal, review, wrongReceipt, snapshot]);
    }
    await rejected(save, [set, owner, deal, review, savedReceipt, { options: [] }]);
    await rejected(save, [
      set,
      owner,
      deal,
      review,
      savedReceipt,
      { options: [{ option_id: option }, { option_id: option }] },
    ]);
    await db.query(save, savedValues);
    await db.query("set constraints all immediate");
    await db.query("set constraints all deferred");
    await rejected("update proposal_option_sets set snapshot=$1 where id=$2", [
      { ...snapshot, title: "Changed" },
      set,
    ]);
    await rejected("delete from proposal_option_sets where id=$1", [set]);
    await rejected("update proposal_option_reviews set state='cancelled' where id=$1", [review]);
    await rejected("delete from proposal_option_reviews where id=$1", [review]);
    const cancelled = randomUUID();
    await db.query(prepare, [cancelled, owner, deal, "sealed"]);
    await db.query(
      "update proposal_option_reviews set state='cancelled', sealed=null where id=$1",
      [cancelled],
    );
    await rejected("delete from proposal_option_reviews where id=$1", [cancelled]);

    const secondReview = randomUUID();
    const secondSet = randomUUID();
    const secondReceipt = await receipt(owner, "proposal.options.save", secondReview);
    await db.query(prepare, [secondReview, owner, deal, "sealed"]);
    await db.query(save, [secondSet, owner, deal, secondReview, secondReceipt, snapshot]);
    await db.query("update proposal_option_reviews set state='saved', sealed=null where id=$1", [
      secondReview,
    ]);
    await db.query("set constraints all immediate");
    await db.query("set constraints all deferred");

    const promotionReview = randomUUID();
    const preparePromotion = `insert into proposal_option_promotion_reviews
      (id, owner_id, opportunity_id, option_set_id, option_id, client_digest, consent_digest,
       sealed, expires_at)
      values ($1, $2, $3, $4, $5, repeat('a', 64), repeat('b', 64), 'sealed',
              clock_timestamp() + interval '1 hour')`;
    await rejected(preparePromotion, [randomUUID(), owner, otherDeal, set, option]);
    await rejected(preparePromotion, [randomUUID(), owner, deal, set, randomUUID()]);
    await db.query(preparePromotion, [promotionReview, owner, deal, set, option]);
    await rejected(preparePromotion, [randomUUID(), owner, deal, set, alternative], "23505");
    await rejected("update proposal_option_promotion_reviews set option_id=$1 where id=$2", [
      alternative,
      promotionReview,
    ]);
    const quote = randomUUID();
    const brief = randomUUID();
    const promotionReceipt = await receipt(owner, "proposal.options.promote", promotionReview);
    await db.query("insert into sales_briefs(id, lead_id, created_by) values ($1, $2, $3)", [
      brief,
      lead,
      owner,
    ]);
    await db.query(
      `insert into quotes(id, lead_id, created_by, deal_id, sales_brief_id)
       values ($1, $2, $3, $4, $5)`,
      [quote, lead, owner, deal, brief],
    );
    await db.query("update deals set quote_id=$1 where id=$2", [quote, deal]);
    const close = `update proposal_option_promotion_reviews
      set state='saved', sealed=null, result_quote_id=$2, receipt_id=$3 where id=$1`;
    await rejected(close, [promotionReview, quote, null]);
    await rejected(close, [promotionReview, null, promotionReceipt]);
    await rejected("update proposal_option_promotion_reviews set receipt_id=$1 where id=$2", [
      promotionReceipt,
      promotionReview,
    ]);
    const promote = `insert into proposal_option_promotions
      (owner_id, opportunity_id, option_set_id, option_id, review_id, receipt_id, quote_id, brief_id)
      values ($1, $2, $3, $4, $5, $6, $7, $8)`;
    const result = [promotionReview, promotionReceipt, quote, brief];
    const promotedValues = [owner, deal, set, option, ...result];
    await rejected(promote, promotedValues);
    await db.query("savepoint review_first");
    await db.query(close, [promotionReview, quote, promotionReceipt]);
    await rejected(promote, [owner, deal, set, alternative, ...result]);
    await rejected(promote, [owner, deal, secondSet, option, ...result]);
    await rejected(promote, [owner, otherDeal, set, option, ...result]);
    await db.query("rollback to review_first");
    await db.query(promote, promotedValues);
    await rejected(close, [promotionReview, quote, savedReceipt]);
    await db.query(close, [promotionReview, quote, promotionReceipt]);
    await db.query("set constraints all immediate");
    await rejected("update proposal_option_promotions set option_id=$1 where review_id=$2", [
      alternative,
      promotionReview,
    ]);
    await rejected("delete from proposal_option_promotions where review_id=$1", [promotionReview]);
    await rejected(
      "update proposal_option_promotion_reviews set state='cancelled', receipt_id=null, result_quote_id=null where id=$1",
      [promotionReview],
    );
    await rejected("delete from proposal_option_promotion_reviews where id=$1", [promotionReview]);

    const target = `insert into proposal_option_promotion_reviews
      (id, owner_id, opportunity_id, option_set_id, option_id, client_digest, consent_digest,
       sealed, expires_at, target_draft_id, target_digest)
      values ($1, $2, $3, $4, $5, repeat('a', 64), repeat('b', 64), 'sealed',
              clock_timestamp() + interval '1 hour', $6, $7)`;
    const wrongQuote = randomUUID();
    await db.query("insert into quotes(id, lead_id, created_by, deal_id) values ($1, $2, $3, $4)", [
      wrongQuote,
      lead,
      other,
      otherDeal,
    ]);
    const next = [randomUUID(), owner, deal, set, alternative];
    const digest = "c".repeat(64);
    await rejected(target, [...next, quote, null]);
    await rejected(target, [...next, wrongQuote, digest]);
    await db.query(target, [...next, quote, digest]);
  });

  it("proposal alternatives schema allows an expired review to be superseded but blocks saving it", async () => {
    const owner = `expired-${randomUUID()}`;
    const deal = randomUUID();
    const review = randomUUID();
    await db.query("insert into profiles(id) values ($1)", [owner]);
    await db.query("insert into deals(id, owner, name) values ($1, $2, 'Expired')", [deal, owner]);
    await db.query(
      `insert into proposal_option_reviews
         (id, owner_id, opportunity_id, client_digest, consent_digest, sealed, created_at, expires_at)
       values ($1, $2, $3, repeat('a', 64), repeat('b', 64), 'sealed',
               clock_timestamp() - interval '1 hour', clock_timestamp() - interval '1 second')`,
      [review, owner, deal],
    );
    const close = "update proposal_option_reviews set state=$2, sealed=null where id=$1";
    await db.query("savepoint expired_save");
    await expect(db.query(close, [review, "saved"])).rejects.toMatchObject({ code: "23514" });
    await db.query("rollback to expired_save");
    expect((await db.query(close, [review, "superseded"])).rowCount).toBe(1);
    await rejected(close, [review, "cancelled"]);
  });

  it("proposal alternatives schema preserves the existing renewal draft table and rows", async () => {
    const owner = `renewal-${randomUUID()}`;
    await db.query("insert into profiles(id) values ($1)", [owner]);
    const review = randomUUID();
    const renewalReceipt = await receipt(owner, "sales.renewal.draft", review);
    await db.query(
      `with account as (insert into accounts(name) values ('Renewal') returning id),
       client as (insert into clients(company_name, account_id) select 'Renewal', id from account returning id),
       product as (insert into products(name, billing_type) values ('Renewal', 'retainer') returning id),
       engagement as (
         insert into engagements(client_id, product_id, billing_period)
         select client.id, product.id, 'annual' from client, product returning id
       ), deal as (
         insert into deals(name, owner, renewal_engagement_id)
         select 'Renewal', $1, id from engagement returning id
       ), brief as (
         insert into sales_briefs(client_id, created_by) select id, $1 from client returning id
       ), quote as (
         insert into quotes(client_id, created_by) select id, $1 from client returning id
       ), review as (
         insert into sales_renewal_reviews
           (id, owner_id, engagement_id, client_digest, consent_digest, state, expires_at)
         select $2, $1, id, repeat('a', 64), repeat('b', 64), 'saved', now() + interval '1 hour'
         from engagement returning id
       )
       insert into sales_renewal_drafts
         (owner_id, engagement_id, client_id, account_id, review_id, receipt_id, deal_id, brief_id,
          quote_id, proposal)
       select $1, engagement.id, client.id, account.id, review.id, $3, deal.id, brief.id, quote.id,
              jsonb_build_object('company', 'Test', 'goal', 'Renew', 'title', 'Existing', 'currency',
                                 'HKD', 'lines', '[]'::jsonb, 'total', 10, 'source_hash', repeat('c', 64))
       from engagement, client, account, review, deal, brief, quote`,
      [owner, review, renewalReceipt],
    );
    const renewalState = async () =>
      (
        await db.query(`
          select 'sales_renewal_drafts'::regclass::oid as relation,
            (select jsonb_agg(to_jsonb(col) order by ordinal_position) from information_schema.columns col
             where table_schema='public' and table_name='sales_renewal_drafts') as columns,
            count(*) as row_count, md5(jsonb_agg(draft order by id)::text) as content
          from sales_renewal_drafts draft`)
      ).rows[0];
    const before = await renewalState();
    expect(Number(before.row_count)).toBeGreaterThan(0);
    const schema = `proposal_${randomUUID().replaceAll("-", "")}`;
    await db.query(`create schema ${schema}`);
    await db.query(`set local search_path to ${schema}, public`);
    await db.query(await readFile("neon/migrations/061_proposal_alternatives.sql", "utf8"));
    expect(await renewalState()).toEqual(before);
  });
});
