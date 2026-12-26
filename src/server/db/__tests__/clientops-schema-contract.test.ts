import { describe, expect, it, vi } from "vitest";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { CLIENTOPS_SCHEMA_CONTRACT, verifyClientOpsDatabase } from "../clientops-schema-contract";

function contractQueryStub(
  columnTypes: Record<string, string> = {},
  missingObjects: readonly string[] = [],
) {
  return {
    query: vi.fn(async (text: string) => {
      if (text.includes("from public.clientops_schema_migrations")) {
        return { rows: CLIENTOPS_MIGRATION_PATHS.map((path) => ({ path })) };
      }
      if (text.includes("information_schema.tables")) {
        return {
          rows: CLIENTOPS_SCHEMA_CONTRACT.relations
            .filter((name) => !missingObjects.includes(name))
            .map((table_name) => ({ table_name })),
        };
      }

      if (text.includes("information_schema.columns")) {
        return {
          rows: Object.entries(CLIENTOPS_SCHEMA_CONTRACT.columns)
            .filter(([name]) => !missingObjects.includes(name))
            .map(([object, contract]) => {
              const [table_name, column_name] = object.split(".");
              return {
                table_name,
                column_name,
                data_type: columnTypes[`public.${object}`] ?? contract.type,
                is_nullable: contract.nullable ? "YES" : "NO",
              };
            }),
        };
      }

      if (text.includes("pg_constraint")) {
        return {
          rows: CLIENTOPS_SCHEMA_CONTRACT.constraints
            .filter((name) => !missingObjects.includes(name))
            .map((constraint_name) => ({ constraint_name })),
        };
      }

      if (text.includes("pg_indexes")) {
        return {
          rows: CLIENTOPS_SCHEMA_CONTRACT.indexes
            .filter((name) => !missingObjects.includes(name))
            .map((indexname) => ({ indexname })),
        };
      }
      if (text.includes("information_schema.triggers")) {
        return {
          rows: Object.entries(CLIENTOPS_SCHEMA_CONTRACT.triggers).flatMap(
            ([trigger_name, events]) =>
              events.map((event_manipulation) => ({ trigger_name, event_manipulation })),
          ),
        };
      }

      throw new Error(`Unexpected contract query: ${text}`);
    }),
  } as unknown as Parameters<typeof verifyClientOpsDatabase>[0];
}

describe("verifyClientOpsDatabase", () => {
  it("gates the ledger, pilot tables and receipt links through migration 062", async () => {
    const required = [
      "clientops_schema_migrations",
      "job_sheet_portions",
      "campaign_sessions",
      "sales_quotation_drafts",
      "guided_quotation_acceptances",
      "proposal_option_sets",
      "sales_call_reviews",
      "sales_call_logs",
      "campaign_sales_task_links",
    ];
    const result = await verifyClientOpsDatabase(contractQueryStub({}, required));
    expect(result).toMatchObject({
      ready: false,
      mismatches: expect.arrayContaining(
        required.map((name) => ({ category: "missing_relation", object: `public.${name}` })),
      ),
    });
  });
  it("reports missing relations without throwing raw database output", async () => {
    const db = {
      query: vi.fn().mockResolvedValue({ rows: [] }),
    } as unknown as Parameters<typeof verifyClientOpsDatabase>[0];

    const result = await verifyClientOpsDatabase(db);

    expect(result.ready).toBe(false);
    expect(result).toMatchObject({
      mismatches: expect.arrayContaining([
        { category: "missing_relation", object: "public.accounts" },
      ]),
    });
    expect(JSON.stringify(result)).not.toContain("DATABASE_URL");
  });

  it("reports an incompatible UUID column", async () => {
    const db = contractQueryStub({ "public.accounts.id": "text" });

    const result = await verifyClientOpsDatabase(db);

    expect(result).toMatchObject({
      ready: false,
      mismatches: expect.arrayContaining([
        {
          category: "incompatible_type",
          object: "public.accounts.id",
          expected: "uuid",
          actual: "text",
        },
      ]),
    });
  });

  it.each([
    "account_contact_links_pkey",
    "account_contact_links_contact_id_fkey",
    "account_contact_links_account_id_fkey",
  ])("rejects a shared-contact table without %s", async (constraint) => {
    const result = await verifyClientOpsDatabase(contractQueryStub({}, [constraint]));
    expect(result).toMatchObject({
      ready: false,
      mismatches: [{ category: "missing_constraint", object: constraint }],
    });
  });

  it("rejects a database missing the commercial document migration", async () => {
    const columns = [
      "quote_number_years.year",
      "quote_number_years.last_number",
      "quotes.number_generated",
      "quotes.business_unit",
      "quotes.terms_and_conditions",
      "quote_templates.business_unit",
      "quote_templates.default_terms_and_conditions",
      "accounts.client_code",
      "job_sheets.job_number",
    ];
    const db = contractQueryStub({}, [
      "quote_number_years",
      ...columns,
      "quote_templates_business_unit_key",
      "quotes_generated_number_unique",
    ]);

    const result = await verifyClientOpsDatabase(db);

    expect(result).toMatchObject({
      ready: false,
      mismatches: expect.arrayContaining([
        { category: "missing_relation", object: "public.quote_number_years" },
        ...columns.map((column) => ({ category: "missing_column", object: `public.${column}` })),
        { category: "missing_constraint", object: "quote_templates_business_unit_key" },
        { category: "missing_index", object: "quotes_generated_number_unique" },
      ]),
    });
  });

  it("verifies the MCP token and tool-call tables", () => {
    expect(CLIENTOPS_SCHEMA_CONTRACT.relations).toEqual(
      expect.arrayContaining(["mcp_access_tokens", "mcp_tool_calls"]),
    );
    expect(CLIENTOPS_SCHEMA_CONTRACT.columns).toMatchObject({
      "mcp_access_tokens.profile_id": { type: "text", nullable: false },
      "mcp_access_tokens.token_hash": { type: "text", nullable: false },
      "mcp_access_tokens.scopes": { type: "ARRAY", nullable: false },
      "mcp_access_tokens.created_at": { type: "timestamp with time zone", nullable: false },
      "mcp_access_tokens.last_used_at": { type: "timestamp with time zone", nullable: true },
      "mcp_access_tokens.expires_at": { type: "timestamp with time zone", nullable: true },
      "mcp_access_tokens.revoked_at": { type: "timestamp with time zone", nullable: true },
      "mcp_tool_calls.token_id": { type: "uuid", nullable: true },
      "mcp_tool_calls.credential_kind": { type: "text", nullable: false },
      "mcp_tool_calls.oauth_client_id": { type: "text", nullable: true },
      "mcp_tool_calls.profile_id": { type: "text", nullable: true },
      "mcp_tool_calls.status": { type: "text", nullable: false },
      "mcp_tool_calls.duration_ms": { type: "integer", nullable: true },
    });
    expect(CLIENTOPS_SCHEMA_CONTRACT.constraints).toEqual(
      expect.arrayContaining([
        "mcp_access_tokens_pkey",
        "mcp_access_tokens_token_hash_check",
        "mcp_access_tokens_expires_at_check",
        "mcp_tool_calls_status_check",
        "mcp_tool_calls_credential_check",
      ]),
    );
    expect(CLIENTOPS_SCHEMA_CONTRACT.indexes).toEqual(
      expect.arrayContaining([
        "mcp_access_tokens_token_hash_uidx",
        "mcp_access_tokens_profile_idx",
        "mcp_tool_calls_profile_idx",
        "mcp_tool_calls_token_idx",
      ]),
    );
  });

  it("verifies the admin organization schema and immutable audit trigger", () => {
    expect(CLIENTOPS_SCHEMA_CONTRACT.relations).toEqual(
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
    expect(CLIENTOPS_SCHEMA_CONTRACT.columns).toMatchObject({
      "profiles.status": { type: "text", nullable: false },
      "profiles.primary_department_id": { type: "uuid", nullable: true },
      "profiles.manager_profile_id": { type: "text", nullable: true },
      "profiles.session_invalid_before": {
        type: "timestamp with time zone",
        nullable: true,
      },
    });
    expect(CLIENTOPS_SCHEMA_CONTRACT.constraints).toEqual(
      expect.arrayContaining([
        "profiles_role_check",
        "profiles_status_check",
        "profiles_availability_status_check",
      ]),
    );
    const adminColumnCounts = Object.keys(CLIENTOPS_SCHEMA_CONTRACT.columns).reduce<
      Record<string, number>
    >((counts, column) => {
      const table = column.split(".")[0];
      counts[table] = (counts[table] ?? 0) + 1;
      return counts;
    }, {});
    expect(adminColumnCounts).toMatchObject({
      departments: 10,
      teams: 11,
      team_memberships: 9,
      user_invitations: 16,
      permission_overrides: 14,
      access_requests: 13,
      work_delegations: 8,
      admin_audit_logs: 13,
    });
    expect(CLIENTOPS_SCHEMA_CONTRACT.indexes).toEqual(
      expect.arrayContaining([
        "departments_active_name_uidx",
        "teams_active_name_uidx",
        "team_memberships_active_uidx",
        "user_invitations_pending_email_uidx",
      ]),
    );
    expect(CLIENTOPS_SCHEMA_CONTRACT.triggers).toMatchObject({
      admin_audit_logs_immutable: ["DELETE", "UPDATE"],
      human_approvals_transition_guard: ["UPDATE"],
      quote_commercial_integrity_guard: ["UPDATE"],
      quote_line_item_integrity_guard: ["INSERT", "UPDATE", "DELETE"],
      quote_version_integrity_guard: ["UPDATE", "DELETE"],
    });
  });

  it("verifies the governed agent action approval extensions", () => {
    expect(CLIENTOPS_SCHEMA_CONTRACT.relations).toContain("governed_reply_dispatches");
    expect(CLIENTOPS_SCHEMA_CONTRACT.indexes).toContain(
      "human_approvals_reply_draft_review_run_uidx",
    );
    expect(CLIENTOPS_SCHEMA_CONTRACT.columns).toMatchObject({
      "governed_reply_dispatches.proposal_id": { type: "uuid", nullable: false },
      "governed_reply_dispatches.agent_run_id": { type: "uuid", nullable: false },
      "governed_reply_dispatches.state": { type: "text", nullable: false },
      "human_approvals.requested_by_profile_id": { type: "text", nullable: true },
    });
    expect(CLIENTOPS_SCHEMA_CONTRACT.constraints).toEqual(
      expect.arrayContaining([
        "human_approvals_approval_type_check",
        "human_approvals_requested_by_profile_id_fkey",
      ]),
    );
    expect(CLIENTOPS_SCHEMA_CONTRACT.indexes).toEqual(
      expect.arrayContaining([
        "human_approvals_agent_action_open_key_uidx",
        "human_approvals_agent_action_queue_idx",
      ]),
    );
  });

  it("verifies the agent tool-call trace and approval SLA schema", () => {
    expect(CLIENTOPS_SCHEMA_CONTRACT.relations).toContain("agent_tool_calls");
    expect(CLIENTOPS_SCHEMA_CONTRACT.columns).toMatchObject({
      "human_approvals.sla_escalated_at": {
        type: "timestamp with time zone",
        nullable: true,
      },
      "agent_tool_calls.mcp_tool_call_id": { type: "uuid", nullable: true },
      "agent_tool_calls.duration_ms": { type: "integer", nullable: true },
      "agent_tool_calls.status": { type: "text", nullable: true },
      "agent_tool_calls.args_digest": { type: "text", nullable: true },
      "agent_tool_calls.args_keys": { type: "ARRAY", nullable: true },
      "agent_tool_calls.target_ids": { type: "ARRAY", nullable: true },
      "agent_tool_calls.source": { type: "text", nullable: true },
    });
    expect(CLIENTOPS_SCHEMA_CONTRACT.constraints).toEqual(
      expect.arrayContaining([
        "notifications_type_check",
        "agent_tool_calls_mcp_tool_call_id_fkey",
        "agent_tool_calls_args_digest_check",
        "agent_tool_calls_source_check",
      ]),
    );
    expect(CLIENTOPS_SCHEMA_CONTRACT.indexes).toEqual(
      expect.arrayContaining([
        "agent_tool_calls_mcp_tool_call_id_idx",
        "agent_tool_calls_called_at_idx",
      ]),
    );
  });
});
