import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { runClientOpsMigrations } from "../clientops-migrations";
import { verifyClientOpsDatabase } from "../clientops-schema-contract";

describe("ClientOps PostgreSQL contract", () => {
  it.runIf(Boolean(process.env.DATABASE_TEST_URL))(
    "migrates an empty PostgreSQL database to a ready contract",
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
              {
                category: "unknown_migration",
                object: "public.clientops_schema_migrations",
                actual: "1",
              },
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
