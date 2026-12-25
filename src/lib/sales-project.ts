import type { SalesActionAmount } from "./sales-actions";

export type SalesProjectStage =
  | "brief_only"
  | "review_ready"
  | "review_expired"
  | "draft"
  | "pending_manager"
  | "approved"
  | "rejected"
  | "conversion_required"
  | "issuance_required"
  | "acceptance_required"
  | "accounting_review"
  | "ready_for_accounting"
  | "accounting_accepted"
  | "quotation_expired"
  | "reconciliation_required";

export type SalesProjectAction =
  | {
      kind: "open_review";
      label: string;
      url: string;
    }
  | {
      kind: "refresh_review";
      label: string;
    }
  | {
      kind: "navigate";
      label: string;
      url: string;
      audience: "you" | "accounting";
    };

export type SalesProjectEvent = {
  id: string;
  kind:
    | "brief_saved"
    | "draft_saved"
    | "submitted"
    | "approved"
    | "rejected"
    | "official_converted"
    | "quotation_issued"
    | "client_acceptance_verified"
    | "job_sheet_locked";
  label: string;
  at: string;
  receipt: string | null;
  detail?: string;
};

export type SalesProjectLastReceipt = {
  label: string;
  receipt: string;
  at: string;
};

export type SalesProjectView = {
  read_only: true;
  as_of: string;
  local_date: string;
  timezone: string;
  project: {
    id: string;
    company: string;
    title: string;
    created_at: string;
  };
  brief: {
    objective: string;
    deliverables: string;
    timeline: string;
    budget: string;
    kpis: string;
    next_step: string;
  };
  stage: SalesProjectStage;
  stage_label: string;
  next_owner: string;
  next_step: string;
  waiting: boolean;
  attention: boolean;
  amount: SalesActionAmount | null;
  reviewer: string | null;
  manager_notes: string | null;
  official_quote?: { number: string; issued_version: number | null };
  job_sheet?: { number: string; status: string };
  last_receipt: SalesProjectLastReceipt | null;
  timeline: SalesProjectEvent[];
  primary_action: SalesProjectAction | null;
};

export type SalesProjectListItem = {
  id: string;
  company: string;
  title: string;
  stage: SalesProjectStage;
  stage_label: string;
  next_owner: string;
  updated_at: string;
  amount: SalesActionAmount | null;
};

export type SalesProjectList = {
  read_only: true;
  as_of: string;
  local_date: string;
  timezone: string;
  items: SalesProjectListItem[];
  total: number;
  page: number;
  page_size: number;
  has_more: boolean;
};

export type AssignedQuotationReview = {
  id: string;
  company: string;
  title: string;
  currency: string;
  total: number;
  business_unit: string | null;
  status: "pending_manager" | "approved" | "rejected";
  submitted_at: string | null;
  submission_receipt: string | null;
  decision_at: string | null;
  decision_receipt: string | null;
  notes: string | null;
  review_url: string | null;
};

export type AssignedQuotationReviewQueue = {
  read_only: true;
  as_of: string;
  local_date: string;
  timezone: string;
  pending: AssignedQuotationReview[];
  decided: AssignedQuotationReview[];
  pending_total: number;
  decided_total: number;
  pending_page: number;
  pending_page_size: number;
  pending_has_more: boolean;
  decided_page: number;
  decided_page_size: number;
  decided_has_more: boolean;
};
