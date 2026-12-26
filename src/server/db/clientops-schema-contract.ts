import type { Queryable } from "./neon.server";
import { CLIENTOPS_MIGRATION_PATHS } from "../../lib/clientops-relationship-schema";

export type DatabaseMismatchCategory =
  | "missing_relation"
  | "missing_column"
  | "incompatible_type"
  | "invalid_nullability"
  | "missing_default"
  | "missing_constraint"
  | "missing_index"
  | "missing_trigger"
  | "missing_migration"
  | "unknown_migration"
  | "migration_order_error";

export type DatabaseContractMismatch = {
  category: DatabaseMismatchCategory;
  object: string;
  expected?: string;
  actual?: string;
};

export type DatabaseReadinessResult =
  | { ready: true; checkedAt: string; contractVersion: "2026-09-27" }
  | {
      ready: false;
      checkedAt: string;
      contractVersion: "2026-09-27";
      mismatches: DatabaseContractMismatch[];
    };

const ADMIN_SCHEMA_COLUMNS = {
  "departments.id": { type: "uuid", nullable: false },
  "departments.name": { type: "text", nullable: false },
  "departments.description": { type: "text", nullable: true },
  "departments.head_profile_id": { type: "text", nullable: true },
  "departments.deputy_profile_id": { type: "text", nullable: true },
  "departments.status": { type: "text", nullable: false },
  "departments.created_by": { type: "text", nullable: true },
  "departments.updated_by": { type: "text", nullable: true },
  "departments.created_at": { type: "timestamp with time zone", nullable: false },
  "departments.updated_at": { type: "timestamp with time zone", nullable: false },
  "teams.id": { type: "uuid", nullable: false },
  "teams.name": { type: "text", nullable: false },
  "teams.purpose": { type: "text", nullable: true },
  "teams.lead_profile_id": { type: "text", nullable: true },
  "teams.deputy_profile_id": { type: "text", nullable: true },
  "teams.default_owner_profile_id": { type: "text", nullable: true },
  "teams.status": { type: "text", nullable: false },
  "teams.created_by": { type: "text", nullable: true },
  "teams.updated_by": { type: "text", nullable: true },
  "teams.created_at": { type: "timestamp with time zone", nullable: false },
  "teams.updated_at": { type: "timestamp with time zone", nullable: false },
  "team_memberships.id": { type: "uuid", nullable: false },
  "team_memberships.team_id": { type: "uuid", nullable: false },
  "team_memberships.profile_id": { type: "text", nullable: false },
  "team_memberships.membership_role": { type: "text", nullable: false },
  "team_memberships.starts_at": { type: "timestamp with time zone", nullable: true },
  "team_memberships.ends_at": { type: "timestamp with time zone", nullable: true },
  "team_memberships.created_by": { type: "text", nullable: true },
  "team_memberships.created_at": { type: "timestamp with time zone", nullable: false },
  "team_memberships.updated_at": { type: "timestamp with time zone", nullable: false },
  "user_invitations.id": { type: "uuid", nullable: false },
  "user_invitations.email": { type: "text", nullable: false },
  "user_invitations.token_hash": { type: "text", nullable: false },
  "user_invitations.intended_role": { type: "text", nullable: false },
  "user_invitations.primary_department_id": { type: "uuid", nullable: true },
  "user_invitations.manager_profile_id": { type: "text", nullable: true },
  "user_invitations.initial_team_ids": { type: "ARRAY", nullable: false },
  "user_invitations.status": { type: "text", nullable: false },
  "user_invitations.invited_by": { type: "text", nullable: false },
  "user_invitations.expires_at": { type: "timestamp with time zone", nullable: false },
  "user_invitations.accepted_at": { type: "timestamp with time zone", nullable: true },
  "user_invitations.accepted_profile_id": { type: "text", nullable: true },
  "user_invitations.revoked_at": { type: "timestamp with time zone", nullable: true },
  "user_invitations.revoked_by": { type: "text", nullable: true },
  "user_invitations.created_at": { type: "timestamp with time zone", nullable: false },
  "user_invitations.updated_at": { type: "timestamp with time zone", nullable: false },
  "permission_overrides.id": { type: "uuid", nullable: false },
  "permission_overrides.profile_id": { type: "text", nullable: false },
  "permission_overrides.capability": { type: "text", nullable: false },
  "permission_overrides.effect": { type: "text", nullable: false },
  "permission_overrides.department_id": { type: "uuid", nullable: true },
  "permission_overrides.team_id": { type: "uuid", nullable: true },
  "permission_overrides.resource_type": { type: "text", nullable: true },
  "permission_overrides.resource_id": { type: "text", nullable: true },
  "permission_overrides.reason": { type: "text", nullable: false },
  "permission_overrides.granted_by": { type: "text", nullable: false },
  "permission_overrides.expires_at": { type: "timestamp with time zone", nullable: true },
  "permission_overrides.revoked_at": { type: "timestamp with time zone", nullable: true },
  "permission_overrides.revoked_by": { type: "text", nullable: true },
  "permission_overrides.created_at": { type: "timestamp with time zone", nullable: false },
  "access_requests.id": { type: "uuid", nullable: false },
  "access_requests.requester_profile_id": { type: "text", nullable: false },
  "access_requests.request_type": { type: "text", nullable: false },
  "access_requests.capability": { type: "text", nullable: true },
  "access_requests.team_id": { type: "uuid", nullable: true },
  "access_requests.reason": { type: "text", nullable: false },
  "access_requests.status": { type: "text", nullable: false },
  "access_requests.decided_by": { type: "text", nullable: true },
  "access_requests.decision_reason": { type: "text", nullable: true },
  "access_requests.decided_at": { type: "timestamp with time zone", nullable: true },
  "access_requests.access_expires_at": { type: "timestamp with time zone", nullable: true },
  "access_requests.created_at": { type: "timestamp with time zone", nullable: false },
  "access_requests.updated_at": { type: "timestamp with time zone", nullable: false },
  "work_delegations.id": { type: "uuid", nullable: false },
  "work_delegations.delegator_profile_id": { type: "text", nullable: false },
  "work_delegations.delegate_profile_id": { type: "text", nullable: false },
  "work_delegations.starts_at": { type: "timestamp with time zone", nullable: false },
  "work_delegations.ends_at": { type: "timestamp with time zone", nullable: false },
  "work_delegations.reason": { type: "text", nullable: false },
  "work_delegations.status": { type: "text", nullable: false },
  "work_delegations.created_at": { type: "timestamp with time zone", nullable: false },
  "admin_audit_logs.id": { type: "uuid", nullable: false },
  "admin_audit_logs.actor_profile_id": { type: "text", nullable: true },
  "admin_audit_logs.target_type": { type: "text", nullable: false },
  "admin_audit_logs.target_id": { type: "text", nullable: true },
  "admin_audit_logs.action": { type: "text", nullable: false },
  "admin_audit_logs.severity": { type: "text", nullable: false },
  "admin_audit_logs.reason": { type: "text", nullable: true },
  "admin_audit_logs.before_snapshot": { type: "jsonb", nullable: true },
  "admin_audit_logs.after_snapshot": { type: "jsonb", nullable: true },
  "admin_audit_logs.request_id": { type: "text", nullable: true },
  "admin_audit_logs.session_id": { type: "text", nullable: true },
  "admin_audit_logs.ip_address": { type: "inet", nullable: true },
  "admin_audit_logs.created_at": { type: "timestamp with time zone", nullable: false },
} as const;
export const CLIENTOPS_SCHEMA_CONTRACT = {
  relations: [
    "clientops_schema_migrations",
    "approval_message_handoffs",
    "bulk_operation_items",
    "bulk_operations",
    "callback_contact_holds",
    "callback_hold_epoch",
    "callback_outcome_reviews",
    "callback_outcomes",
    "callback_reviews",
    "callback_task_links",
    "campaign_channel_permissions",
    "campaign_delivery_events",
    "campaign_message_reviews",
    "campaign_outreach_drafts",
    "campaign_participation",
    "campaign_pilot_access",
    "campaign_private_people",
    "campaign_report_issues",
    "campaign_reviewed_recipients",
    "campaign_sales_task_links",
    "campaign_session_events",
    "campaign_sessions",
    "campaigns",
    "client_contacts",
    "consultation_conversion_reviews",
    "consultation_quote_reviews",
    "consultation_scope_reviews",
    "guided_quotation_acceptances",
    "guided_quotation_followups",
    "guided_quotation_issue_grants",
    "guided_quotation_issues",
    "guided_quotation_outcomes",
    "guided_quotation_pdfs",
    "guided_quotation_sends",
    "import_identity_keys",
    "import_session_rows",
    "import_sessions",
    "job_sheet_activity",
    "job_sheet_portions",
    "native_ops_attempts",
    "native_ops_checkpoints",
    "native_ops_decisions",
    "native_ops_explanations",
    "native_ops_findings",
    "native_ops_jobs",
    "native_ops_policies",
    "notifications",
    "official_quotation_conversions",
    "pdf_templates",
    "pricing_templates",
    "products",
    "profiles",
    "proposal_option_promotion_reviews",
    "proposal_option_promotions",
    "proposal_option_reviews",
    "proposal_option_sets",
    "retention_sweep_items",
    "retention_sweeps",
    "sales_brief_versions",
    "sales_briefs",
    "sales_call_logs",
    "sales_call_reviews",
    "sales_campaign_brief_reviews",
    "sales_campaign_briefs",
    "sales_consultation_leads",
    "sales_lead_drafts",
    "sales_lead_reviews",
    "sales_quotation_drafts",
    "sales_quotation_reviews",
    "sales_quote_reviewer_assignments",
    "sales_quote_reviews",
    "sales_renewal_drafts",
    "sales_renewal_reviews",
    "workspace_favorites",
    "workspace_views",
    "wfm_import_runs",
    "wfm_raw_objects",
    "wfm_staff_map",
    "wfm_invoices",
    "wfm_invoice_line_items",
    "wfm_invoice_payments",
    "wfm_timesheets",
    "wfm_timesheet_lines",
    "wfm_import_receipts",
    "deals",
    "projects",
    "engagement_events",
    "channel_identities",
    "automation_playbooks",
    "automation_runs",
    "customer_success_profiles",
    "success_touchpoints",
    "accounts",
    "account_contacts",
    "account_contact_links",
    "clients",
    "leads",
    "quotes",
    "tasks",
    "activity_logs",
    "human_approvals",
    "command_receipts",
    "guided_quote_approval_reviews",
    "quote_versions",
    "quote_line_items",
    "quote_templates",
    "quote_number_years",
    "agent_runs",
    "campaign_members",
    "relationship_signals",
    "engagements",
    "touchpoints",
    "job_sheets",
    "departments",
    "teams",
    "team_memberships",
    "user_invitations",
    "permission_overrides",
    "access_requests",
    "work_delegations",
    "admin_audit_logs",
    "agent_policy_versions",
    "mcp_access_tokens",
    "mcp_tool_calls",
    "governed_reply_dispatches",
    "agent_tool_calls",
  ] as const,
  columns: {
    "campaign_sales_task_links.member_id": { type: "uuid", nullable: false },
    "campaign_sales_task_links.task_id": { type: "uuid", nullable: false },
    "sales_call_reviews.id": { type: "uuid", nullable: false },
    "sales_call_reviews.owner_id": { type: "text", nullable: false },
    "sales_call_reviews.target_key": { type: "text", nullable: false },
    "sales_call_reviews.consent_digest": { type: "text", nullable: false },
    "sales_call_reviews.sealed": { type: "text", nullable: true },
    "sales_call_reviews.state": { type: "text", nullable: false },
    "sales_call_reviews.expires_at": { type: "timestamp with time zone", nullable: false },
    "sales_call_reviews.receipt_id": { type: "uuid", nullable: true },
    "sales_call_logs.id": { type: "uuid", nullable: false },
    "sales_call_logs.review_id": { type: "uuid", nullable: false },
    "sales_call_logs.actor_id": { type: "text", nullable: false },
    "sales_call_logs.target_kind": { type: "text", nullable: false },
    "sales_call_logs.target_id": { type: "uuid", nullable: true },
    "sales_call_logs.outcome": { type: "text", nullable: false },
    "sales_call_logs.summary": { type: "text", nullable: false },
    "sales_call_logs.occurred_at": { type: "timestamp with time zone", nullable: false },
    "sales_call_logs.next_task_title": { type: "text", nullable: false },
    "sales_call_logs.task_id": { type: "uuid", nullable: false },
    "sales_call_logs.task_due_date": { type: "date", nullable: false },
    "sales_call_logs.receipt_id": { type: "uuid", nullable: false },
    "clientops_schema_migrations.path": { type: "text", nullable: false },
    "clientops_schema_migrations.applied_at": { type: "timestamp with time zone", nullable: false },
    "job_sheets.row_version": { type: "integer", nullable: false },
    "job_sheet_portions.target_invoice_date": { type: "date", nullable: true },
    "campaign_sessions.campaign_id": { type: "uuid", nullable: false },
    "sales_quotation_drafts.receipt_id": { type: "uuid", nullable: false },
    "guided_quotation_acceptances.receipt_id": { type: "uuid", nullable: false },
    "guided_quotation_acceptances.accepted_version_id": { type: "uuid", nullable: false },
    "proposal_option_sets.receipt_id": { type: "uuid", nullable: false },
    "proposal_option_sets.snapshot": { type: "jsonb", nullable: false },
    "wfm_staff_map.profile_id": { type: "text", nullable: true },
    "wfm_invoices.account_id": { type: "uuid", nullable: true },
    "wfm_invoices.project_id": { type: "uuid", nullable: true },
    "wfm_invoices.total": { type: "numeric", nullable: true },
    "wfm_invoices.paid": { type: "numeric", nullable: true },
    "wfm_timesheets.minutes": { type: "numeric", nullable: true },
    "wfm_timesheets.hours": { type: "numeric", nullable: true },
    "agent_runs.execution_metadata": { type: "jsonb", nullable: true },
    "deals.owner": { type: "text", nullable: true },
    "deals.contact_id": { type: "uuid", nullable: true },
    "projects.owner": { type: "text", nullable: true },
    "customer_success_profiles.cs_owner": { type: "text", nullable: true },
    "automation_playbooks.created_by": { type: "text", nullable: true },
    "engagement_events.created_by": { type: "text", nullable: true },
    "success_touchpoints.created_by": { type: "text", nullable: true },
    "campaign_members.last_event_at": { type: "timestamp with time zone", nullable: true },
    "accounts.id": { type: "uuid", nullable: false },
    "account_contacts.account_id": { type: "uuid", nullable: false },
    "account_contact_links.contact_id": { type: "uuid", nullable: false },
    "account_contact_links.account_id": { type: "uuid", nullable: false },
    "account_contact_links.created_at": { type: "timestamp with time zone", nullable: false },
    "clients.account_id": { type: "uuid", nullable: true },
    "leads.account_id": { type: "uuid", nullable: true },
    "quotes.account_id": { type: "uuid", nullable: true },
    "tasks.account_id": { type: "uuid", nullable: true },
    "activity_logs.object_id": { type: "uuid", nullable: true },
    "activity_logs.diff_data": { type: "jsonb", nullable: true },
    "human_approvals.context_data": { type: "jsonb", nullable: true },
    "human_approvals.row_version": { type: "integer", nullable: false },
    "human_approvals.superseded_by": { type: "uuid", nullable: true },
    "human_approvals.requested_by_profile_id": { type: "text", nullable: true },
    "human_approvals.sla_escalated_at": { type: "timestamp with time zone", nullable: true },
    "command_receipts.id": { type: "uuid", nullable: false },
    "command_receipts.scope": { type: "text", nullable: false },
    "command_receipts.actor_id": { type: "text", nullable: false },
    "command_receipts.idempotency_key": { type: "text", nullable: false },
    "command_receipts.request_hash": { type: "text", nullable: false },
    "command_receipts.result": { type: "jsonb", nullable: true },
    "guided_quote_approval_reviews.id": { type: "uuid", nullable: false },
    "guided_quote_approval_reviews.owner_id": { type: "text", nullable: false },
    "guided_quote_approval_reviews.quote_id": { type: "uuid", nullable: false },
    "guided_quote_approval_reviews.reviewer_id": { type: "text", nullable: false },
    "guided_quote_approval_reviews.brief_version": { type: "integer", nullable: false },
    "guided_quote_approval_reviews.snapshot_digest": { type: "text", nullable: false },
    "guided_quote_approval_reviews.state": { type: "text", nullable: false },
    "guided_quote_approval_reviews.created_at": {
      type: "timestamp with time zone",
      nullable: false,
    },
    "guided_quote_approval_reviews.expires_at": {
      type: "timestamp with time zone",
      nullable: false,
    },
    "guided_quote_approval_reviews.confirmed_at": {
      type: "timestamp with time zone",
      nullable: true,
    },
    "guided_quote_approval_reviews.approval_id": { type: "uuid", nullable: true },
    "guided_quote_approval_reviews.receipt_id": { type: "uuid", nullable: true },
    "quote_versions.snapshot": { type: "jsonb", nullable: false },
    "quote_number_years.year": { type: "integer", nullable: false },
    "quote_number_years.last_number": { type: "integer", nullable: false },
    "quotes.number_generated": { type: "boolean", nullable: false },
    "quotes.business_unit": { type: "text", nullable: true },
    "quotes.terms_and_conditions": { type: "text", nullable: true },
    "quote_templates.business_unit": { type: "text", nullable: true },
    "quote_templates.default_terms_and_conditions": { type: "text", nullable: true },
    "accounts.client_code": { type: "text", nullable: true },
    "job_sheets.account_id": { type: "uuid", nullable: true },
    "job_sheets.job_number": { type: "text", nullable: true },
    "profiles.status": { type: "text", nullable: false },
    "profiles.primary_department_id": { type: "uuid", nullable: true },
    "profiles.manager_profile_id": { type: "text", nullable: true },
    "profiles.session_invalid_before": {
      type: "timestamp with time zone",
      nullable: true,
    },
    "agent_policy_versions.id": { type: "uuid", nullable: false },
    "agent_policy_versions.workflow_type": { type: "text", nullable: false },
    "agent_policy_versions.status": { type: "text", nullable: false },
    "agent_policy_versions.human_approval": { type: "boolean", nullable: false },
    "agent_policy_versions.changed_by": { type: "text", nullable: false },
    "agent_policy_versions.reason": { type: "text", nullable: true },
    "agent_policy_versions.created_at": {
      type: "timestamp with time zone",
      nullable: false,
    },
    "agent_policy_versions.version_seq": { type: "bigint", nullable: false },
    "mcp_access_tokens.id": { type: "uuid", nullable: false },
    "mcp_access_tokens.profile_id": { type: "text", nullable: false },
    "mcp_access_tokens.name": { type: "text", nullable: false },
    "mcp_access_tokens.token_prefix": { type: "text", nullable: false },
    "mcp_access_tokens.token_hash": { type: "text", nullable: false },
    "mcp_access_tokens.scopes": { type: "ARRAY", nullable: false },
    "mcp_access_tokens.created_at": { type: "timestamp with time zone", nullable: false },
    "mcp_access_tokens.last_used_at": { type: "timestamp with time zone", nullable: true },
    "mcp_access_tokens.expires_at": { type: "timestamp with time zone", nullable: true },
    "mcp_access_tokens.revoked_at": { type: "timestamp with time zone", nullable: true },
    "governed_reply_dispatches.proposal_id": { type: "uuid", nullable: false },
    "governed_reply_dispatches.agent_run_id": { type: "uuid", nullable: false },
    "governed_reply_dispatches.state": { type: "text", nullable: false },
    "governed_reply_dispatches.created_at": { type: "timestamp with time zone", nullable: false },
    "governed_reply_dispatches.updated_at": { type: "timestamp with time zone", nullable: false },
    "mcp_tool_calls.id": { type: "uuid", nullable: false },
    "mcp_tool_calls.token_id": { type: "uuid", nullable: true },
    "mcp_tool_calls.credential_kind": { type: "text", nullable: false },
    "mcp_tool_calls.oauth_client_id": { type: "text", nullable: true },
    "mcp_tool_calls.profile_id": { type: "text", nullable: true },
    "mcp_tool_calls.tool": { type: "text", nullable: false },
    "mcp_tool_calls.status": { type: "text", nullable: false },
    "mcp_tool_calls.error_code": { type: "text", nullable: true },
    "mcp_tool_calls.duration_ms": { type: "integer", nullable: true },
    "mcp_tool_calls.created_at": { type: "timestamp with time zone", nullable: false },
    "agent_tool_calls.id": { type: "uuid", nullable: false },
    "agent_tool_calls.agent_run_id": { type: "uuid", nullable: true },
    "agent_tool_calls.tool_name": { type: "text", nullable: false },
    "agent_tool_calls.success": { type: "boolean", nullable: true },
    "agent_tool_calls.called_at": { type: "timestamp with time zone", nullable: false },
    "agent_tool_calls.mcp_tool_call_id": { type: "uuid", nullable: true },
    "agent_tool_calls.duration_ms": { type: "integer", nullable: true },
    "agent_tool_calls.status": { type: "text", nullable: true },
    "agent_tool_calls.error_code": { type: "text", nullable: true },
    "agent_tool_calls.args_digest": { type: "text", nullable: true },
    "agent_tool_calls.args_keys": { type: "ARRAY", nullable: true },
    "agent_tool_calls.target_ids": { type: "ARRAY", nullable: true },
    "agent_tool_calls.source": { type: "text", nullable: true },
    ...ADMIN_SCHEMA_COLUMNS,
  },
  constraints: [
    "campaign_sales_task_links_pkey",
    "campaign_sales_task_links_task_id_key",
    "campaign_sales_task_links_member_id_fkey",
    "campaign_sales_task_links_task_id_fkey",
    "sales_call_reviews_pkey",
    "sales_call_reviews_owner_id_fkey",
    "sales_call_reviews_receipt_id_key",
    "sales_call_reviews_receipt_id_fkey",
    "sales_call_reviews_state_check",
    "sales_call_reviews_expiry_check",
    "sales_call_reviews_sealed_check",
    "sales_call_reviews_receipt_check",
    "sales_call_reviews_target_key_check",
    "sales_call_reviews_consent_digest_check",
    "sales_call_logs_pkey",
    "sales_call_logs_review_id_key",
    "sales_call_logs_review_id_fkey",
    "sales_call_logs_actor_id_fkey",
    "sales_call_logs_task_id_key",
    "sales_call_logs_task_id_fkey",
    "sales_call_logs_receipt_id_key",
    "sales_call_logs_receipt_id_fkey",
    "sales_call_logs_target_kind_check",
    "sales_call_logs_outcome_check",
    "sales_call_logs_summary_check",
    "sales_call_logs_next_task_title_check",
    "sales_call_logs_target_check",
    "sales_call_logs_occurred_check",
    "clientops_schema_migrations_pkey",
    "campaign_sessions_campaign_id_fkey",
    "sales_quotation_drafts_receipt_id_fkey",
    "guided_quotation_acceptances_receipt_id_fkey",
    "guided_quotation_acceptances_accepted_version_id_fkey",
    "proposal_option_sets_receipt_id_fkey",
    "proposal_option_sets_receipt_id_key",
    "agent_runs_execution_metadata_check",
    "account_contacts_account_id_fkey",
    "account_contact_links_pkey",
    "account_contact_links_contact_id_fkey",
    "account_contact_links_account_id_fkey",
    "relationship_signals_account_id_fkey",
    "profiles_role_check",
    "profiles_status_check",
    "profiles_availability_status_check",
    "departments_status_check",
    "teams_status_check",
    "team_memberships_membership_role_check",
    "user_invitations_intended_role_check",
    "user_invitations_status_check",
    "permission_overrides_effect_check",
    "permission_overrides_reason_check",
    "access_requests_request_type_check",
    "access_requests_reason_check",
    "access_requests_status_check",
    "work_delegations_status_check",
    "admin_audit_logs_severity_check",
    "profiles_suspended_by_fkey",
    "profiles_deactivated_by_fkey",
    "profiles_primary_department_id_fkey",
    "profiles_manager_profile_id_fkey",
    "departments_head_profile_id_fkey",
    "departments_deputy_profile_id_fkey",
    "departments_created_by_fkey",
    "departments_updated_by_fkey",
    "teams_lead_profile_id_fkey",
    "teams_deputy_profile_id_fkey",
    "teams_default_owner_profile_id_fkey",
    "teams_created_by_fkey",
    "teams_updated_by_fkey",
    "team_memberships_team_id_fkey",
    "team_memberships_profile_id_fkey",
    "team_memberships_created_by_fkey",
    "team_memberships_check",
    "user_invitations_primary_department_id_fkey",
    "user_invitations_manager_profile_id_fkey",
    "user_invitations_invited_by_fkey",
    "user_invitations_accepted_profile_id_fkey",
    "user_invitations_revoked_by_fkey",
    "permission_overrides_profile_id_fkey",
    "permission_overrides_department_id_fkey",
    "permission_overrides_team_id_fkey",
    "permission_overrides_granted_by_fkey",
    "permission_overrides_revoked_by_fkey",
    "access_requests_requester_profile_id_fkey",
    "access_requests_team_id_fkey",
    "access_requests_decided_by_fkey",
    "access_requests_check",
    "work_delegations_delegator_profile_id_fkey",
    "work_delegations_delegate_profile_id_fkey",
    "work_delegations_check",
    "work_delegations_check1",
    "admin_audit_logs_actor_profile_id_fkey",
    "agent_policy_versions_status_check",
    "agent_policy_versions_changed_by_fkey",
    "human_approvals_status_check",
    "human_approvals_row_version_check",
    "human_approvals_superseded_link_check",
    "human_approvals_approval_type_check",
    "governed_reply_dispatches_pkey",
    "governed_reply_dispatches_agent_run_id_key",
    "governed_reply_dispatches_agent_run_id_fkey",
    "governed_reply_dispatches_proposal_id_fkey",
    "governed_reply_dispatches_state_check",
    "human_approvals_requested_by_profile_id_fkey",
    "guided_quote_approval_reviews_pkey",
    "guided_quote_approval_reviews_owner_id_fkey",
    "guided_quote_approval_reviews_quote_id_fkey",
    "guided_quote_approval_reviews_reviewer_id_fkey",
    "guided_quote_approval_reviews_snapshot_digest_check",
    "guided_quote_approval_reviews_state_check",
    "guided_quote_approval_reviews_approval_id_key",
    "guided_quote_approval_reviews_approval_id_fkey",
    "guided_quote_approval_reviews_receipt_id_key",
    "guided_quote_approval_reviews_receipt_id_fkey",
    "guided_quote_approval_reviews_check",
    "guided_quote_approval_reviews_check1",
    "guided_quote_approval_reviews_check2",
    "mcp_access_tokens_pkey",
    "mcp_access_tokens_profile_id_fkey",
    "mcp_access_tokens_name_check",
    "mcp_access_tokens_token_prefix_check",
    "mcp_access_tokens_token_hash_check",
    "mcp_access_tokens_scopes_check",
    "mcp_access_tokens_expires_at_check",
    "mcp_tool_calls_pkey",
    "mcp_tool_calls_credential_check",
    "mcp_tool_calls_token_id_fkey",
    "mcp_tool_calls_profile_id_fkey",
    "mcp_tool_calls_tool_check",
    "mcp_tool_calls_status_check",
    "mcp_tool_calls_duration_ms_check",
    "notifications_type_check",
    "quote_number_years_pkey",
    "quote_number_years_year_check",
    "quote_number_years_last_number_check",
    "quotes_number_generated_check",
    "quotes_business_unit_check",
    "quote_templates_business_unit_check",
    "quote_templates_business_unit_key",
    "accounts_client_code_check",
    "job_sheets_job_number_check",
    "agent_tool_calls_pkey",
    "agent_tool_calls_agent_run_id_fkey",
    "agent_tool_calls_mcp_tool_call_id_fkey",
    "agent_tool_calls_duration_ms_check",
    "agent_tool_calls_status_check",
    "agent_tool_calls_error_code_check",
    "agent_tool_calls_args_digest_check",
    "agent_tool_calls_source_check",
  ] as const,
  indexes: [
    "sales_call_reviews_pending_uidx",
    "sales_call_reviews_owner_idx",
    "sales_call_reviews_expiry_idx",
    "sales_call_logs_actor_occurred_idx",
    "sales_call_logs_target_occurred_idx",
    "guided_quotation_acceptance_cycle",
    "proposal_option_reviews_pending",
    "proposal_option_sets_owner",
    "accounts_last_activity_idx",
    "account_contacts_account_id_idx",
    "account_contact_links_account_idx",
    "clients_account_id_idx",
    "leads_account_id_idx",
    "quotes_account_id_idx",
    "quotes_generated_number_unique",
    "tasks_account_id_idx",
    "activity_logs_object_idx",
    "relationship_signals_account_idx",
    "job_sheets_account_id_idx",
    "profiles_department_idx",
    "profiles_manager_idx",
    "profiles_status_role_idx",
    "team_memberships_profile_idx",
    "permission_overrides_profile_idx",
    "access_requests_status_idx",
    "admin_audit_target_idx",
    "admin_audit_actor_idx",
    "departments_active_name_uidx",
    "teams_active_name_uidx",
    "team_memberships_active_uidx",
    "user_invitations_pending_email_uidx",
    "agent_policy_versions_current_idx",
    "human_approvals_quote_send_open_uidx",
    "human_approvals_agent_action_open_key_uidx",
    "human_approvals_agent_action_queue_idx",
    "job_sheets_quote_id_uidx",
    "guided_quote_approval_reviews_pending_uidx",
    "guided_quote_approval_reviews_expiry_idx",
    "human_approvals_reply_draft_review_run_uidx",
    "mcp_access_tokens_profile_idx",
    "mcp_access_tokens_token_hash_uidx",
    "mcp_tool_calls_profile_idx",
    "mcp_tool_calls_token_idx",
    "agent_tool_calls_agent_run_id_idx",
    "agent_tool_calls_mcp_tool_call_id_idx",
    "agent_tool_calls_called_at_idx",
  ] as const,
  triggers: {
    sales_call_logs_immutable: ["UPDATE", "DELETE"],
    sales_call_reviews_saved_immutable: ["UPDATE", "DELETE"],
    job_sheets_bulk_row_version: ["UPDATE"],
    admin_audit_logs_immutable: ["DELETE", "UPDATE"],
    agent_policy_versions_immutable: ["DELETE", "UPDATE"],
    human_approvals_transition_guard: ["UPDATE"],
    guided_quote_approval_reviews_integrity: ["DELETE", "UPDATE"],
    command_receipts_guided_approval_immutable: ["DELETE", "UPDATE"],
    quote_commercial_integrity_guard: ["UPDATE"],
    quote_line_item_integrity_guard: ["INSERT", "UPDATE", "DELETE"],
    quote_version_integrity_guard: ["UPDATE", "DELETE"],
  } as const,
} as const;

type SchemaContract = typeof CLIENTOPS_SCHEMA_CONTRACT;

async function inspectContract(
  db: Queryable,
  contract: SchemaContract,
): Promise<DatabaseContractMismatch[]> {
  const [relations, columns, constraints, indexes, triggers] = await Promise.all([
    db.query<{ table_name: string }>(
      `
        select table_name
        from information_schema.tables
        where table_schema = 'public'
          and table_name = any($1::text[])
      `,
      [contract.relations],
    ),
    db.query<{
      table_name: string;
      column_name: string;
      data_type: string;
      is_nullable: "YES" | "NO";
    }>(
      `
        select table_name, column_name, data_type, is_nullable
        from information_schema.columns
        where table_schema = 'public'
          and (table_name || '.' || column_name) = any($1::text[])
      `,
      [Object.keys(contract.columns)],
    ),
    db.query<{ constraint_name: string }>(
      `
        select con.conname as constraint_name
        from pg_catalog.pg_constraint con
        join pg_catalog.pg_namespace namespace on namespace.oid = con.connamespace
        where namespace.nspname = 'public'
          and con.conname = any($1::text[])
      `,
      [contract.constraints],
    ),
    db.query<{ indexname: string }>(
      `
        select indexname
        from pg_catalog.pg_indexes
        where schemaname = 'public'
          and indexname = any($1::text[])
      `,
      [contract.indexes],
    ),
    db.query<{ trigger_name: string; event_manipulation: string }>(
      "select trigger_name, event_manipulation from information_schema.triggers where trigger_schema = 'public' and trigger_name = any($1::text[])",
      [Object.keys(contract.triggers)],
    ),
  ]);

  const mismatches: DatabaseContractMismatch[] = [];
  const existingRelations = new Set(relations.rows.map((row) => row.table_name));
  for (const relation of contract.relations) {
    if (!existingRelations.has(relation)) {
      mismatches.push({ category: "missing_relation", object: `public.${relation}` });
    }
  }

  const existingColumns = new Map(
    columns.rows.map((row) => [`${row.table_name}.${row.column_name}`, row]),
  );
  for (const [column, expected] of Object.entries(contract.columns)) {
    const actual = existingColumns.get(column);
    const object = `public.${column}`;

    if (!actual) {
      mismatches.push({ category: "missing_column", object });
      continue;
    }

    if (actual.data_type !== expected.type) {
      mismatches.push({
        category: "incompatible_type",
        object,
        expected: expected.type,
        actual: actual.data_type,
      });
    }

    const nullable = actual.is_nullable === "YES";
    if (nullable !== expected.nullable) {
      mismatches.push({
        category: "invalid_nullability",
        object,
        expected: expected.nullable ? "nullable" : "not null",
        actual: nullable ? "nullable" : "not null",
      });
    }
  }

  const existingConstraints = new Set(constraints.rows.map((row) => row.constraint_name));
  for (const constraint of contract.constraints) {
    if (!existingConstraints.has(constraint)) {
      mismatches.push({ category: "missing_constraint", object: constraint });
    }
  }

  const existingIndexes = new Set(indexes.rows.map((row) => row.indexname));
  for (const index of contract.indexes) {
    if (!existingIndexes.has(index)) {
      mismatches.push({ category: "missing_index", object: index });
    }
  }

  const existingTriggerEvents = new Map<string, Set<string>>();
  for (const row of triggers.rows) {
    const events = existingTriggerEvents.get(row.trigger_name) ?? new Set<string>();
    events.add(row.event_manipulation);
    existingTriggerEvents.set(row.trigger_name, events);
  }
  for (const [trigger, expectedEvents] of Object.entries(contract.triggers)) {
    const actualEvents = existingTriggerEvents.get(trigger) ?? new Set<string>();
    for (const event of expectedEvents) {
      if (!actualEvents.has(event)) {
        mismatches.push({
          category: "missing_trigger",
          object: trigger,
          expected: event,
        });
      }
    }
  }

  return mismatches;
}

export async function verifyClientOpsDatabase(db: Queryable): Promise<DatabaseReadinessResult> {
  const checkedAt = new Date().toISOString();
  const mismatches = await inspectContract(db, CLIENTOPS_SCHEMA_CONTRACT);
  const ledger = "public.clientops_schema_migrations";
  if (!mismatches.some(({ object }) => object.startsWith(ledger))) {
    const { rows } = await db.query<{ path: string }>(
      "select path from public.clientops_schema_migrations order by applied_at, path",
    );
    const registered = new Set<string>(CLIENTOPS_MIGRATION_PATHS);
    const known = rows.map(({ path }) => path).filter((path) => registered.has(path));
    const applied = new Set(known);
    for (const path of CLIENTOPS_MIGRATION_PATHS) {
      if (!applied.has(path)) mismatches.push({ category: "missing_migration", object: path });
    }
    if (known.length !== rows.length) {
      mismatches.push({
        category: "unknown_migration",
        object: ledger,
        actual: String(rows.length - known.length),
      });
    }
    if (known.some((path, index) => index > 0 && path <= known[index - 1])) {
      mismatches.push({ category: "migration_order_error", object: ledger });
    }
  }

  return mismatches.length === 0
    ? { ready: true, checkedAt, contractVersion: "2026-09-27" }
    : { ready: false, checkedAt, contractVersion: "2026-09-27", mismatches };
}
