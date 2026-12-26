import { createClientOpsScriptPool } from "../../src/lib/clientops-script-pool";
import { CLIENTOPS_MIGRATION_PATHS } from "../../src/lib/clientops-migrations";
import type { Queryable } from "../../src/server/db/neon.server";
import {
  CLIENTOPS_SCHEMA_CONTRACT,
  verifyClientOpsDatabase,
} from "../../src/server/db/clientops-schema-contract";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL is required for schema verification");
}

const pool = await createClientOpsScriptPool(databaseUrl);
try {
  const client: Queryable & { release(): void } = await pool.connect();
  try {
    await client.query("begin isolation level repeatable read read only");
    const result = await verifyClientOpsDatabase(client);
    console.log(
      JSON.stringify(
        {
          ...result,
          expectedMigrations: CLIENTOPS_MIGRATION_PATHS.length,
          expectedTables: CLIENTOPS_SCHEMA_CONTRACT.relations.length,
        },
        null,
        2,
      ),
    );
    if (!result.ready) process.exitCode = 1;
  } finally {
    try {
      await client.query("rollback");
    } finally {
      client.release();
    }
  }
} finally {
  await pool.end();
}
