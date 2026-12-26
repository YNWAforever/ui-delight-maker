import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-migrations";
import { runClientOpsMigrations } from "../clientops-migrations";
import { verifyClientOpsDatabase } from "../clientops-schema-contract";

const reviewed = "neon/migrations/062_sales_call_reviews.sql";
const alternate = "neon/migrations/062_sales_call_logs.sql";

describe.runIf(Boolean(process.env.DATABASE_TEST_URL))(
  "Sales call migration reconciliation",
  () => {
    it.each([reviewed, alternate])(
      "preserves reviews and the original ledger entry when upgrading %s",
      async (candidate) => {
        const url = new URL(process.env.DATABASE_TEST_URL!);
        if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.search) {
          throw new Error("Expected disposable local PostgreSQL");
        }
        const admin = new Pool({ connectionString: url.href });
        const name = `clientops_sales_reconcile_${randomUUID().replaceAll("-", "")}`;
        url.pathname = `/${name}`;
        const pool = new Pool({ connectionString: url.href });
        try {
          await admin.query(`create database "${name}"`);
          const migrations = await Promise.all(
            CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
              path,
              sql: await readFile(path, "utf8"),
            })),
          );
          const reviewedIndex = CLIENTOPS_MIGRATION_PATHS.indexOf(reviewed);
          const legacy = candidate === alternate;
          const originalSql = legacy
            ? await readFile(new URL("./fixtures/062_sales_call_logs.sql", import.meta.url), "utf8")
            : migrations[reviewedIndex].sql;
          await runClientOpsMigrations(pool, [
            ...migrations.slice(0, reviewedIndex),
            { path: candidate, sql: originalSql },
          ]);

          const owner = randomUUID();
          const pending = randomUUID();
          const saved = randomUUID();
          const receipt = randomUUID();
          await pool.query(
            "insert into profiles(id,email,name,role,status) values($1,$2,'Disposable Sales','sales','active')",
            [owner, `${owner}@migration.invalid`],
          );
          await pool.query(
            "insert into command_receipts(id,scope,actor_id,idempotency_key,request_hash,result) values($1,$2,$3,$4,'fixture','{\"saved\":true}')",
            [receipt, legacy ? "sales.call_log" : "sales.call", owner, saved],
          );
          if (legacy) {
            await pool.query(
              `insert into sales_call_reviews(id,owner_id,target_key,consent_digest,sealed,state,expires_at,receipt_id)
             values($1,$3,'lead:fixture',repeat('a',64),'opaque parallel preview','pending',clock_timestamp()+interval '1 hour',null),
                   ($2,$3,'general:',repeat('a',64),null,'saved',clock_timestamp()+interval '1 hour',$4)`,
              [pending, saved, owner, receipt],
            );
          } else {
            await pool.query(
              `insert into sales_call_reviews(id,owner_id,client_digest,consent_digest,subject_digest,sealed,state,expires_at,receipt_id)
             values($1,$3,repeat('b',64),repeat('a',64),repeat('c',64),'opaque reviewed preview','pending',clock_timestamp()+interval '1 hour',null),
                   ($2,$3,repeat('b',64),repeat('a',64),repeat('d',64),null,'saved',clock_timestamp()+interval '1 hour',$4)`,
              [pending, saved, owner, receipt],
            );
          }
          const task = randomUUID();
          const campaign = randomUUID();
          const member = randomUUID();
          if (legacy) {
            await pool.query(
              "insert into tasks(id,title,assigned_to,due_date) values($1,'Existing follow-up',$2,current_date+1)",
              [task, owner],
            );
            await pool.query(
              `insert into sales_call_logs(review_id,actor_id,target_kind,outcome,summary,occurred_at,
             next_task_title,task_id,task_due_date,receipt_id)
             values($1,$2,'general','connected','Existing immutable call',clock_timestamp()-interval '1 day',
             'Existing follow-up',$3,current_date+1,$4)`,
              [saved, owner, task, receipt],
            );
            await pool.query(
              "insert into campaigns(id,name,owner,type,status) values($1,'Disposable event',$2,'webinar','active')",
              [campaign, owner],
            );
            await pool.query("insert into campaign_members(id,campaign_id) values($1,$2)", [
              member,
              campaign,
            ]);
            await pool.query(
              "insert into campaign_sales_task_links(member_id,task_id) values($1,$2)",
              [member, task],
            );
          }
          const readReviews = async () =>
            (
              await pool.query(
                `select id,owner_id,consent_digest,sealed,state,expires_at,receipt_id from sales_call_reviews
             where id=any($1::uuid[]) order by id`,
                [[saved, pending]],
              )
            ).rows;
          const previousReviews = await readReviews();
          const previousReceipts = (
            await pool.query("select * from command_receipts where id=$1", [receipt])
          ).rows;
          const originalLedger = (
            await pool.query(
              "select path,applied_at from clientops_schema_migrations where path=$1",
              [candidate],
            )
          ).rows;

          expect((await runClientOpsMigrations(pool, migrations)).applied).toEqual(
            migrations.slice(reviewedIndex + 1).map((migration) => migration.path),
          );
          expect(await readReviews()).toEqual(previousReviews);
          expect(
            (await pool.query("select * from command_receipts where id=$1", [receipt])).rows,
          ).toEqual(previousReceipts);
          const history = await pool.query(
            "select summary,task_id from sales_call_logs where receipt_id=$1",
            [receipt],
          );
          expect(history.rows).toEqual(
            legacy ? [{ summary: "Existing immutable call", task_id: task }] : [],
          );
          if (legacy) {
            expect(
              (
                await pool.query(
                  "select task_id from campaign_sales_task_links where member_id=$1",
                  [member],
                )
              ).rows,
            ).toEqual([{ task_id: task }]);
            await expect(
              pool.query("update sales_call_logs set summary='unexpected' where receipt_id=$1", [
                receipt,
              ]),
            ).rejects.toMatchObject({ code: "23514" });
          }
          const ledger = await pool.query(
            "select path,applied_at from clientops_schema_migrations where path like '%/062_%'",
          );
          expect(ledger.rows).toEqual(originalLedger);
          expect(await verifyClientOpsDatabase(pool)).toMatchObject({ ready: true });
          expect((await runClientOpsMigrations(pool, migrations)).applied).toEqual([]);
          await pool.query("insert into clientops_schema_migrations(path) values($1)", [
            legacy ? reviewed : alternate,
          ]);
          expect(await verifyClientOpsDatabase(pool)).toMatchObject({
            ready: false,
            mismatches: expect.arrayContaining([
              expect.objectContaining({ category: "migration_order_error" }),
            ]),
          });
          await expect(runClientOpsMigrations(pool, migrations)).rejects.toThrow(
            /both .*062 candidates/,
          );
        } finally {
          await pool.end();
          await admin.query(`drop database if exists "${name}"`);
          await admin.end();
        }
      },
      60_000,
    );
  },
);
