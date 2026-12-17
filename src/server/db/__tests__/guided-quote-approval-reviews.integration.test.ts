import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { runClientOpsMigrations } from "../clientops-migrations";

const hasDatabase = Boolean(process.env.DATABASE_TEST_URL);
const digestA = "a".repeat(64);
const digestB = "b".repeat(64);
const createdAt = "2026-12-17T00:00:00.000Z";
const expiresAt = "2026-12-17T00:30:00.000Z";

type Fixture = {
  ownerId: string;
  reviewerId: string;
  quoteId: string;
};

type ReviewOverrides = {
  briefVersion: number;
  snapshotDigest: string;
  createdAt: string;
  expiresAt: string;
};

type DatabaseFailureExpectation = {
  code: string;
  constraint?: string;
  message?: RegExp;
};

let pool: Pool | null = null;

async function withRollback<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool!.connect();
  await client.query("begin");
  try {
    return await work(client);
  } finally {
    await client.query("rollback");
    client.release();
  }
}

async function seedFixture(client: PoolClient): Promise<Fixture> {
  const suffix = randomUUID();
  const ownerId = `review-owner-${suffix}`;
  const reviewerId = `review-reviewer-${suffix}`;
  const leadId = randomUUID();
  const quoteId = randomUUID();

  await client.query(
    `insert into profiles (id,email,name,role,status)
     values ($1,$3,'Review Owner','sales','active'),($2,$4,'Review Reviewer','manager','active')`,
    [ownerId, reviewerId, `${ownerId}@review.invalid`, `${reviewerId}@review.invalid`],
  );
  await client.query(
    "insert into leads (id,company_name,status,source) values ($1,'Review Fixture','new','manual')",
    [leadId],
  );
  await client.query(
    `insert into quotes (id,lead_id,status,line_items,created_by)
     values ($1,$2,'draft','[]'::jsonb,$3)`,
    [quoteId, leadId, ownerId],
  );

  return { ownerId, reviewerId, quoteId };
}

async function seedApproval(client: PoolClient, fixture: Fixture): Promise<string> {
  const approvalId = randomUUID();
  await client.query(
    `insert into human_approvals
       (id,approval_type,status,requested_by,assigned_to,context_data,row_version)
     values ($1,'quote_send','pending',$2,$3,$4::jsonb,0)`,
    [
      approvalId,
      fixture.ownerId,
      fixture.reviewerId,
      JSON.stringify({ quote_id: fixture.quoteId }),
    ],
  );
  return approvalId;
}

async function seedReceipt(client: PoolClient, fixture: Fixture): Promise<string> {
  const receiptId = randomUUID();
  await client.query(
    `insert into command_receipts
       (id,scope,actor_id,idempotency_key,request_hash,result)
     values ($1,'guided_quote_approval',$2,$3,$4,'{}'::jsonb)`,
    [receiptId, fixture.ownerId, `guided-review-${randomUUID()}`, digestA],
  );
  return receiptId;
}

async function insertPendingReview(
  client: PoolClient,
  fixture: Fixture,
  overrides: Partial<ReviewOverrides> = {},
): Promise<string> {
  const reviewId = randomUUID();
  await client.query(
    `insert into guided_quote_approval_reviews
       (id,owner_id,quote_id,reviewer_id,brief_version,snapshot_digest,created_at,expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      reviewId,
      fixture.ownerId,
      fixture.quoteId,
      fixture.reviewerId,
      overrides.briefVersion ?? 1,
      overrides.snapshotDigest ?? digestA,
      overrides.createdAt ?? createdAt,
      overrides.expiresAt ?? expiresAt,
    ],
  );
  return reviewId;
}

async function confirmReview(
  client: PoolClient,
  reviewId: string,
  approvalId: string,
  receiptId: string,
) {
  const result = await client.query(
    `update guided_quote_approval_reviews
     set state='confirmed',confirmed_at=clock_timestamp(),approval_id=$2,receipt_id=$3
     where id=$1 and state='pending'`,
    [reviewId, approvalId, receiptId],
  );
  expect(result.rowCount).toBe(1);
}

async function expectDatabaseFailure(
  client: PoolClient,
  expectation: DatabaseFailureExpectation,
  work: () => Promise<unknown>,
) {
  await client.query("savepoint expected_database_failure");
  let caught: unknown;
  try {
    await work();
  } catch (error) {
    caught = error;
  } finally {
    await client.query("rollback to savepoint expected_database_failure");
    await client.query("release savepoint expected_database_failure");
  }

  if (!(caught instanceof Error)) {
    throw new Error("Expected the SQL statement to fail");
  }
  const error = caught as Error & { code?: string; constraint?: string };
  expect(error.code).toBe(expectation.code);
  if (expectation.constraint) expect(error.constraint).toBe(expectation.constraint);
  if (expectation.message) expect(error.message).toMatch(expectation.message);
}

describe("guided quote approval reviews on isolated PostgreSQL", () => {
  beforeAll(async () => {
    if (!hasDatabase) return;
    pool = new Pool({ connectionString: process.env.DATABASE_TEST_URL });
    const migrations = await Promise.all(
      CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
        path,
        sql: await readFile(path, "utf8"),
      })),
    );
    await runClientOpsMigrations(pool, migrations);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    pool = null;
  });

  it.runIf(hasDatabase)(
    "rejects a second pending review for the same owner and quote",
    async () => {
      await withRollback(async (client) => {
        const fixture = await seedFixture(client);
        const firstReviewId = await insertPendingReview(client, fixture);

        await expectDatabaseFailure(
          client,
          { code: "23505", constraint: "guided_quote_approval_reviews_pending_uidx" },
          () =>
            insertPendingReview(client, fixture, {
              briefVersion: 2,
              snapshotDigest: digestB,
            }),
        );

        const pending = await client.query<{ id: string }>(
          `select id from guided_quote_approval_reviews
           where owner_id=$1 and quote_id=$2 and state='pending'`,
          [fixture.ownerId, fixture.quoteId],
        );
        expect(pending.rows).toEqual([{ id: firstReviewId }]);
      });
    },
  );

  it.runIf(hasDatabase)(
    "requires confirmation timestamp, approval and receipt for confirmed state",
    async () => {
      await withRollback(async (client) => {
        const fixture = await seedFixture(client);
        const reviewId = await insertPendingReview(client, fixture);
        const approvalId = await seedApproval(client, fixture);
        const receiptId = await seedReceipt(client, fixture);

        await expectDatabaseFailure(client, { code: "23514" }, () =>
          client.query(
            `update guided_quote_approval_reviews
             set state='confirmed',approval_id=$2,receipt_id=$3
             where id=$1`,
            [reviewId, approvalId, receiptId],
          ),
        );
        await expectDatabaseFailure(client, { code: "23514" }, () =>
          client.query(
            `update guided_quote_approval_reviews
             set state='confirmed',confirmed_at=clock_timestamp(),receipt_id=$2
             where id=$1`,
            [reviewId, receiptId],
          ),
        );
        await expectDatabaseFailure(client, { code: "23514" }, () =>
          client.query(
            `update guided_quote_approval_reviews
             set state='confirmed',confirmed_at=clock_timestamp(),approval_id=$2
             where id=$1`,
            [reviewId, approvalId],
          ),
        );
        await expectDatabaseFailure(client, { code: "23514" }, () =>
          client.query("update guided_quote_approval_reviews set approval_id=$2 where id=$1", [
            reviewId,
            approvalId,
          ]),
        );

        await confirmReview(client, reviewId, approvalId, receiptId);
        const confirmed = await client.query<{
          state: string;
          confirmed_at: Date | null;
          approval_id: string | null;
          receipt_id: string | null;
        }>(
          `select state,confirmed_at,approval_id,receipt_id
           from guided_quote_approval_reviews where id=$1`,
          [reviewId],
        );
        expect(confirmed.rows[0]).toMatchObject({
          state: "confirmed",
          approval_id: approvalId,
          receipt_id: receiptId,
        });
        expect(confirmed.rows[0]?.confirmed_at).toBeInstanceOf(Date);
      });
    },
  );

  it.runIf(hasDatabase)("enforces unique confirmed approval and receipt links", async () => {
    await withRollback(async (client) => {
      const firstFixture = await seedFixture(client);
      const secondFixture = await seedFixture(client);
      const firstReviewId = await insertPendingReview(client, firstFixture);
      const secondReviewId = await insertPendingReview(client, secondFixture);
      const firstApprovalId = await seedApproval(client, firstFixture);
      const secondApprovalId = await seedApproval(client, secondFixture);
      const firstReceiptId = await seedReceipt(client, firstFixture);
      const secondReceiptId = await seedReceipt(client, secondFixture);

      await confirmReview(client, firstReviewId, firstApprovalId, firstReceiptId);

      await expectDatabaseFailure(
        client,
        { code: "23505", constraint: "guided_quote_approval_reviews_approval_id_key" },
        () => confirmReview(client, secondReviewId, firstApprovalId, secondReceiptId),
      );
      await expectDatabaseFailure(
        client,
        { code: "23505", constraint: "guided_quote_approval_reviews_receipt_id_key" },
        () => confirmReview(client, secondReviewId, secondApprovalId, firstReceiptId),
      );

      await confirmReview(client, secondReviewId, secondApprovalId, secondReceiptId);
      const confirmed = await client.query<{
        owner_id: string;
        approval_id: string;
        receipt_id: string;
      }>(
        `select owner_id,approval_id,receipt_id
         from guided_quote_approval_reviews
         where state='confirmed' and id = any($1::uuid[])`,
        [[firstReviewId, secondReviewId]],
      );
      expect(confirmed.rows).toHaveLength(2);
      expect(new Set(confirmed.rows.map((row) => row.approval_id)).size).toBe(2);
      expect(new Set(confirmed.rows.map((row) => row.receipt_id)).size).toBe(2);
    });
  });

  it.runIf(hasDatabase)("rejects updates and deletes for a confirmed review", async () => {
    await withRollback(async (client) => {
      const fixture = await seedFixture(client);
      const reviewId = await insertPendingReview(client, fixture);
      const approvalId = await seedApproval(client, fixture);
      const receiptId = await seedReceipt(client, fixture);
      await confirmReview(client, reviewId, approvalId, receiptId);

      await expectDatabaseFailure(client, { code: "23514", message: /confirmed.*immutable/i }, () =>
        client.query("update guided_quote_approval_reviews set state=state where id=$1", [
          reviewId,
        ]),
      );
      await expectDatabaseFailure(client, { code: "23514", message: /confirmed.*immutable/i }, () =>
        client.query("update guided_quote_approval_reviews set snapshot_digest=$2 where id=$1", [
          reviewId,
          digestB,
        ]),
      );
      await expectDatabaseFailure(client, { code: "23514", message: /cannot be deleted/i }, () =>
        client.query("delete from guided_quote_approval_reviews where id=$1", [reviewId]),
      );

      const stored = await client.query<{
        id: string;
        snapshot_digest: string;
        state: string;
        approval_id: string | null;
        receipt_id: string | null;
      }>(
        `select id,snapshot_digest,state,approval_id,receipt_id
         from guided_quote_approval_reviews where id=$1`,
        [reviewId],
      );
      expect(stored.rows).toEqual([
        {
          id: reviewId,
          snapshot_digest: digestA,
          state: "confirmed",
          approval_id: approvalId,
          receipt_id: receiptId,
        },
      ]);
    });
  });

  it.runIf(hasDatabase)(
    "keeps pending binding stable and allows replacement after cancellation or supersession",
    async () => {
      await withRollback(async (client) => {
        const fixture = await seedFixture(client);
        const firstReviewId = await insertPendingReview(client, fixture, {
          briefVersion: 1,
          snapshotDigest: digestA,
        });

        await expectDatabaseFailure(client, { code: "23514", message: /binding.*immutable/i }, () =>
          client.query("update guided_quote_approval_reviews set brief_version=2 where id=$1", [
            firstReviewId,
          ]),
        );

        const cancelled = await client.query(
          `update guided_quote_approval_reviews set state='cancelled'
           where id=$1 and state='pending'`,
          [firstReviewId],
        );
        expect(cancelled.rowCount).toBe(1);

        const secondReviewId = await insertPendingReview(client, fixture, {
          briefVersion: 2,
          snapshotDigest: digestB,
        });
        const superseded = await client.query(
          `update guided_quote_approval_reviews set state='superseded'
           where id=$1 and state='pending'`,
          [secondReviewId],
        );
        expect(superseded.rowCount).toBe(1);

        const thirdReviewId = await insertPendingReview(client, fixture, {
          briefVersion: 3,
          snapshotDigest: digestA,
        });
        await expectDatabaseFailure(client, { code: "23514", message: /cannot be deleted/i }, () =>
          client.query("delete from guided_quote_approval_reviews where id=$1", [thirdReviewId]),
        );

        const reviews = await client.query<{ id: string; state: string }>(
          `select id,state from guided_quote_approval_reviews
           where owner_id=$1 and quote_id=$2
           order by brief_version`,
          [fixture.ownerId, fixture.quoteId],
        );
        expect(reviews.rows).toEqual([
          { id: firstReviewId, state: "cancelled" },
          { id: secondReviewId, state: "superseded" },
          { id: thirdReviewId, state: "pending" },
        ]);
      });
    },
  );

  it.runIf(hasDatabase)("enforces digest, expiry and state constraints", async () => {
    await withRollback(async (client) => {
      const fixture = await seedFixture(client);
      await expectDatabaseFailure(client, { code: "23514" }, () =>
        insertPendingReview(client, fixture, { expiresAt: createdAt }),
      );
      await expectDatabaseFailure(client, { code: "23514" }, () =>
        insertPendingReview(client, fixture, { snapshotDigest: "A".repeat(64) }),
      );

      const reviewId = await insertPendingReview(client, fixture);
      await expectDatabaseFailure(client, { code: "23514" }, () =>
        client.query("update guided_quote_approval_reviews set state='unknown' where id=$1", [
          reviewId,
        ]),
      );
    });
  });

  it.runIf(hasDatabase)(
    "protects completed guided approval receipts while allowing first completion and unrelated receipts",
    async () => {
      await withRollback(async (client) => {
        const fixture = await seedFixture(client);
        const receiptId = randomUUID(),
          unrelatedId = randomUUID();
        await client.query(
          `insert into command_receipts(id,scope,actor_id,idempotency_key,request_hash)
           values($1,'quote.guided_approval_request',$2,$3,$4)`,
          [receiptId, fixture.ownerId, "guided-approval-receipt-test", digestA],
        );
        await client.query(
          "update command_receipts set result='{\"ok\":true}'::jsonb where id=$1",
          [receiptId],
        );
        await expectDatabaseFailure(
          client,
          { code: "23514", message: /completed guided approval receipt is immutable/i },
          () =>
            client.query(
              "update command_receipts set result='{\"changed\":true}'::jsonb where id=$1",
              [receiptId],
            ),
        );
        await expectDatabaseFailure(
          client,
          { code: "23514", message: /completed guided approval receipt is immutable/i },
          () => client.query("delete from command_receipts where id=$1", [receiptId]),
        );

        await client.query(
          `insert into command_receipts(id,scope,actor_id,idempotency_key,request_hash,result)
           values($1,'other.receipt.scope',$2,$3,$4,'{"ok":true}'::jsonb)`,
          [unrelatedId, fixture.ownerId, "unrelated-receipt-test", digestB],
        );
        await client.query(
          "update command_receipts set result='{\"changed\":true}'::jsonb where id=$1",
          [unrelatedId],
        );
        await client.query("delete from command_receipts where id=$1", [unrelatedId]);
      });
    },
  );
});
