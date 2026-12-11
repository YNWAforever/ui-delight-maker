// src/lib/types.ts
// Canonical types matching the Neon schema in neon/migrations/.

import type { QuoteBusinessUnit } from "@/lib/quote-business-units";
import type { RelationshipSignalDraft } from "@/lib/relationship/types";

export type LeadStatus = "new" | "qualified" | "replied" | "quoted" | "approved" | "won" | "lost";
export type LeadSource = "website" | "whatsapp" | "email" | "linkedin" | "csv" | "event" | "manual";
export type LifecycleChannel = LeadSource;
export type QuoteStatus =
  | "draft"
  | "pending_approval"
  | "approved"
  | "sent"
  | "viewed"
  | "accepted"
  | "rejected"
  | "expired"
  | "revised";
export type QuoteVersionReason = "issued" | "revised" | "accepted" | "change_order";
export type PdfDocumentType = "quote" | "job_sheet";
export type JobSheetStatus =
  | "draft"
  | "accounting_review"
  | "accepted"
  | "change_required"
  | "cancelled";
export type JobSheetBillingType =
  | "deposit"
  | "progress"
  | "milestone"
  | "monthly"
  | "final"
  | "other";
export type JobSheetPortionStatus = "planned" | "entered_in_xero" | "cancelled";
export type TaskStatus = "open" | "in_progress" | "done";
export type TaskPriority = "low" | "medium" | "high";
export type ApprovalStatus = "pending" | "approved" | "rejected" | "escalated" | "superseded";
export type ApprovalType =
  | "quote_send"
  | "message_send"
  | "discount"
  | "qualification_review"
  | "campaign_send"
  | "forecast_review"
  | "cs_risk_review"
  | "agent_action"
  | "reply_draft_review";
export type AgentRunStatus = "running" | "completed" | "failed" | "waiting_approval";
export type UserRole =
  | "super_admin"
  | "admin"
  | "manager"
  | "sales"
  | "client_success"
  | "accounting"
  | "read_only";

export type PricingCategory = "AI transformation" | "CRM" | "KOC" | "campaign" | "data" | "custom";
export type AccountLifecycleStage =
  | "prospect"
  | "active_client"
  | "at_risk"
  | "churned"
  | "partner"
  | "vendor";
export type ContactLifecycleStage =
  | "subscriber"
  | "lead"
  | "marketing_qualified"
  | "sales_qualified"
  | "customer"
  | "evangelist"
  | "unsubscribed";
export type PreferredChannel = "email" | "phone" | "whatsapp" | "linkedin" | "event" | "unknown";
export type RelationshipRole =
  | "decision_maker"
  | "buyer"
  | "champion"
  | "daily_user"
  | "influencer"
  | "finance_procurement"
  | "blocker"
  | "agency_partner"
  | "event_attendee"
  | "other";
export type InfluenceLevel = "low" | "medium" | "high";
export type StakeholderSentiment = "positive" | "neutral" | "negative" | "unknown";
export type RelationshipStrength = "weak" | "developing" | "strong";
export type ConsentStatus = "unknown" | "opted_in" | "opted_out";
export type EngagementDirection = "inbound" | "outbound" | "internal";
export type CampaignType =
  | "campaign"
  | "webinar"
  | "workshop"
  | "activation"
  | "outbound"
  | "client_event";
export type CampaignStatus = "draft" | "planned" | "active" | "completed" | "archived";
export type AttendeeStatus = "attended" | "met" | "high_intent" | "unknown";
export type FollowUpStatus =
  | "not_started"
  | "task_created"
  | "in_progress"
  | "completed"
  | "dismissed";
export type ConversionOutcome = "none" | "lead" | "quote" | "engagement" | "client_activity";
export type AutomationTriggerType =
  | "manual"
  | "engagement_event"
  | "lead_created"
  | "deal_stage_changed"
  | "renewal_risk"
  | "schedule";
export type AutomationPlaybookStatus = "draft" | "active" | "paused" | "archived";
export type AutomationRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };
export type DealStage =
  | "new"
  | "discovery"
  | "qualified"
  | "proposal"
  | "negotiation"
  | "won"
  | "lost";
export type DealStatus = "open" | "won" | "lost";
export type ProjectStatus =
  | "not_started"
  | "onboarding"
  | "in_progress"
  | "blocked"
  | "completed"
  | "cancelled";
export type OnboardingStatus = "not_started" | "onboarding" | "live" | "stalled";
export type RenewalRisk = "low" | "medium" | "high";
export type TouchpointType =
  | "onboarding"
  | "check_in"
  | "qbr"
  | "renewal"
  | "support"
  | "expansion"
  | "other";
export type TouchpointSentiment = "positive" | "neutral" | "negative";

export interface Profile {
  id: string;
  email: string | null;
  name: string | null;
  role: UserRole;
  status: "invited" | "active" | "suspended" | "deactivated";
  avatar_url: string | null;
  job_title: string | null;
  phone: string | null;
  locale: string;
  timezone: string;
  primary_department_id: string | null;
  manager_profile_id: string | null;
  last_active_at: string | null;
  session_invalid_before: string | null;
  suspended_at: string | null;
  suspended_by: string | null;
  suspension_reason: string | null;
  deactivated_at: string | null;
  deactivated_by: string | null;
  deactivation_reason: string | null;
  availability_status: "available" | "limited" | "away";
  leave_starts_at: string | null;
  leave_ends_at: string | null;
  created_at: string;
}

export type QualificationNextAction =
  | "Schedule discovery call"
  | "Send intro deck"
  | "Request more info"
  | "Disqualify";

export interface QualificationData {
  urgency_score: number; // 0–10
  fit_score: number; // 0–10
  qualification_score: number; // 0–100
  service_interest: string[];
  budget_range: string; // Explicit evidenced currency/amount, or "unknown"; never an invented range.
  next_action: QualificationNextAction;
  reason: string; // max 120 chars
  confidence: number; // 0.0–1.0
  human_review_required: boolean;
}

export interface Lead {
  id: string;
  contact_id: string | null;
  account_id: string | null;
  source_campaign_id: string | null;
  campaign_member_id: string | null;
  company_name: string;
  contact_name: string | null;
  contact_email: string | null;
  contact_phone: string | null;
  source: LeadSource | null;
  status: LeadStatus;
  assigned_to: string | null;
  lead_score: number;
  qualification_data: QualificationData | null;
  enquiry_text: string | null;
  created_at: string;
  updated_at: string;
}

export interface QuoteLineItem {
  id: string;
  service: string;
  description: string;
  qty: number;
  unit_price: number;
}

export interface Quote {
  id: string;
  number: string | null;
  lead_id: string | null;
  client_id: string | null;
  contact_id: string | null;
  account_id: string | null;
  deal_id: string | null;
  status: QuoteStatus;
  quote_template_id: string | null;
  business_unit?: QuoteBusinessUnit | null;
  accepted_version_id: string | null;
  issued_version_id: string | null;
  document_sections: JsonValue;
  cover_text: string | null;
  assumptions: string | null;
  payment_terms: string | null;
  terms_and_conditions?: string | null;
  accepted_at: string | null;
  accepted_by: string | null;
  parent_quote_id: string | null;
  change_order_reason: string | null;
  total_value: number | null;
  currency: string;
  valid_until: string | null;
  line_items: QuoteLineItem[];
  pdf_url: string | null;
  created_by: string | null;
  approved_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface QuoteTemplate {
  id: string;
  name: string;
  description: string | null;
  active: boolean;
  default_cover_text: string | null;
  default_scope_sections: JsonValue;
  default_assumptions: string | null;
  default_payment_terms: string | null;
  business_unit?: QuoteBusinessUnit | null;
  default_terms_and_conditions?: string | null;
  default_validity_days: number;
  starter_line_items: JsonValue;
  default_pdf_template_id: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface PdfTemplate {
  id: string;
  name: string;
  document_type: PdfDocumentType;
  active: boolean;
  brand_settings: JsonValue;
  sections: JsonValue;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface QuoteLineItemRecord extends QuoteLineItem {
  quote_id: string;
  pricing_template_id: string | null;
  product_id: string | null;
  section_label: string | null;
  total: number;
  taxable: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface QuoteVersion {
  id: string;
  quote_id: string;
  version_number: number;
  reason: QuoteVersionReason;
  snapshot: JsonValue;
  pdf_template_id: string | null;
  pdf_url: string | null;
  created_by: string | null;
  created_at: string;
}

export interface JobSheet {
  id: string;
  number: string;
  job_number?: string | null;
  quote_id: string;
  accepted_quote_version_id: string;
  account_id: string | null;
  client_id: string | null;
  contact_id: string | null;
  sales_owner: string | null;
  accounting_owner: string | null;
  status: JobSheetStatus;
  accepted_scope_summary: string | null;
  po_number: string | null;
  no_po_reason: string | null;
  row_version: number;
  client_order_number: string | null;
  xero_customer_reference: string | null;
  accounting_notes: string | null;
  special_billing_instructions: string | null;
  total_amount: number;
  currency: string;
  accepted_at: string | null;
  accepted_by: string | null;
  locked_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface JobSheetPortion {
  id: string;
  job_sheet_id: string;
  name: string;
  source_quote_line_item_ids: string[];
  description: string | null;
  amount: number;
  currency: string;
  target_invoice_date: string | null;
  billing_type: JobSheetBillingType;
  status: JobSheetPortionStatus;
  row_version: number;
  xero_confirmed_at: string | null;
  xero_confirmed_by: string | null;
  xero_corrected_at: string | null;
  xero_corrected_by: string | null;
  xero_correction_reason: string | null;
  xero_invoice_number: string | null;
  xero_invoice_reference: string | null;
  xero_invoice_date: string | null;
  xero_notes: string | null;
  internal_note: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface JobSheetActivity {
  id: string;
  job_sheet_id: string;
  actor_id: string | null;
  action: string;
  note: string | null;
  diff_data: unknown;
  created_at: string;
}

export interface Client {
  id: string;
  account_id: string | null;
  primary_contact_id: string | null;
  company_name: string;
  industry: string | null;
  tier: "SME" | "mid-market" | "enterprise" | null;
  account_owner: string | null;
  health_score: number;
  onboarding_status: string;
  renewal_date: string | null;
  arr: number | null;
  created_at: string;
  updated_at: string;
}

export interface Task {
  id: string;
  title: string;
  description: string | null;
  assigned_to: string | null;
  lead_id: string | null;
  client_id: string | null;
  contact_id: string | null;
  account_id: string | null;
  deal_id: string | null;
  project_id: string | null;
  due_date: string | null;
  priority: TaskPriority;
  status: TaskStatus;
  created_by_agent: string | null;
  created_at: string;
}

export interface AgentRun {
  execution_metadata?: import("@/lib/workflows/provenance").AIExecutionProvenance | null;
  id: string;
  agent_name: string;
  /**
   * Which workflow produced the run, and what it ran against. Both are `not null` in
   * `agent_runs` and are returned by every `select *` in the repository, but they were absent
   * from this interface — which is why the writeback that does correlate a callback to its
   * subject had to re-cast the row inline to reach them.
   */
  workflow_type: string;
  subject_type: string;
  subject_id: string;
  trigger_type: string | null;
  input_data: unknown;
  output_data: unknown;
  output_summary: string | null;
  status: AgentRunStatus;
  duration_ms: number | null;
  tokens_used: number | null;
  usage_data?: {
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    cost: number | null;
    currency: string | null;
    source: string | null;
  } | null;
  idempotency_key?: string | null;
  policy_version_id?: string | null;
  model_used: string | null;
  confidence_score: number | null;
  human_review_required: boolean;
  outcome_code?: string | null;
  attempt_id?: string;
  retry_of?: string | null;
  recovery_reason?: string | null;
  recovered_by?: string | null;
  recovered_at?: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentToolCall {
  id: string;
  /** Null for MCP calls made outside an agent run; linked to `mcp_tool_calls` instead. */
  agent_run_id: string | null;
  tool_name: string;
  /** Deliberately unused: tool arguments are represented by `args_digest`/`args_keys`. */
  input_params: unknown;
  output_result: unknown;
  success: boolean | null;
  error_message: string | null;
  called_at: string;
  mcp_tool_call_id?: string | null;
  duration_ms?: number | null;
  status?: "ok" | "error" | null;
  error_code?: string | null;
  args_digest?: string | null;
  args_keys?: string[] | null;
  target_ids?: string[] | null;
  source?: "mcp" | "governed_ai" | "n8n_dispatch" | "n8n_writeback" | null;
}

export interface HumanApproval {
  id: string;
  agent_run_id: string | null;
  approval_type: ApprovalType | null;
  requested_by: string | null;
  /** Server-recorded proposer for `agent_action` rows; null/nullable for every other type. */
  requested_by_profile_id?: string | null;
  assigned_to: string | null;
  status: ApprovalStatus;
  row_version: number;
  superseded_by: string | null;
  recovery_outcome_code?: string | null;
  recovery_reason?: string | null;
  context_data: unknown;
  context_summary: string | null;
  reviewer_notes: string | null;
  decided_at: string | null;
  created_at: string;
  /** Set once by the scheduled SLA writer; the approval status itself stays `pending`. */
  sla_escalated_at?: string | null;
}

export interface ActivityLog {
  id: string;
  actor_type: "agent" | "user" | null;
  actor_id: string | null;
  actor_name: string | null;
  action: string;
  object_type: string | null;
  object_id: string | null;
  diff_data: unknown;
  created_at: string;
}

export interface PricingTemplate {
  id: string;
  service: string;
  description: string | null;
  category: PricingCategory | null;
  unit_price: number | null;
  currency: string;
  active: boolean;
  product_id: string | null;
}

export interface DashboardStats {
  openLeads: number;
  pendingQuoteValue: number;
  pendingApprovals: number;
  runs24h: number;
  openPipeline: number;
  weightedForecast: number;
  campaignSourcedRevenue: number;
  averageAccountHealth: number;
  renewalsDue30: number;
  highRiskAccounts: number;
}

export interface Account {
  id: string;
  name: string;
  client_code?: string | null;
  website?: string | null;
  domain: string | null;
  industry: string | null;
  region?: string | null;
  tier: "SME" | "mid-market" | "enterprise" | null;
  account_owner: string | null;
  lifecycle_stage: AccountLifecycleStage;
  cs_owner?: string | null;
  source?: string | null;
  tags?: string[];
  notes?: string | null;
  relationship_health?: number;
  last_activity_at?: string | null;
  next_action?: string | null;
  /*
   * `health_score`, `renewal_date` and `arr` used to be declared here too. No column on
   * `accounts` backs any of them in neon/migrations/ and no query selects them, so they were
   * always `undefined` at runtime while the type promised a number — which is how the company
   * workspace came to render "Account ARR: HKD 0" for every company. Those figures live on the
   * account's clients; read them from there.
   */
  created_at: string;
  updated_at: string;
}

export type WorkspaceObject = "account" | "relationship";

export type WorkspaceViewConfig = {
  filters: Partial<Pick<Account, "lifecycle_stage" | "account_owner" | "cs_owner">>;
  columns: Array<
    "name" | "lifecycle_stage" | "relationship_health" | "last_activity_at" | "next_action"
  >;
  sort: {
    field: "last_activity_at" | "name" | "relationship_health";
    direction: "asc" | "desc";
  };
};

export type WorkspaceView = {
  id: string;
  profile_id: string;
  object_type: WorkspaceObject;
  name: string;
  config: WorkspaceViewConfig;
  is_default: boolean;
  created_at: string;
  updated_at: string;
};

export type WorkspaceFavorite = {
  id: string;
  profile_id: string;
  kind: "view" | "account" | "search";
  label: string;
  href: string;
  view_id: string | null;
  account_id: string | null;
  created_at: string;
};

export interface AccountContact {
  id: string;
  account_id: string;
  name: string;
  title: string | null;
  department: string | null;
  email: string | null;
  phone: string | null;
  whatsapp: string | null;
  linkedin_url: string | null;
  preferred_channel: PreferredChannel | null;
  relationship_role: RelationshipRole;
  influence_level: InfluenceLevel;
  sentiment: StakeholderSentiment;
  relationship_strength: RelationshipStrength;
  is_primary: boolean;
  active: boolean;
  notes: string | null;
  last_contacted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Contact {
  id: string;
  account_id: string | null;
  name?: string | null;
  first_name: string | null;
  last_name: string | null;
  full_name: string | null;
  email: string | null;
  phone: string | null;
  department?: string | null;
  whatsapp?: string | null;
  linkedin_url?: string | null;
  title: string | null;
  owner: string | null;
  lifecycle_stage: ContactLifecycleStage;
  source: LifecycleChannel | null;
  consent_status: ConsentStatus;
  preferred_channel?: PreferredChannel | null;
  relationship_role?: RelationshipRole;
  influence_level?: InfluenceLevel;
  sentiment?: StakeholderSentiment;
  relationship_strength?: RelationshipStrength;
  is_primary?: boolean;
  active?: boolean;
  notes?: string | null;
  last_contacted_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ChannelIdentity {
  id: string;
  contact_id: string | null;
  account_id: string | null;
  channel: LifecycleChannel;
  external_id: string | null;
  handle: string | null;
  is_primary: boolean;
  last_seen_at: string | null;
  metadata: JsonValue;
  created_at: string;
}

export interface Campaign {
  id: string;
  name: string;
  type: CampaignType;
  status: CampaignStatus;
  objective: string | null;
  // No channel/audience_filter/scheduled_at: no migration creates those columns, so they
  // could never be populated. Declaring them invited SQL that selected them, which broke
  // /campaigns/$id. Campaign timing lives on starts_at/ends_at.
  owner: string | null;
  starts_at?: string | null;
  ends_at?: string | null;
  notes?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CampaignMember {
  id: string;
  campaign_id: string;
  contact_id: string | null;
  account_id: string | null;
  raw_company_name?: string | null;
  raw_contact_name?: string | null;
  raw_email?: string | null;
  raw_phone?: string | null;
  attendee_status: AttendeeStatus;
  interests?: string[];
  follow_up_owner?: string | null;
  follow_up_status: FollowUpStatus;
  conversion_outcome?: ConversionOutcome;
  notes?: string | null;
  created_at: string;
  updated_at?: string;
  // Legacy compatibility fields retained until data-access layers move to the new schema.
  status?: AttendeeStatus;
  joined_at?: string;
  last_event_at?: string | null;
  metadata?: JsonValue;
}

export interface EngagementEvent {
  id: string;
  contact_id: string | null;
  account_id: string | null;
  campaign_id: string | null;
  campaign_member_id: string | null;
  deal_id: string | null;
  project_id: string | null;
  channel: LifecycleChannel;
  direction: EngagementDirection;
  event_type: string;
  subject: string | null;
  body_preview: string | null;
  occurred_at: string;
  created_by: string | null;
  created_by_agent: string | null;
  metadata: JsonValue;
  created_at: string;
}

export interface AutomationPlaybook {
  id: string;
  name: string;
  description: string | null;
  trigger_type: AutomationTriggerType;
  status: AutomationPlaybookStatus;
  steps: unknown;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface AutomationRun {
  id: string;
  playbook_id: string | null;
  contact_id: string | null;
  account_id: string | null;
  deal_id: string | null;
  project_id: string | null;
  trigger_event_id: string | null;
  status: AutomationRunStatus;
  context_data: unknown;
  output_data: unknown;
  error_message: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

export interface Deal {
  id: string;
  account_id: string | null;
  contact_id: string | null;
  lead_id: string | null;
  quote_id: string | null;
  source_campaign_id: string | null;
  name: string;
  stage: DealStage;
  status: DealStatus;
  probability: number;
  value: number | null;
  currency: string;
  expected_close_date: string | null;
  owner: string | null;
  created_at: string;
  updated_at: string;
}

export interface Project {
  id: string;
  account_id: string | null;
  contact_id: string | null;
  deal_id: string | null;
  quote_id: string | null;
  name: string;
  status: ProjectStatus;
  start_date: string | null;
  target_end_date: string | null;
  owner: string | null;
  value: number | null;
  currency: string;
  created_at: string;
  updated_at: string;
}

export interface CustomerSuccessProfile {
  id: string;
  account_id: string;
  primary_contact_id: string | null;
  project_id: string | null;
  cs_owner: string | null;
  health_score: number;
  onboarding_status: OnboardingStatus;
  renewal_date: string | null;
  renewal_risk: RenewalRisk;
  next_best_action: string | null;
  expansion_signal: string | null;
  last_touch_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SuccessTouchpoint {
  id: string;
  account_id: string;
  contact_id: string | null;
  project_id: string | null;
  touchpoint_type: TouchpointType;
  sentiment: TouchpointSentiment;
  notes: string | null;
  occurred_at: string;
  created_by: string | null;
  created_at: string;
}

export type ProductCategory = PricingCategory;
export type ProductBillingType = "retainer" | "one_off" | "usage";
export type EngagementBillingPeriod = "monthly" | "quarterly" | "annual" | "one_off";
export type EngagementStatus = "active" | "paused" | "ended";
export type TouchpointNewType =
  | "check_in"
  | "qbr"
  | "meeting"
  | "call"
  | "whatsapp"
  | "email"
  | "note";
export type TouchpointNewSentiment = "positive" | "neutral" | "negative";
export type NotificationType =
  | "renewal_window"
  | "risk_change"
  | "stale_touchpoint"
  | "approval_pending"
  | "approval_escalated";
export type RenewalWindowBucket = "overdue" | "30" | "60" | "90" | "later";

export interface Product {
  id: string;
  name: string;
  description: string | null;
  category: ProductCategory | null;
  billing_type: ProductBillingType;
  default_term_months: number | null;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface ClientContact {
  id: string;
  client_id: string;
  name: string;
  title: string | null;
  email: string | null;
  phone: string | null;
  is_primary: boolean;
  created_at: string;
  updated_at: string;
}

export interface Engagement {
  /** Optional display metadata from a product join; not an engagement column. */
  product_name?: string | null;
  id: string;
  client_id: string;
  product_id: string;
  owner: string | null;
  value: number | null;
  billing_period: EngagementBillingPeriod;
  start_date: string;
  renewal_date: string | null;
  status: EngagementStatus;
  health_score: number;
  renewal_risk: RenewalRisk;
  risk_reasoning: string | null;
  next_action: string | null;
  last_touch_at: string | null;
  end_reason: string | null;
  lead_id: string | null;
  quote_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface TouchpointRecord {
  id: string;
  client_id: string;
  engagement_id: string | null;
  contact_id: string | null;
  type: TouchpointNewType;
  sentiment: TouchpointNewSentiment;
  notes: string | null;
  occurred_at: string;
  logged_by: string | null;
  created_by_agent: string | null;
  created_at: string;
}

export interface NotificationRecord {
  id: string;
  user_id: string;
  type: NotificationType;
  title: string;
  body: string | null;
  object_type: string | null;
  object_id: string | null;
  dedupe_key: string | null;
  read_at: string | null;
  created_at: string;
}

export interface RelationshipSignal extends RelationshipSignalDraft {
  id: string;
  dismissed_at: string | null;
  dismissed_by: string | null;
  dismissal_reason: string | null;
  created_at: string;
  updated_at: string;
}

/** One renewal as the renewals read model returns it: an engagement projection plus names. */
export type RenewalReadRow = Pick<
  Engagement,
  | "id"
  | "client_id"
  | "product_id"
  | "owner"
  | "value"
  | "billing_period"
  | "start_date"
  | "renewal_date"
  | "status"
  | "health_score"
  | "renewal_risk"
  | "risk_reasoning"
  | "next_action"
  | "last_touch_at"
> & {
  client_company_name: string;
  client_tier: string | null;
  product_name: string;
};
