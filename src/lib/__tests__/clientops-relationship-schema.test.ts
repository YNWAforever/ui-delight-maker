import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
import {
  bootstrapSuperAdmin,
  createBootstrapDatabase,
  type BootstrapDatabase,
} from "../../../scripts/clientops/bootstrap-super-admin";
import {
  CLIENTOPS_SCHEMA_CONTRACT,
  CLIENTOPS_MIGRATION_PATHS,
  CLIENTOPS_REQUIRED_COLUMNS,
  CLIENTOPS_REQUIRED_TABLES,
  applyClientOpsSchemaMigrations,
  getClientOpsSchemaMigrationDecision,
  verifyClientOpsDatabase,
} from "../clientops-relationship-schema";

describe("getClientOpsSchemaMigrationDecision", () => {
  it("re-exports the database readiness contract", async () => {
    expect(CLIENTOPS_SCHEMA_CONTRACT.relations).toContain("accounts");

    await expect(
      verifyClientOpsDatabase({ query: vi.fn().mockResolvedValue({ rows: [] }) }),
    ).resolves.toMatchObject({
      ready: false,
      mismatches: expect.arrayContaining([
        { category: "missing_relation", object: "public.accounts" },
      ]),
    });
  });

  it("runs the full ordered ClientOps migration set", () => {
    expect(CLIENTOPS_MIGRATION_PATHS).toEqual([
      "neon/migrations/001_clientops_runtime.sql",
      "neon/migrations/002_retention_client_360.sql",
      "neon/migrations/003_client_relationship_360.sql",
      "neon/migrations/004_clientops_schema_hardening.sql",
      "neon/migrations/005_quote_to_cash_accounting_handoff.sql",
      "neon/migrations/006_unified_crm_workspace_foundation.sql",
      "neon/migrations/007_admin_team_user_management.sql",
      "neon/migrations/008_read_path_indexes.sql",
      "neon/migrations/009_agent_policy_versions.sql",
      "neon/migrations/010_command_versions_and_receipts.sql",
      "neon/migrations/011_quote_version_integrity.sql",
      "neon/migrations/012_quote_open_approval_constraint.sql",
      "neon/migrations/013_xero_entry_transitions.sql",
      "neon/migrations/014_locked_job_sheet_portions.sql",
      "neon/migrations/015_agent_recovery_metadata.sql",
      "neon/migrations/016_work_queue_pagination_indexes.sql",
      "neon/migrations/017_bulk_operations.sql",
      "neon/migrations/018_bulk_row_versions.sql",
      "neon/migrations/019_import_sessions_and_identity_keys.sql",
      "neon/migrations/020_job_sheet_handoff_fields.sql",
      "neon/migrations/021_ai_invocation_telemetry.sql",
      "neon/migrations/022_neon_domain_storage.sql",
      "neon/migrations/023_ai_execution_provenance.sql",
      "neon/migrations/024_ai_invalid_output.sql",
      "neon/migrations/025_retention_sweep_checkpoints.sql",
      "neon/migrations/026_ai_unknown_model.sql",
      "neon/migrations/027_wfm_history_scaffold.sql",
      "neon/migrations/028_wfm_shared_contact_links.sql",
      "neon/migrations/029_mcp_access_tokens.sql",
      "neon/migrations/030_governed_agent_actions.sql",
      "neon/migrations/031_agent_tool_call_trace.sql",
      "neon/migrations/032_approval_sla_escalation.sql",
      "neon/migrations/033_commercial_document_fields.sql",
      "neon/migrations/034_mcp_credential_attribution.sql",
      "neon/migrations/035_governed_reply_dispatch.sql",
      "neon/migrations/036_campaign_sessions.sql",
      "neon/migrations/037_campaign_outreach.sql",
      "neon/migrations/038_campaign_evidence.sql",
      "neon/migrations/039_sales_briefs.sql",
      "neon/migrations/040_sales_quote_review.sql",
      "neon/migrations/041_native_ai_ops.sql",
      "neon/migrations/042_callback_reviews.sql",
      "neon/migrations/043_sales_lead_drafts.sql",
      "neon/migrations/044_sales_campaign_briefs.sql",
      "neon/migrations/045_private_quotation_drafts.sql",
      "neon/migrations/046_official_quotation_conversions.sql",
      "neon/migrations/047_campaign_message_reviews.sql",
      "neon/migrations/048_callback_outcomes.sql",
      "neon/migrations/049_consultation_conversion_reviews.sql",
      "neon/migrations/050_consultation_scope_reviews.sql",
      "neon/migrations/051_consultation_quote_reviews.sql",
      "neon/migrations/052_quotation_reviewer_pilot.sql",
      "neon/migrations/053_guided_quotation_pdfs.sql",
      "neon/migrations/054_guided_quotation_issuance.sql",
      "neon/migrations/055_guided_quotation_followthrough.sql",
      "neon/migrations/056_renewal_drafts.sql",
      "neon/migrations/057_renewal_guided_quotations.sql",
      "neon/migrations/058_renewal_acceptances.sql",
      "neon/migrations/059_guided_quote_approval_reviews.sql",
      "neon/migrations/060_historical_callback_links.sql",
      "neon/migrations/061_proposal_alternatives.sql",
      "neon/migrations/062_sales_call_logs.sql",
    ]);
  });

  it("keeps every migration in ascending numeric order", () => {
    // This is the property the list has to hold as it grows — a later migration may only add
    // to what an earlier one created. Asserting the order rather than re-listing the files
    // means adding a migration does not need this test edited to keep passing.
    const numbers = CLIENTOPS_MIGRATION_PATHS.map((path) => {
      const match = /migrations\/(\d+)_/.exec(path);
      expect(match, `${path} is not numbered`).not.toBeNull();
      return Number(match![1]);
    });

    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it("requires the sales call review and immutable call log tables", () => {
    expect(CLIENTOPS_REQUIRED_TABLES).toEqual(
      expect.arrayContaining([
        "sales_call_reviews",
        "sales_call_logs",
        "campaign_sales_task_links",
      ]),
    );
  });

  it("requires proposal reviews and their saved results", () => {
    expect(CLIENTOPS_REQUIRED_TABLES).toEqual(
      expect.arrayContaining([
        "proposal_option_reviews",
        "proposal_option_sets",
        "proposal_option_promotion_reviews",
        "proposal_option_promotions",
      ]),
    );
  });

  it("verifies CRM link columns that older existing tables may miss", () => {
    expect(CLIENTOPS_REQUIRED_COLUMNS).toEqual(
      expect.arrayContaining([
        "leads.contact_id",
        "leads.account_id",
        "leads.source_campaign_id",
        "leads.campaign_member_id",
        "clients.account_id",
        "clients.primary_contact_id",
        "quotes.contact_id",
        "quotes.account_id",
        "quotes.deal_id",
        "tasks.contact_id",
        "tasks.account_id",
        "tasks.deal_id",
        "tasks.project_id",
        "engagements.lead_id",
        "engagements.quote_id",
        "touchpoints.contact_id",
      ]),
    );
  });

  it("verifies quote-to-cash handoff tables and columns", () => {
    expect(CLIENTOPS_REQUIRED_TABLES).toEqual(
      expect.arrayContaining([
        "quote_templates",
        "pdf_templates",
        "quote_line_items",
        "quote_versions",
        "job_sheets",
        "job_sheet_portions",
        "job_sheet_activity",
      ]),
    );

    expect(CLIENTOPS_REQUIRED_COLUMNS).toEqual(
      expect.arrayContaining([
        "quotes.quote_template_id",
        "quotes.accepted_version_id",
        "quotes.issued_version_id",
        "quotes.document_sections",
        "quotes.cover_text",
        "quotes.assumptions",
        "quotes.payment_terms",
        "quotes.accepted_at",
        "quotes.accepted_by",
        "quotes.parent_quote_id",
        "quotes.change_order_reason",
        "quote_line_items.quote_id",
        "quote_versions.quote_id",
        "job_sheets.quote_id",
        "job_sheets.accepted_quote_version_id",
        "job_sheet_portions.job_sheet_id",
        "job_sheet_activity.job_sheet_id",
      ]),
    );
  });

  it("verifies unified workspace preference tables", () => {
    expect(CLIENTOPS_REQUIRED_TABLES).toEqual(
      expect.arrayContaining(["workspace_views", "workspace_favorites"]),
    );
  });

  it("registers administration and organization schema objects", () => {
    expect(CLIENTOPS_REQUIRED_TABLES).toEqual(
      expect.arrayContaining([
        "departments",
        "teams",
        "team_memberships",
        "user_invitations",
        "permission_overrides",
        "access_requests",
        "work_delegations",
        "admin_audit_logs",
      ]),
    );

    expect(CLIENTOPS_REQUIRED_COLUMNS).toEqual(
      expect.arrayContaining([
        "profiles.status",
        "profiles.primary_department_id",
        "profiles.manager_profile_id",
        "profiles.session_invalid_before",
      ]),
    );
  });
  it("defines the registered administration schema in migration 007", () => {
    const migrationSql = readFileSync(
      new URL("../../../neon/migrations/007_admin_team_user_management.sql", import.meta.url),
      "utf8",
    );

    expect(migrationSql).toContain("update profiles set role = 'client_success' where role = 'cs'");
    expect(migrationSql).toContain("create table if not exists departments");
    expect(migrationSql).toContain("create table if not exists teams");
    expect(migrationSql).toContain("create table if not exists team_memberships");
    expect(migrationSql).toContain("create table if not exists user_invitations");
    expect(migrationSql).toContain("create table if not exists permission_overrides");
    expect(migrationSql).toContain("create table if not exists access_requests");
    expect(migrationSql).toContain("create table if not exists work_delegations");
    expect(migrationSql).toContain("create table if not exists admin_audit_logs");
    expect(migrationSql).toContain("create trigger admin_audit_logs_immutable");
    const normalizedSql = migrationSql.replace(/\s+/g, " ");
    expect(normalizedSql).toContain(
      "role in ('super_admin','admin','manager','sales','client_success','accounting','read_only')",
    );
    expect(normalizedSql).not.toContain("on delete cascade");
  });

  it("uses the fixed profile roles in seed and UI write boundaries", () => {
    const seedData = readFileSync(
      new URL("../../../scripts/clientops/seed-data.ts", import.meta.url),
      "utf8",
    );
    const types = readFileSync(new URL("../types.ts", import.meta.url), "utf8");
    const settings = readFileSync(new URL("../../routes/settings.tsx", import.meta.url), "utf8");

    expect(seedData).toContain('role: "client_success"');
    expect(seedData).not.toContain('role: "cs"');
    expect(types.replace(/\s+/g, " ")).toContain(
      '"super_admin" | "admin" | "manager" | "sales" | "client_success" | "accounting" | "read_only"',
    );
    expect(settings).not.toContain('value="cs"');
  });

  it("skips deploy-time schema migration when DATABASE_URL is absent", () => {
    expect(getClientOpsSchemaMigrationDecision({})).toEqual({
      shouldApply: false,
      reason: "DATABASE_URL is not set",
    });
  });

  it.each(["localhost", "127.0.0.1", "[::1]"])(
    "uses every Neon migration for loopback host %s without a remote opt-in",
    (host) => {
      const databaseUrl = `postgres://user:secret@${host}:5432/clientops_test`;
      expect(getClientOpsSchemaMigrationDecision({ DATABASE_URL: databaseUrl })).toEqual({
        shouldApply: true,
        databaseUrl,
        migrationPaths: CLIENTOPS_MIGRATION_PATHS,
      });
    },
  );

  it("keeps the database-contract CI rehearsal applying migrations", () => {
    const databaseUrl = "postgres://clientops:clientops@127.0.0.1:5432/clientops_test";
    expect(
      getClientOpsSchemaMigrationDecision({
        DATABASE_URL: databaseUrl,
        DATABASE_TEST_URL: databaseUrl,
        CLIENTOPS_SCRIPT_LOCAL_PG: "1",
      }),
    ).toEqual({
      shouldApply: true,
      databaseUrl,
      migrationPaths: CLIENTOPS_MIGRATION_PATHS,
    });
  });

  it("refuses a non-loopback target without the explicit opt-in and names the host", () => {
    // CLIENTOPS_SCRIPT_LOCAL_PG only selects the pg driver for a loopback rehearsal database;
    // it must not widen the DDL target guard to a remote host.
    const decision = getClientOpsSchemaMigrationDecision({
      DATABASE_URL: "postgres://user:secret@ep-prod-1.aws.neon.tech/neondb",
      CLIENTOPS_SCRIPT_LOCAL_PG: "1",
    });
    expect(decision).toEqual({
      shouldApply: false,
      reason: expect.stringContaining("ep-prod-1.aws.neon.tech"),
    });
    expect(decision.shouldApply === false && decision.reason).toContain(
      "CLIENTOPS_ALLOW_SCHEMA_MIGRATION=1",
    );
  });

  it("applies to a non-loopback target only with the explicit opt-in", () => {
    const databaseUrl = "postgres://user:secret@ep-staging-1.aws.neon.tech/neondb";
    expect(
      getClientOpsSchemaMigrationDecision({
        DATABASE_URL: databaseUrl,
        CLIENTOPS_ALLOW_SCHEMA_MIGRATION: "1",
      }),
    ).toEqual({
      shouldApply: true,
      databaseUrl,
      migrationPaths: CLIENTOPS_MIGRATION_PATHS,
    });
  });

  it.each([
    ["VERCEL_ENV=production", { VERCEL_ENV: "production" }],
    ["NODE_ENV=production", { NODE_ENV: "production" }],
  ])("always refuses a production deployment marked by %s", (_label, markers) => {
    const decision = getClientOpsSchemaMigrationDecision({
      DATABASE_URL: "postgres://clientops:clientops@127.0.0.1:5432/clientops_test",
      CLIENTOPS_ALLOW_SCHEMA_MIGRATION: "1",
      CLIENTOPS_SCRIPT_LOCAL_PG: "1",
      ...markers,
    });
    expect(decision).toEqual({
      shouldApply: false,
      reason: expect.stringContaining("refusing"),
    });
    expect(decision.shouldApply === false && decision.reason).toContain("127.0.0.1");
    expect(decision.shouldApply === false && decision.reason).toContain(_label);
  });

  it("refuses a DATABASE_URL that cannot be resolved to a target host", () => {
    expect(getClientOpsSchemaMigrationDecision({ DATABASE_URL: "not-a-url" })).toEqual({
      shouldApply: false,
      reason: expect.stringContaining("DATABASE_URL"),
    });
  });
});

describe("runClientOpsMigrations", () => {
  it("locks, applies only pending migrations, records them, and unlocks", async () => {
    const calls: string[] = [];
    const db = {
      query: vi.fn(async (text: string) => {
        calls.push(text);
        if (text.includes("select path from clientops_schema_migrations")) {
          return { rows: [{ path: "001_clientops_runtime.sql" }] };
        }
        return { rows: [] };
      }),
    } as unknown as Parameters<typeof runClientOpsMigrations>[0];

    await expect(
      runClientOpsMigrations(db, [
        { path: "001_clientops_runtime.sql", sql: "select 1" },
        { path: "002_retention_client_360.sql", sql: "select 2" },
      ]),
    ).resolves.toEqual({
      applied: ["002_retention_client_360.sql"],
      skipped: ["001_clientops_runtime.sql"],
    });
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.stringContaining("pg_advisory_lock"),
        "select 2",
        expect.stringContaining("insert into clientops_schema_migrations"),
        expect.stringContaining("pg_advisory_unlock"),
      ]),
    );
  });

  it("rejects unsorted migration paths before touching the database", async () => {
    const db = { query: vi.fn() } as unknown as Parameters<typeof runClientOpsMigrations>[0];
    await expect(
      runClientOpsMigrations(db, [
        { path: "002.sql", sql: "select 2" },
        { path: "001.sql", sql: "select 1" },
      ]),
    ).rejects.toThrow("Migration paths must be unique and sorted");
    expect(db.query).not.toHaveBeenCalled();
  });

  it("runs a pending migration and ledger insert on one transaction client", async () => {
    const calls: string[] = [];
    const client = {
      query: vi.fn(async (text: string) => {
        calls.push(text);
        if (text.includes("select path from clientops_schema_migrations")) {
          return { rows: [] };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const db = {
      query: vi.fn(),
      connect: vi.fn().mockResolvedValue(client),
    } as unknown as Parameters<typeof runClientOpsMigrations>[0];

    await runClientOpsMigrations(db, [{ path: "001.sql", sql: "select 1" }]);

    expect(client.query).toHaveBeenCalledWith("select pg_advisory_lock($1)", [246813579]);
    expect(client.query).toHaveBeenCalledWith("begin");
    expect(client.query).toHaveBeenCalledWith("select 1");
    expect(client.query).toHaveBeenCalledWith(
      "insert into clientops_schema_migrations(path) values ($1)",
      ["001.sql"],
    );
    expect(client.query).toHaveBeenCalledWith("commit");
    expect(client.release).toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe("applyClientOpsSchemaMigrations", () => {
  // Derived from CLIENTOPS_MIGRATION_PATHS rather than a hand-written list of "-- 001" strings:
  // the counts here are an implementation detail of how many migrations exist, and hardcoding
  // them meant every new migration broke four unrelated assertions.
  const migrationCount = CLIENTOPS_MIGRATION_PATHS.length;
  const migrationSqls = CLIENTOPS_MIGRATION_PATHS.map((_, index) => `-- ${index + 1}`);
  const okRows = () => ({ rows: [] });

  function dbApplying(...verificationResults: Array<{ rows: unknown[] }>) {
    const query = vi.fn();
    for (let index = 0; index < migrationCount; index += 1) query.mockResolvedValueOnce(okRows());
    for (const result of verificationResults) query.mockResolvedValueOnce(result);
    return { query };
  }

  const allTables = () => ({
    rows: CLIENTOPS_REQUIRED_TABLES.map((table_name) => ({ table_name })),
  });
  const allColumns = () => ({
    rows: CLIENTOPS_REQUIRED_COLUMNS.map((column) => {
      const [table_name, column_name] = column.split(".");
      return { table_name, column_name };
    }),
  });

  it("fails before touching the database when a migration SQL batch is incomplete", async () => {
    const db = { query: vi.fn() };

    await expect(
      applyClientOpsSchemaMigrations({ db, migrationSqls: migrationSqls.slice(0, -1) }),
    ).rejects.toThrow(
      `ClientOps schema migration expected ${migrationCount} SQL files, received ${migrationCount - 1}`,
    );

    expect(db.query).not.toHaveBeenCalled();
  });

  it("applies all migration SQL in order and verifies required tables and columns", async () => {
    const db = dbApplying(allTables(), allColumns());

    await applyClientOpsSchemaMigrations({ db, migrationSqls });

    migrationSqls.forEach((sql, index) => {
      expect(db.query).toHaveBeenNthCalledWith(index + 1, sql);
    });
    expect(db.query).toHaveBeenNthCalledWith(
      migrationCount + 1,
      expect.stringContaining("information_schema.tables"),
      [CLIENTOPS_REQUIRED_TABLES],
    );
    expect(db.query).toHaveBeenNthCalledWith(
      migrationCount + 2,
      expect.stringContaining("information_schema.columns"),
      [CLIENTOPS_REQUIRED_COLUMNS],
    );
  });

  it("fails loudly when any required table is missing", async () => {
    const db = dbApplying({
      rows: CLIENTOPS_REQUIRED_TABLES.filter((table) => table !== "campaigns").map(
        (table_name) => ({ table_name }),
      ),
    });

    await expect(applyClientOpsSchemaMigrations({ db, migrationSqls })).rejects.toThrow(
      "ClientOps schema migration missing required tables: campaigns",
    );
  });

  it("fails loudly when any required column is missing", async () => {
    const db = dbApplying(allTables(), {
      rows: CLIENTOPS_REQUIRED_COLUMNS.filter((column) => column !== "tasks.account_id").map(
        (column) => {
          const [table_name, column_name] = column.split(".");
          return { table_name, column_name };
        },
      ),
    });

    await expect(applyClientOpsSchemaMigrations({ db, migrationSqls })).rejects.toThrow(
      "ClientOps schema migration missing required columns: tasks.account_id",
    );
  });
});

describe("bootstrapSuperAdmin", () => {
  function createDatabase(
    profiles: Array<{ id: string; email: string; role: string; status: string }>,
    activeSuperAdmins: Array<{ id: string }> = [],
  ) {
    const calls: Array<{ text: string; values: readonly unknown[] }> = [];
    const query = vi.fn(async (text: string, values: readonly unknown[] = []) => {
      calls.push({ text, values });
      if (text.includes("pg_advisory_xact_lock")) return { rows: [] };
      // The one-time guard's super-admin scan is separate from the target profile lookup.
      if (text.includes("role = 'super_admin'")) return { rows: activeSuperAdmins };
      if (text.includes("from profiles")) return { rows: profiles };
      return { rows: [] };
    });
    const db = {
      transaction: vi.fn(async (work: (client: { query: typeof query }) => Promise<unknown>) =>
        work({ query }),
      ),
    };

    return { calls, db: db as unknown as BootstrapDatabase };
  }

  it("requires both bootstrap environment variables before opening a transaction", async () => {
    const missingDatabaseUrl = createDatabase([]);
    await expect(
      bootstrapSuperAdmin(
        { CLIENTOPS_BOOTSTRAP_SUPER_ADMIN_EMAIL: "admin@example.com" },
        missingDatabaseUrl.db,
      ),
    ).rejects.toThrow("DATABASE_URL");
    expect(missingDatabaseUrl.db.transaction).not.toHaveBeenCalled();

    const missingEmail = createDatabase([]);
    await expect(
      bootstrapSuperAdmin({ DATABASE_URL: "postgres://redacted" }, missingEmail.db),
    ).rejects.toThrow("CLIENTOPS_BOOTSTRAP_SUPER_ADMIN_EMAIL");
    expect(missingEmail.db.transaction).not.toHaveBeenCalled();
  });

  it("normalizes the email, promotes one active profile, and audits the promotion in one transaction", async () => {
    const { calls, db } = createDatabase([
      { id: "profile-1", email: "Admin@Example.com", role: "admin", status: "active" },
    ]);

    await expect(
      bootstrapSuperAdmin(
        {
          DATABASE_URL: "postgres://redacted",
          CLIENTOPS_BOOTSTRAP_SUPER_ADMIN_EMAIL: "  ADMIN@EXAMPLE.COM ",
        },
        db,
      ),
    ).resolves.toBe("profile-1");

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(calls[0]).toMatchObject({ values: ["admin@example.com"] });
    expect(
      calls.some(({ text }) => text.includes("update profiles") && text.includes("super_admin")),
    ).toBe(true);

    const lockIndex = calls.findIndex(({ text }) => text.includes("pg_advisory_xact_lock"));
    const guardIndex = calls.findIndex(({ text }) => text.includes("role = 'super_admin'"));
    const auditIndex = calls.findIndex(({ text }) => text.includes("admin_audit_logs"));
    expect(lockIndex).toBeGreaterThan(-1);
    expect(guardIndex).toBeGreaterThan(lockIndex);
    expect(auditIndex).toBeGreaterThan(guardIndex);

    const audit = calls.find(({ text }) => text.includes("admin_audit_logs"));
    // The actor is the script (NULL) with the script marker, not the promoted user's id.
    expect(audit?.text.replace(/\s+/g, " ")).toContain("values (null, 'profile', $1");
    expect(audit).toMatchObject({
      values: [
        "profile-1",
        "profile.bootstrap_super_admin",
        expect.stringContaining("script:clientops:bootstrap-super-admin"),
        JSON.stringify({ role: "admin" }),
        JSON.stringify({ role: "super_admin" }),
      ],
    });
  });

  it("refuses to create a second Super Admin when an active one already exists", async () => {
    const { calls, db } = createDatabase(
      [{ id: "profile-1", email: "admin@example.com", role: "admin", status: "active" }],
      [{ id: "existing-super-admin" }],
    );

    await expect(
      bootstrapSuperAdmin(
        {
          DATABASE_URL: "postgres://redacted",
          CLIENTOPS_BOOTSTRAP_SUPER_ADMIN_EMAIL: "admin@example.com",
        },
        db,
      ),
    ).rejects.toThrow(/active Super Admin\(s\) already exist/);

    expect(calls.some(({ text }) => text.includes("update profiles"))).toBe(false);
    expect(calls.some(({ text }) => text.includes("admin_audit_logs"))).toBe(false);
  });

  it.each([
    ["no active profile", []],
    [
      "ambiguous active profiles",
      [
        { id: "profile-1", email: "admin@example.com", role: "admin", status: "active" },
        { id: "profile-2", email: "admin@example.com", role: "admin", status: "active" },
      ],
    ],
  ])("refuses %s without mutating profiles or writing an audit log", async (_label, profiles) => {
    const { calls, db } = createDatabase(profiles);

    await expect(
      bootstrapSuperAdmin(
        {
          DATABASE_URL: "postgres://redacted",
          CLIENTOPS_BOOTSTRAP_SUPER_ADMIN_EMAIL: "admin@example.com",
        },
        db,
      ),
    ).rejects.toThrow();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain("from profiles");
  });

  it("never demotes an existing Super Admin when the target is already promoted", async () => {
    const { calls, db } = createDatabase([
      { id: "profile-1", email: "admin@example.com", role: "super_admin", status: "active" },
    ]);

    await expect(
      bootstrapSuperAdmin(
        {
          DATABASE_URL: "postgres://redacted",
          CLIENTOPS_BOOTSTRAP_SUPER_ADMIN_EMAIL: "admin@example.com",
        },
        db,
      ),
    ).resolves.toBe("profile-1");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain("from profiles");
  });

  it("rolls back and releases the connection when the audit insert fails", async () => {
    const calls: string[] = [];
    const client = {
      query: vi.fn(async (text: string) => {
        calls.push(text);
        if (text.includes("pg_advisory_xact_lock")) {
          return { rows: [] };
        }
        if (text.includes("role = 'super_admin'")) {
          return { rows: [] };
        }
        if (text.includes("from profiles")) {
          return {
            rows: [
              {
                id: "profile-1",
                email: "admin@example.com",
                role: "admin",
                status: "active",
              },
            ],
          };
        }
        if (text.includes("insert into admin_audit_logs")) {
          throw new Error("audit failed");
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const pool = {
      connect: vi.fn().mockResolvedValue(client),
    };

    await expect(
      bootstrapSuperAdmin(
        {
          DATABASE_URL: "postgres://redacted",
          CLIENTOPS_BOOTSTRAP_SUPER_ADMIN_EMAIL: "admin@example.com",
        },
        createBootstrapDatabase(pool),
      ),
    ).rejects.toThrow("audit failed");

    expect(calls).toEqual(
      expect.arrayContaining(["begin", expect.stringContaining("from profiles"), "rollback"]),
    );
    expect(calls).not.toContain("commit");
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
