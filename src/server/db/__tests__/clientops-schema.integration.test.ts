import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { runClientOpsMigrations } from "../clientops-migrations";
import { verifyClientOpsDatabase } from "../clientops-schema-contract";

describe("ClientOps PostgreSQL contract", () => {
  it("registers every checked-in migration once, in disk order", async () => {
    const paths = (await readdir("neon/migrations"))
      .filter((file) => file.endsWith(".sql"))
      .sort()
      .map((file) => `neon/migrations/${file}`);
    expect(CLIENTOPS_MIGRATION_PATHS).toEqual(paths);
  });

  it.runIf(Boolean(process.env.DATABASE_TEST_URL))(
    "distinguishes a 028 upgrade, ledger gaps, missing pilot objects and a clean replay",
    async () => {
      const url = new URL(process.env.DATABASE_TEST_URL!);
      if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.search) {
        throw new Error("Expected disposable local PostgreSQL");
      }
      const admin = new Pool({ connectionString: url.href });
      const database = `clientops_upgrade_${randomUUID().replaceAll("-", "")}`;
      url.pathname = `/${database}`;
      const pool = new Pool({ connectionString: url.href });
      try {
        await admin.query(`create database "${database}"`);
        const migrations = await Promise.all(
          CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
            path,
            sql: await readFile(path, "utf8"),
          })),
        );
        await runClientOpsMigrations(pool, migrations.slice(0, 28));
        expect(await verifyClientOpsDatabase(pool)).toMatchObject({
          ready: false,
          mismatches: expect.arrayContaining([
            { category: "missing_migration", object: CLIENTOPS_MIGRATION_PATHS[28] },
            { category: "missing_relation", object: "public.proposal_option_sets" },
          ]),
        });
        const upgraded = await runClientOpsMigrations(pool, migrations);
        expect(upgraded.applied).toEqual(CLIENTOPS_MIGRATION_PATHS.slice(28));
        expect(await verifyClientOpsDatabase(pool)).toMatchObject({ ready: true });
        expect(await runClientOpsMigrations(pool, migrations)).toEqual({
          applied: [],
          skipped: CLIENTOPS_MIGRATION_PATHS,
        });
        const client = await pool.connect();
        try {
          await client.query("begin");
          await client.query("delete from clientops_schema_migrations where path=$1", [
            CLIENTOPS_MIGRATION_PATHS[35],
          ]);
          await client.query(
            "update clientops_schema_migrations set applied_at='infinity' where path=$1",
            [CLIENTOPS_MIGRATION_PATHS[44]],
          );
          await client.query(
            "insert into clientops_schema_migrations(path) values ('neon/migrations/999_unknown.sql')",
          );
          await client.query("alter table proposal_option_sets rename to unavailable_sets");
          await client.query(
            "alter table sales_quotation_drafts drop constraint sales_quotation_drafts_receipt_id_fkey",
          );
          await client.query(
            "alter table guided_quotation_acceptances disable trigger guided_quotation_acceptance_immutable",
          );
          await client.query("set transaction read only");
          const missing = await verifyClientOpsDatabase(client);
          expect(missing).toMatchObject({
            ready: false,
            mismatches: expect.arrayContaining([
              { category: "missing_migration", object: CLIENTOPS_MIGRATION_PATHS[35] },
              { category: "migration_order_error", object: CLIENTOPS_MIGRATION_PATHS[44] },
              { category: "unknown_migration", object: "neon/migrations/999_unknown.sql" },
              { category: "missing_relation", object: "public.proposal_option_sets" },
              { category: "missing_constraint", object: "sales_quotation_drafts_receipt_id_fkey" },
              expect.objectContaining({
                category: "missing_trigger",
                object: "guided_quotation_acceptance_immutable",
              }),
            ]),
          });
        } finally {
          await client.query("rollback");
          client.release();
        }
        expect(await verifyClientOpsDatabase(pool)).toMatchObject({ ready: true });
      } finally {
        await pool.end();
        await admin.query(`drop database if exists "${database}"`);
        await admin.end();
      }
    },
    60_000,
  );

  it.runIf(Boolean(process.env.DATABASE_TEST_URL))(
    "verifies the installed contract and reports drift in its current database",
    async () => {
      const pool = new Pool({ connectionString: process.env.DATABASE_TEST_URL });
      try {
        const migrations = await Promise.all(
          CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
            path,
            sql: await readFile(path, "utf8"),
          })),
        );
        await runClientOpsMigrations(pool, migrations.slice(0, 28));
        await runClientOpsMigrations(pool, migrations);
        expect(await runClientOpsMigrations(pool, migrations)).toEqual({
          applied: [],
          skipped: CLIENTOPS_MIGRATION_PATHS,
        });
        const readiness = await verifyClientOpsDatabase(pool);
        expect(readiness.ready, JSON.stringify(readiness, null, 2)).toBe(true);
        const client = await pool.connect();
        try {
          await client.query("begin");
          await client.query("delete from clientops_schema_migrations where path=$1", [
            CLIENTOPS_MIGRATION_PATHS[28],
          ]);
          await client.query("insert into clientops_schema_migrations(path) values('unknown.sql')");
          await client.query("alter table proposal_option_sets rename to missing_sets_fixture");
          const drift = await verifyClientOpsDatabase(client);
          expect(drift).toMatchObject({
            ready: false,
            mismatches: expect.arrayContaining([
              { category: "missing_relation", object: "public.proposal_option_sets" },
              { category: "missing_migration", object: CLIENTOPS_MIGRATION_PATHS[28] },
              { category: "unknown_migration", object: "unknown.sql" },
            ]),
          });
        } finally {
          await client.query("rollback");
          client.release();
        }
      } finally {
        await pool.end();
      }
    },
  );
});
