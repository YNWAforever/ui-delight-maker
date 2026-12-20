import { randomUUID } from "node:crypto";
import {
  boundReviewGuard,
  replacementReviewId,
  reviewHistory,
  reviewStillLive,
  reviewGuardDecision,
  type ReviewRequest,
} from "./review-guard.server";
import { previewKey } from "./draft-preview.server";
import { clientSessionStepKey } from "@/server/native-ops/client-session-continuation.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import { AdminError } from "@/lib/admin/errors";
import { OperationError } from "@/lib/operations/errors";
import { scopeSchema, type Scope } from "@/lib/sales-scope";
import { briefingDay, localDay } from "@/lib/sales-briefing";
import type { Profile, QuoteStatus } from "@/lib/types";
import {
  loadProfileAuthorizations,
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { leadConfig, leadConsent, leadPermission } from "@/server/mcp/lead-draft-access.server";
import { draftAccess } from "./lead-draft.server";
import { quotationEnabled } from "./quotation-draft.server";
import {
  GUIDED_DECISION_SCOPE,
  guidedManagerReviewUrl,
  guidedQuoteDecisionEnabled,
  guidedReviewers,
  guidedManagerLinks,
  managerReadiness,
  reviewerCanAccessDecision,
} from "./guided-quote-decision.server";
import { guidedQuoteSubject, guidedQuoteSubjects } from "./guided-quote-subject.server";
import { issuedEvidence } from "./guided-issuance-status.server";
import { guidedIssueEnabled, visibleGuidedIssue } from "./guided-quotation-issue.server";
import { followthroughEnabled, followthroughStatus } from "./guided-quotation-followthrough.server";
import { requestQuoteApprovalInTransaction } from "./quote-lifecycle.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import {
  promotionOpportunityChangedSql,
  promotionOpportunityCurrent,
  salesDigestSql,
} from "./sales-guard.server";

export const GUIDED_APPROVAL_REQUEST_SCOPE = "quote.guided_approval_request";

export type GuidedApprovalLine = {
  service: string;
  description: string;
  quantity: number;
  standard: number | null;
  gross: number;
  discount: number;
  net: number;
  total: number;
  exception: boolean;
  reason: string;
};

export type GuidedApprovalSummary = {
  quoteId: string;
  quoteNumber: string;
  company: string;
  businessUnit: string;
  briefTitle: string;
  briefVersion: number;
  currency: string;
  total: number;
  validUntil: string | null;
  reviewer: { id: string; name: string };
  pricing: GuidedApprovalLine[];
  budget: number | null;
  budgetVariance: number | null;
  scope: {
    objective: string;
    audience: string;
    timeline: string;
    kpi: string;
    dependencies: string;
    exclusions: string;
  };
};

export type GuidedApprovalReceipt = {
  reviewId: string;
  approvalId: string;
  receiptId: string;
  quoteId: string;
  quoteNumber: string;
  ownerId: string;
  reviewerId: string;
  reviewerName: string;
  currency: string;
  total: number;
  briefVersion: number;
  digest: string;
  confirmedAt: string;
};

export type GuidedApprovalReviewView = {
  reviewId: string;
  state: "pending" | "confirmed" | "expired" | "cancelled" | "superseded";
  expiresAt: string;
  digest: string;
  reviewerId: string;
  summary: GuidedApprovalSummary;
  receipt: GuidedApprovalReceipt | null;
  current: {
    quoteStatus: string;
    approvalStatus: "none" | "pending" | "approved" | "rejected";
    approvalId?: string;
    managerUrl?: string;
    decisionReceiptId?: string;
    reviewerNotes?: string;
    issued?: boolean;
    currentIssued?: boolean;
    sendRecorded?: boolean;
  };
};

export type GuidedApprovalReviewBinding = {
  reviewId: string;
  state: GuidedApprovalReviewView["state"];
  digest: string;
  reviewerId: string;
};

export type GuidedApprovalReviewResult =
  | { state: "review"; review: GuidedApprovalReviewView }
  | {
      state: "blocked";
      reason:
        | "flag_disabled"
        | "not_guided"
        | "not_ready"
        | "no_reviewer"
        | "existing_approval"
        | "quote_changed"
        | "reviewer_unavailable"
        | "review_expired"
        | "review_unavailable"
        | "conflict";
      message: string;
      approvalId?: string;
    };

type Blocked = Extract<GuidedApprovalReviewResult, { state: "blocked" }>;
type Access = {
  c: NonNullable<ReturnType<typeof leadConfig>>;
  binding: string;
  auth: RequestAuthorization;
};
type QuoteRow = {
  id: string;
  number: string | null;
  status: string;
  created_by: string | null;
  sales_brief_id: string | null;
  lead_id: string | null;
  client_id: string | null;
  account_id: string | null;
  deal_id: string | null;
  business_unit: string | null;
  quote_template_id: string | null;
  valid_until: string | null;
  currency: string;
  total_value: string | number | null;
  approved_by: string | null;
  issued_version_id: string | null;
  accepted_version_id: string | null;
};
type BriefRow = {
  id: string;
  created_by: string;
  version: number;
  issued_quote_id: string | null;
  accepted_quote_id: string | null;
};
type ReviewRow = {
  id: string;
  owner_id: string;
  quote_id: string;
  reviewer_id: string;
  brief_version: number;
  snapshot_digest: string;
  state: "pending" | "confirmed" | "cancelled" | "superseded";
  created_at: Date | string;
  expires_at: Date | string;
  confirmed_at: Date | string | null;
  approval_id: string | null;
  receipt_id: string | null;
  expired: boolean;
};
type ApprovalRow = {
  id: string;
  status: string;
  requested_by: string | null;
  assigned_to: string | null;
  reviewer_notes: string | null;
  context_data: unknown;
};
type SnapshotRow = {
  quote_status: string;
  quote_number: string | null;
  business_unit: string | null;
  valid_until: string | null;
  valid_today: boolean;
  currency: string;
  total_value: string | number | null;
  sales_brief_id: string | null;
  review_brief_id: string | null;
  review_brief_version: number | null;
  pricing: unknown;
  stored_digest: string | null;
  replaces_id: string | null;
  current_brief_version: number | null;
  issued_quote_id: string | null;
  accepted_quote_id: string | null;
  brief_owner: string | null;
  scope: unknown;
  scope_customer: string | null;
  company: string | null;
  template_id: string | null;
  template_active: boolean | null;
  template_business_unit: string | null;
};
type Evidence = {
  digest: string;
  reviewer: { id: string; name: string };
  summary: GuidedApprovalSummary;
};
type EvidenceResult = ({ ok: true } & Evidence) | ({ ok: false } & Blocked);

const QUOTE_COLUMNS = `q.id,q.number,q.status,q.created_by,q.sales_brief_id,
  q.lead_id,q.client_id,q.account_id,q.deal_id,q.business_unit,q.quote_template_id,
  q.valid_until::text,q.currency,q.total_value,q.approved_by,q.issued_version_id,
  q.accepted_version_id`;
const REVIEW_COLUMNS = `r.id,r.owner_id,r.quote_id,r.reviewer_id,r.brief_version,
  r.snapshot_digest,r.state,r.created_at,r.expires_at,r.confirmed_at,r.approval_id,
  r.receipt_id,(r.expires_at <= clock_timestamp()) expired`;

class ApprovalBlocked extends Error {
  constructor(readonly result: Blocked) {
    super(result.message);
    this.name = "ApprovalBlocked";
  }
}

function blocked(reason: Blocked["reason"], message: string, approvalId?: string): Blocked {
  return {
    state: "blocked",
    reason,
    message,
    ...(approvalId ? { approvalId } : {}),
  };
}

const flagDisabled = () => blocked("flag_disabled", "Guided approval submission is disabled.");
const unavailable = () =>
  blocked(
    "review_unavailable",
    "This approval review is unavailable. Check the quotation and your current access.",
  );
const quoteChanged = () =>
  blocked(
    "quote_changed",
    "The quotation or its ownership changed after this review was prepared. Prepare a fresh review.",
  );
const reviewerUnavailable = () =>
  blocked(
    "reviewer_unavailable",
    "The assigned reviewer changed or is unavailable. Prepare a fresh review.",
  );

export function guidedApprovalSubmissionEnabled(): boolean {
  const reviewer = process.env.CLIENTOPS_GUIDED_QUOTE_REVIEWER?.trim();
  const signer = process.env.CLIENTOPS_GUIDED_QUOTE_SIGNER?.trim();
  return (
    guidedQuoteDecisionEnabled() &&
    !!leadConfig() &&
    process.env.CLIENTOPS_GUIDED_APPROVAL_SUBMISSION === "true" &&
    !!reviewer &&
    !!signer &&
    /^[a-f0-9]{64}$/.test(signer)
  );
}

function isDenied(error: unknown): error is AdminError {
  return (
    error instanceof AdminError && (error.code === "FORBIDDEN" || error.code === "OUTSIDE_SCOPE")
  );
}

function iso(value: Date | string): string {
  let parsed: number;
  try {
    parsed = Date.parse(value instanceof Date ? value.toISOString() : value);
  } catch {
    parsed = Number.NaN;
  }
  if (!Number.isFinite(parsed)) {
    throw new AdminError("CONFLICT", "Approval timestamp is unavailable");
  }
  return new Date(parsed).toISOString();
}

async function readOnlyAccess(owner: string, db: Queryable, reviewerIds: readonly string[] = []) {
  const c = leadConfig();
  if (!c || c.owner !== owner) return null;
  let binding: string | null;
  try {
    binding = await leadConsent(owner, db, false);
  } catch (error) {
    if (isDenied(error)) return null;
    throw error;
  }
  if (!binding) return null;
  const authorizations = await loadProfileAuthorizations(db, [owner, ...reviewerIds]);
  const auth = authorizations.get(owner);
  if (!auth || auth.actor.role !== "sales" || auth.actor.status !== "active") return null;
  try {
    leadPermission(auth);
  } catch (error) {
    if (isDenied(error)) return null;
    throw error;
  }
  return { c, binding, auth, authorizations };
}

async function writeAccess(owner: string, db: Queryable): Promise<Access | null> {
  try {
    const access = await draftAccess(owner, db);
    return { c: access.c, binding: access.binding, auth: access.auth };
  } catch (error) {
    if (isDenied(error)) return null;
    throw error;
  }
}

function capabilityAllowed(
  auth: RequestAuthorization,
  capability: Parameters<typeof requireResolvedCapability>[1],
  target: Parameters<typeof requireResolvedCapability>[2],
): boolean {
  try {
    requireResolvedCapability(auth, capability, target);
    return true;
  } catch (error) {
    if (isDenied(error)) return false;
    throw error;
  }
}

function quoteReadAllowed(
  auth: RequestAuthorization,
  owner: string,
  quote: Pick<QuoteRow, "id">,
): boolean {
  return (
    capabilityAllowed(auth, "quotes.view", {
      resourceType: "quote",
      resourceId: quote.id,
      ownerProfileId: owner,
    }) && capabilityAllowed(auth, "approvals.view", { ownerProfileId: owner })
  );
}

export function quoteRequestAllowed(
  auth: RequestAuthorization,
  owner: string,
  quote: Pick<QuoteRow, "id">,
): boolean {
  return capabilityAllowed(auth, "quotes.request_approval", {
    resourceType: "quote",
    resourceId: quote.id,
    ownerProfileId: owner,
  });
}

function briefReadAllowed(auth: RequestAuthorization, owner: string, briefId: string): boolean {
  return capabilityAllowed(auth, "quotes.view", {
    resourceType: "sales_brief",
    resourceId: briefId,
    ownerProfileId: owner,
  });
}

export function approvalViewAllowed(
  auth: RequestAuthorization,
  approval: { id: string; assigned_to: string | null },
): boolean {
  return capabilityAllowed(auth, "approvals.view", {
    resourceType: "human_approval",
    resourceId: approval.id,
    ...(approval.assigned_to ? { ownerProfileId: approval.assigned_to } : {}),
  });
}

async function loadQuote(db: Queryable, quoteId: string, lock: boolean): Promise<QuoteRow | null> {
  return queryOne<QuoteRow>(
    `select ${QUOTE_COLUMNS} from quotes q where q.id=$1${lock ? " for update of q" : ""}`,
    [quoteId],
    db,
  );
}

async function loadBrief(db: Queryable, briefId: string, lock: boolean): Promise<BriefRow | null> {
  return queryOne<BriefRow>(
    `select id,created_by,version,issued_quote_id,accepted_quote_id
       from sales_briefs where id=$1${lock ? " for update" : ""}`,
    [briefId],
    db,
  );
}

async function approvalById(db: Queryable, approvalId: string): Promise<ApprovalRow | null> {
  return queryOne<ApprovalRow>(
    `select id,status,requested_by,assigned_to,reviewer_notes,context_data
       from human_approvals where id=$1`,
    [approvalId],
    db,
  );
}

async function latestApprovalForQuote(db: Queryable, quoteId: string): Promise<ApprovalRow | null> {
  return queryOne<ApprovalRow>(
    `select id,status,requested_by,assigned_to,reviewer_notes,context_data
       from human_approvals
      where approval_type='quote_send' and context_data->>'quote_id'=$1
      order by created_at desc,id desc limit 1`,
    [quoteId],
    db,
  );
}

async function renewalOwnership(db: Queryable, owner: string, ids: readonly string[]) {
  const { rows } = await db.query<{ id: string; active: boolean }>(
    `select q.id, renewal.active from quotes q
      join lateral (select d.owner_id,
       (d.owner_id=$2 and e.owner=d.owner_id and e.client_id=d.client_id
        and c.account_owner=d.owner_id
        and c.account_id=d.account_id and a.account_owner=d.owner_id
        and q.client_id=d.client_id and q.created_by=d.owner_id) active
     from sales_renewal_drafts d
     join engagements e on e.id=d.engagement_id
     join clients c on c.id=d.client_id
     join accounts a on a.id=d.account_id
     where d.quote_id=q.id or d.brief_id=q.sales_brief_id
     limit 1) renewal on true
      where q.id=any($1::uuid[]) and q.client_id is not null and q.created_by=$2`,
    [ids, owner],
  );
  return new Set(rows.filter((row) => !row.active).map((row) => row.id));
}

async function lockOwnershipRows(db: Queryable, quote: QuoteRow): Promise<void> {
  if (quote.lead_id) {
    await db.query("select id from leads where id=$1 for share", [quote.lead_id]);
  }
  if (!quote.client_id) return;
  const client = await queryOne<{ account_id: string | null }>(
    "select account_id from clients where id=$1 for share",
    [quote.client_id],
    db,
  );
  if (client?.account_id) {
    await db.query("select id from accounts where id=$1 for share", [client.account_id]);
  }
  const renewal = await queryOne<{
    id: string;
    engagement_id: string;
    client_id: string;
    account_id: string;
    deal_id: string | null;
  }>(
    `select id,engagement_id,client_id,account_id,deal_id
       from sales_renewal_drafts
      where quote_id=$1 or brief_id=$2
      order by id limit 1
      for share`,
    [quote.id, quote.sales_brief_id],
    db,
  );
  if (!renewal) return;
  await db.query("select id from engagements where id=$1 for share", [renewal.engagement_id]);
  await db.query("select id from accounts where id=$1 for share", [renewal.account_id]);
  await db.query("select id from clients where id=$1 for share", [renewal.client_id]);
  if (renewal.deal_id)
    await db.query("select id from deals where id=$1 for share", [renewal.deal_id]);
}

async function guidedApprovalReviewer(db: Queryable, owner: string, quoteId: string) {
  return (await guidedReviewers(db, owner, [quoteId])).guided.get(quoteId) ?? null;
}

async function currentQuoteSubject(
  db: Queryable,
  owner: string,
  auth: RequestAuthorization,
  quote: QuoteRow,
) {
  if (!quote.created_by || quote.created_by !== owner) return null;
  const subject = await guidedQuoteSubject(db, auth, quote);
  if (!subject) return null;
  if (quote.client_id && (await renewalOwnership(db, owner, [quote.id])).has(quote.id)) return null;
  return subject;
}

type ApprovalSnapshot = SnapshotRow &
  QuoteRow & {
    current_digest: string | null;
    existing_approval: string | null;
    opportunity_changed: boolean;
    promotion_changed: boolean;
    has_review?: boolean;
    exact_review?: ReviewRow | null;
  };

async function approvalSnapshots(
  db: Queryable,
  owner: string,
  selector: readonly string[] | string,
  lockPromotion = false,
) {
  const exact = typeof selector === "string";
  const exactColumns = exact
    ? `exists(select 1 from guided_quote_approval_reviews r where r.owner_id=$2 and r.quote_id=q.id) has_review,
    (select to_jsonb(chosen) from (
      select ${REVIEW_COLUMNS} from guided_quote_approval_reviews r
      where r.owner_id=$2 and r.quote_id=q.id
        and (r.state='confirmed' or (r.state='pending' and r.expires_at>clock_timestamp()))
      order by (r.state='confirmed') desc,r.created_at desc,r.id desc limit 1
    ) chosen) exact_review,`
    : "";
  const { rows } = await db.query<ApprovalSnapshot>(
    `select ${QUOTE_COLUMNS},${exactColumns} q.status quote_status,q.number quote_number,
       ${promotionOpportunityChangedSql(lockPromotion)} promotion_changed,
       case when v.brief_id is not null then ${salesDigestSql} end current_digest,
       (select id from human_approvals where approval_type='quote_send' and context_data->>'quote_id'=q.id::text
          order by created_at desc,id desc limit 1) existing_approval,
       exists(select 1 from (select (
          deal.owner=$2 and deal.account_id=d.account_id and deal.status='open'
          and deal.stage='proposal' and deal.renewal_engagement_id=d.engagement_id
          and deal.currency=q.currency and d.proposal->>'currency'=q.currency
          and deal.quote_id=coalesce(b.issued_quote_id,d.quote_id)
          and exists(
            select 1 from quotes linked
            where linked.id=deal.quote_id and linked.created_by=$2
              and linked.sales_brief_id=q.sales_brief_id
              and linked.currency=q.currency and linked.total_value=deal.value
          )
          and d.owner_id=$2 and d.client_id=q.client_id
          and (q.deal_id is null or q.deal_id=d.deal_id)
          and (q.account_id is null or q.account_id=d.account_id)
        ) ready
        from sales_renewal_drafts d
        join sales_briefs b on b.id=d.brief_id
        join deals deal on deal.id=d.deal_id
        where d.brief_id=q.sales_brief_id and d.owner_id=$2 and d.client_id=q.client_id
        order by d.id limit 1) opportunity where ready is not true) opportunity_changed,
       coalesce(q.valid_until >= ((clock_timestamp() at time zone 'Asia/Singapore')::date),false) valid_today,
       r.brief_id review_brief_id,r.brief_version review_brief_version,r.pricing,
       r.digest stored_digest,r.replaces_id,
       b.version current_brief_version,b.issued_quote_id,b.accepted_quote_id,
       b.created_by brief_owner,v.scope-'customer_name' scope,
       v.scope->>'customer_name' scope_customer,
       coalesce(l.company_name,c.company_name) company,
       t.id template_id,t.active template_active,t.business_unit template_business_unit
     from quotes q
     left join sales_briefs b on b.id=q.sales_brief_id
     left join sales_quote_reviews r on r.quote_id=q.id and r.brief_id=q.sales_brief_id
     left join sales_brief_versions v on v.brief_id=r.brief_id and v.version=r.brief_version
     left join leads l on l.id=q.lead_id and q.client_id is null
     left join clients c on c.id=q.client_id and q.lead_id is null
     left join quote_templates t on t.id=q.quote_template_id
     where q.created_by=$2 and ${exact ? "q.number=$1 limit 2" : "q.id=any($1::uuid[])"}`,
    [selector, owner],
  );
  return rows;
}

function publicScope(scope: Scope): GuidedApprovalSummary["scope"] {
  return {
    objective: scope.objective,
    audience: scope.audience,
    timeline: scope.timeline,
    kpi: scope.kpi,
    dependencies: scope.dependencies,
    exclusions: scope.exclusions,
  };
}

function finiteNumber(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number.NaN;
  return Number.isFinite(number) ? number : null;
}

function approvalLines(value: unknown): GuidedApprovalLine[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const lines: GuidedApprovalLine[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    const standard =
      row.standard === null
        ? null
        : typeof row.standard === "number" && Number.isFinite(row.standard)
          ? row.standard
          : null;
    if (
      typeof row.service !== "string" ||
      typeof row.description !== "string" ||
      !Number.isInteger(row.quantity) ||
      Number(row.quantity) <= 0 ||
      (row.standard !== null && standard === null) ||
      finiteNumber(row.gross) === null ||
      finiteNumber(row.discount) === null ||
      finiteNumber(row.net) === null ||
      finiteNumber(row.total) === null ||
      typeof row.exception !== "boolean" ||
      typeof row.reason !== "string"
    )
      return null;
    lines.push({
      service: row.service,
      description: row.description,
      quantity: Number(row.quantity),
      standard,
      gross: Number(row.gross),
      discount: Number(row.discount),
      net: Number(row.net),
      total: Number(row.total),
      exception: row.exception,
      reason: row.reason,
    });
  }
  return lines;
}

function summaryResult(value: unknown): GuidedApprovalSummary | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const labels = ["quoteId", "quoteNumber", "company", "businessUnit", "briefTitle", "currency"];
  for (const label of labels)
    if (typeof row[label] !== "string" || !String(row[label]).trim()) return null;
  const total = finiteNumber(row.total);
  if (
    total === null ||
    total < 0 ||
    !Number.isInteger(row.briefVersion) ||
    Number(row.briefVersion) <= 0 ||
    (row.validUntil !== null && typeof row.validUntil !== "string")
  )
    return null;
  const reviewer =
    row.reviewer && typeof row.reviewer === "object" && !Array.isArray(row.reviewer)
      ? (row.reviewer as Record<string, unknown>)
      : null;
  if (
    !reviewer ||
    typeof reviewer.id !== "string" ||
    !reviewer.id.trim() ||
    typeof reviewer.name !== "string" ||
    !reviewer.name.trim()
  )
    return null;
  const pricing = approvalLines(row.pricing);
  if (!pricing) return null;
  const budget = row.budget === null ? null : finiteNumber(row.budget);
  const budgetVariance = row.budgetVariance === null ? null : finiteNumber(row.budgetVariance);
  if (
    (row.budget !== null && budget === null) ||
    (budget === null && budgetVariance !== null) ||
    (budget !== null && budgetVariance === null)
  )
    return null;
  const rawScope =
    row.scope && typeof row.scope === "object" && !Array.isArray(row.scope)
      ? (row.scope as Record<string, unknown>)
      : null;
  if (!rawScope) return null;
  const scopeKeys = [
    "objective",
    "audience",
    "timeline",
    "kpi",
    "dependencies",
    "exclusions",
  ] as const;
  for (const key of scopeKeys) if (typeof rawScope[key] !== "string") return null;
  return {
    quoteId: row.quoteId as string,
    quoteNumber: row.quoteNumber as string,
    company: row.company as string,
    businessUnit: row.businessUnit as string,
    briefTitle: row.briefTitle as string,
    briefVersion: Number(row.briefVersion),
    currency: row.currency as string,
    total,
    validUntil: row.validUntil as string | null,
    reviewer: { id: reviewer.id as string, name: reviewer.name as string },
    pricing,
    budget,
    budgetVariance,
    scope: {
      objective: rawScope.objective as string,
      audience: rawScope.audience as string,
      timeline: rawScope.timeline as string,
      kpi: rawScope.kpi as string,
      dependencies: rawScope.dependencies as string,
      exclusions: rawScope.exclusions as string,
    },
  };
}

function buildSummary(
  row: SnapshotRow,
  review: Pick<ReviewRow, "quote_id" | "reviewer_id">,
  reviewerName: string,
): { summary: GuidedApprovalSummary; scope: Scope } | null {
  if (
    !row.quote_number ||
    !row.business_unit ||
    !row.currency ||
    row.total_value === null ||
    row.sales_brief_id === null ||
    row.review_brief_id !== row.sales_brief_id ||
    row.review_brief_version === null ||
    row.review_brief_version <= 0
  )
    return null;
  const total = Number(row.total_value);
  if (!Number.isFinite(total) || total < 0) return null;
  const parsedScope = scopeSchema.safeParse(row.scope);
  const pricing = approvalLines(row.pricing);
  if (!parsedScope.success || !pricing) return null;
  const customer = row.company ?? row.scope_customer;
  if (!customer) return null;
  return {
    scope: parsedScope.data,
    summary: {
      quoteId: review.quote_id,
      quoteNumber: row.quote_number,
      company: customer,
      businessUnit: row.business_unit,
      briefTitle: parsedScope.data.title,
      briefVersion: row.review_brief_version,
      currency: row.currency,
      total,
      validUntil: row.valid_until,
      reviewer: { id: review.reviewer_id, name: reviewerName },
      pricing,
      budget: parsedScope.data.budget,
      budgetVariance:
        parsedScope.data.budget === null
          ? null
          : Math.round(parsedScope.data.budget * 100 - total * 100) / 100,
      scope: publicScope(parsedScope.data),
    },
  };
}

async function reviewerName(db: Queryable, reviewerId: string): Promise<string | null> {
  const profile = await queryOne<Pick<Profile, "id" | "name">>(
    "select id,name from profiles where id=$1",
    [reviewerId],
    db,
  );
  return profile ? (profile.name ?? profile.id) : null;
}

async function loadHistorySummary(
  db: Queryable,
  review: ReviewRow,
): Promise<{ summary: GuidedApprovalSummary; quoteStatus: string } | null> {
  const [row] = await approvalSnapshots(db, review.owner_id, [review.quote_id]);
  const name = await reviewerName(db, review.reviewer_id);
  if (!row || !name) return null;
  const built = buildSummary(row, review, name);
  if (!built) return null;
  return { summary: built.summary, quoteStatus: row.quote_status };
}

async function evaluateReadyEvidence(
  db: Queryable,
  owner: string,
  quote: QuoteRow,
  brief: BriefRow | null,
  existingReview?: ReviewRow,
  lockPromotion = false,
): Promise<EvidenceResult> {
  if (!brief || brief.created_by !== owner || quote.created_by !== owner)
    return { ok: false, ...unavailable() };
  const [row] = await approvalSnapshots(db, owner, [quote.id], lockPromotion);
  if (!row)
    return { ok: false, ...blocked("not_ready", "The quotation is not ready for approval.") };
  return readyEvidence(row, await guidedApprovalReviewer(db, owner, quote.id), existingReview);
}

function readyEvidence(
  row: ApprovalSnapshot,
  reviewer: Evidence["reviewer"] | null,
  existingReview?: ReviewRow,
): EvidenceResult {
  const digest = row.current_digest;
  if (!digest)
    return { ok: false, ...blocked("not_ready", "The quotation is not ready for approval.") };
  if (
    !row.review_brief_id ||
    row.review_brief_version === null ||
    row.current_brief_version === null ||
    !row.stored_digest
  )
    return { ok: false, ...blocked("not_ready", "The quotation is not ready for approval.") };
  if (
    row.current_brief_version !== row.review_brief_version ||
    row.replaces_id !== row.issued_quote_id ||
    row.stored_digest !== digest ||
    (existingReview &&
      (existingReview.brief_version !== row.current_brief_version ||
        existingReview.snapshot_digest !== digest))
  )
    return { ok: false, ...quoteChanged() };
  const built = buildSummary(row, existingReview ?? { quote_id: row.id, reviewer_id: "" }, "-");
  if (!built || !row.scope_customer || row.company !== row.scope_customer)
    return { ok: false, ...quoteChanged() };
  if (built.scope.currency !== row.currency) return { ok: false, ...quoteChanged() };
  if (!row.template_id || !row.template_active || row.template_business_unit !== row.business_unit)
    return { ok: false, ...blocked("not_ready", "The quotation template is unavailable.") };
  if (!reviewer)
    return {
      ok: false,
      ...(existingReview
        ? reviewerUnavailable()
        : blocked("no_reviewer", "No eligible manager is assigned.")),
    };
  if (existingReview && reviewer.id !== existingReview.reviewer_id)
    return { ok: false, ...reviewerUnavailable() };
  if (row.existing_approval)
    return {
      ok: false,
      ...blocked(
        "existing_approval",
        "An approval request already exists for this quotation.",
        row.existing_approval,
      ),
    };
  if (
    (row.status !== "draft" && row.status !== "revised") ||
    row.accepted_quote_id ||
    !row.valid_today ||
    !row.valid_until
  )
    return {
      ok: false,
      ...blocked("not_ready", "The quotation is not a current draft ready for approval."),
    };
  if (row.opportunity_changed || row.promotion_changed) return { ok: false, ...quoteChanged() };
  return {
    ok: true,
    digest,
    reviewer,
    summary: { ...built.summary, reviewer },
  };
}

type ReceiptLinkRow = {
  review_id: string;
  review_owner_id: string;
  review_quote_id: string;
  review_reviewer_id: string;
  review_brief_version: number;
  review_digest: string;
  review_confirmed_at: Date | string | null;
  receipt_id: string;
  receipt_scope: string;
  receipt_actor_id: string;
  receipt_key: string;
  receipt_result: unknown;
  approval_id: string;
  approval_type: string;
  approval_status: string;
  superseded_by: string | null;
  approval_requested_by: string | null;
  approval_assigned_to: string | null;
  approval_context: unknown;
  quote_id: string;
  quote_status: string;
  quote_owner: string | null;
};

function receiptResult(value: unknown): GuidedApprovalReceipt | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const strings = [
    "reviewId",
    "approvalId",
    "receiptId",
    "quoteId",
    "quoteNumber",
    "ownerId",
    "reviewerId",
    "reviewerName",
    "currency",
    "digest",
    "confirmedAt",
  ] as const;
  for (const key of strings) if (typeof row[key] !== "string" || !row[key].trim()) return null;
  if (!/^[a-f0-9]{64}$/.test(row.digest as string)) return null;
  if (
    !Number.isFinite(finiteNumber(row.total)) ||
    !Number.isInteger(row.briefVersion) ||
    Number(row.briefVersion) <= 0 ||
    !Number.isFinite(Date.parse(row.confirmedAt as string)) ||
    new Date(row.confirmedAt as string).toISOString() !== row.confirmedAt
  )
    return null;
  return {
    reviewId: row.reviewId as string,
    approvalId: row.approvalId as string,
    receiptId: row.receiptId as string,
    quoteId: row.quoteId as string,
    quoteNumber: row.quoteNumber as string,
    ownerId: row.ownerId as string,
    reviewerId: row.reviewerId as string,
    reviewerName: row.reviewerName as string,
    currency: row.currency as string,
    total: Number(row.total),
    briefVersion: Number(row.briefVersion),
    digest: row.digest as string,
    confirmedAt: row.confirmedAt as string,
  };
}

type VerifiedConfirmation = {
  receipt: GuidedApprovalReceipt;
  summary: GuidedApprovalSummary;
  quoteStatus: string;
};

async function verifiedConfirmation(
  db: Queryable,
  review: ReviewRow,
): Promise<VerifiedConfirmation | null> {
  if (
    review.state !== "confirmed" ||
    !review.confirmed_at ||
    !review.approval_id ||
    !review.receipt_id
  )
    return null;
  const [row] = await receiptLinks(db, review.owner_id, [review.id]);
  return verifyReceiptLink(review, row);
}

async function receiptLinks(db: Queryable, owner: string, reviewIds: readonly string[]) {
  const { rows } = await db.query<
    ReceiptLinkRow & { reviewer_notes: string | null; decision_id: string | null }
  >(
    `select r.id review_id,r.owner_id review_owner_id,r.quote_id review_quote_id,
       r.reviewer_id review_reviewer_id,r.brief_version review_brief_version,
       r.snapshot_digest review_digest,r.confirmed_at review_confirmed_at,
       c.id receipt_id,c.scope receipt_scope,c.actor_id receipt_actor_id,
       c.idempotency_key receipt_key,c.result receipt_result,
       a.id approval_id,a.approval_type,a.status approval_status,a.superseded_by,
       a.requested_by approval_requested_by,a.assigned_to approval_assigned_to,
       a.context_data approval_context,
       q.id quote_id,q.status quote_status,q.created_by quote_owner,a.reviewer_notes,
       (select id from command_receipts where scope=$3 and actor_id=a.assigned_to and idempotency_key=a.id::text
          and result is not null and result->>'approvalId'=a.id::text and result->>'quoteId'=q.id::text
          and result->>'decision'=a.status and a.status in ('approved','rejected')
          order by created_at desc,id desc limit 1) decision_id
     from guided_quote_approval_reviews r
     join command_receipts c on c.id=r.receipt_id
     join human_approvals a on a.id=r.approval_id
     join quotes q on q.id=r.quote_id
     where r.id=any($1::uuid[]) and r.owner_id=$2 and r.state='confirmed'`,
    [reviewIds, owner, GUIDED_DECISION_SCOPE],
  );
  return rows;
}

function verifyReceiptLink(
  review: ReviewRow,
  row: ReceiptLinkRow | undefined,
): VerifiedConfirmation | null {
  if (
    !row ||
    row.review_id !== review.id ||
    row.review_owner_id !== review.owner_id ||
    review.state !== "confirmed" ||
    !review.confirmed_at
  )
    return null;
  const receipt = receiptResult(row.receipt_result);
  const stored =
    row.receipt_result &&
    typeof row.receipt_result === "object" &&
    !Array.isArray(row.receipt_result)
      ? (row.receipt_result as Record<string, unknown>)
      : null;
  const summary = stored ? summaryResult(stored.snapshot) : null;
  if (!receipt || !summary) return null;
  const context =
    row.approval_context &&
    typeof row.approval_context === "object" &&
    !Array.isArray(row.approval_context)
      ? (row.approval_context as Record<string, unknown>)
      : null;
  if (
    !context ||
    row.receipt_id !== review.receipt_id ||
    row.receipt_scope !== GUIDED_APPROVAL_REQUEST_SCOPE ||
    row.receipt_actor_id !== review.owner_id ||
    row.receipt_key !== review.id ||
    row.approval_id !== review.approval_id ||
    row.approval_type !== "quote_send" ||
    !["pending", "escalated", "approved", "rejected", "superseded"].includes(row.approval_status) ||
    row.approval_requested_by !== review.owner_id ||
    row.approval_assigned_to !== review.reviewer_id ||
    row.quote_id !== review.quote_id ||
    row.quote_owner !== review.owner_id ||
    !row.review_confirmed_at ||
    receipt.reviewId !== review.id ||
    receipt.approvalId !== review.approval_id ||
    receipt.receiptId !== row.receipt_id ||
    receipt.quoteId !== review.quote_id ||
    receipt.ownerId !== review.owner_id ||
    receipt.reviewerId !== review.reviewer_id ||
    receipt.briefVersion !== review.brief_version ||
    receipt.digest !== review.snapshot_digest ||
    context.quote_id !== review.quote_id ||
    context.sales_digest !== review.snapshot_digest ||
    context.quote_number !== receipt.quoteNumber ||
    context.currency !== receipt.currency ||
    Number(context.total_value) !== receipt.total ||
    summary.quoteId !== review.quote_id ||
    summary.quoteNumber !== receipt.quoteNumber ||
    summary.currency !== receipt.currency ||
    summary.total !== receipt.total ||
    summary.briefVersion !== receipt.briefVersion ||
    summary.reviewer.id !== receipt.reviewerId ||
    summary.reviewer.name !== receipt.reviewerName ||
    Date.parse(receipt.confirmedAt) !== Date.parse(iso(row.review_confirmed_at))
  )
    return null;
  return { receipt, summary, quoteStatus: row.quote_status };
}

function mappedApprovalStatus(status: string): "none" | "pending" | "approved" | "rejected" {
  if (status === "pending" || status === "escalated") return "pending";
  if (status === "approved" || status === "rejected") return status;
  return "none";
}

type IssueState = Pick<
  GuidedApprovalReviewView["current"],
  "issued" | "currentIssued" | "sendRecorded"
>;

// The same frozen issue chain used by visibleGuidedIssue. Quote, brief,
// owner, consent and subject have already passed visibleSnapshots.
async function batchIssueStates(
  db: Queryable,
  auth: RequestAuthorization,
  quotes: ApprovalSnapshot[],
) {
  const states = new Map<string, IssueState & { version: number }>();
  if (!guidedIssueEnabled()) return states;
  const ids = quotes
    .filter(
      (q) => q.issued_version_id && ["sent", "viewed", "accepted", "expired"].includes(q.status),
    )
    .map((q) => q.id);
  if (!ids.length) return states;
  const owner = auth.actor.profileId;
  const { rows } = await db.query<{
    id: string;
    approval_id: string;
    reviewer: string;
    current_version: boolean;
    version: number;
    sent: boolean;
  }>(
    `select q.id,e.approval_id,e.reviewer,e.version,
       coalesce(b.issued_quote_id=q.id and q.status in ('sent','viewed')
         and q.valid_until >= (clock_timestamp() at time zone 'Asia/Singapore')::date
         and e.company_current,false) current_version,
       exists(select 1 from guided_quotation_sends s where s.version_id=q.issued_version_id
         and s.superseded_at is null) sent
     from quotes q join sales_briefs b on b.id=q.sales_brief_id and b.created_by=q.created_by
       and b.lead_id is not distinct from q.lead_id and b.client_id is not distinct from q.client_id
     join lateral (select a.id approval_id,a.assigned_to reviewer,v.version_number version,
       i.document->>'company'=coalesce(l.company_name,cl.company_name) company_current
       ${issuedEvidence}) e on true
     where q.id=any($1::uuid[]) and q.created_by=$2`,
    [ids, owner],
  );
  for (const row of rows) {
    if (!approvalViewAllowed(auth, { id: row.approval_id, assigned_to: row.reviewer })) continue;
    const sendRecorded =
      row.current_version &&
      row.sent &&
      followthroughEnabled() &&
      (["quotes.update", "tasks.create", "tasks.update"] as const).every((capability) =>
        capabilityAllowed(auth, capability, {
          resourceType: "quote",
          resourceId: row.id,
          ownerProfileId: owner,
        }),
      );
    states.set(row.id, {
      version: row.version,
      issued: true,
      currentIssued: row.current_version,
      sendRecorded,
    });
  }
  return states;
}

type ReviewEvidence = {
  issuance?: IssueState;
  confirmation: VerifiedConfirmation | null;
  approval: Pick<ApprovalRow, "id" | "status" | "assigned_to" | "reviewer_notes"> | null;
  reviewer: Evidence["reviewer"] | null;
  decisionReceiptId?: string;
};
async function currentApprovalState(
  db: Queryable,
  review: ReviewRow,
  quoteStatus: string,
  auth: RequestAuthorization,
  loaded?: ReviewEvidence,
): Promise<GuidedApprovalReviewView["current"]> {
  let issued = false,
    currentIssued: boolean | undefined,
    sendRecorded = false;
  if (!loaded && ["sent", "viewed", "accepted", "expired"].includes(quoteStatus.toLowerCase())) {
    const evidence = await visibleGuidedIssue(db, review.owner_id, review.quote_id);
    if (evidence?.status === "issued") {
      issued = true;
      currentIssued = evidence.current;
      if (evidence.current) {
        const followed = await followthroughStatus(db, review.owner_id, review.quote_id);
        sendRecorded = !!followed?.send;
      }
    }
  }
  const issuance = loaded?.issuance
    ? {
        issued: true,
        currentIssued: loaded.issuance.currentIssued,
        sendRecorded: loaded.issuance.sendRecorded,
      }
    : issued
      ? { issued: true, currentIssued: !!currentIssued, sendRecorded }
      : {};
  const approval = loaded
    ? loaded.approval
    : review.approval_id
      ? await approvalById(db, review.approval_id)
      : await latestApprovalForQuote(db, review.quote_id);
  if (!approval) return { quoteStatus, approvalStatus: "none", ...issuance };
  if (!approvalViewAllowed(auth, approval))
    return { quoteStatus, approvalStatus: "none", ...issuance };
  const status = mappedApprovalStatus(approval.status);
  if (status === "none") return { quoteStatus, approvalStatus: "none", ...issuance };
  let decisionReceiptId = loaded?.decisionReceiptId;
  if (!loaded && (approval.status === "approved" || approval.status === "rejected")) {
    const decision = await queryOne<{ id: string }>(
      `select id from command_receipts
        where scope=$1 and actor_id=$2 and idempotency_key=$3 and result is not null
          and result->>'approvalId'=$3 and result->>'quoteId'=$4
          and result->>'decision'=$5
        order by created_at desc,id desc limit 1`,
      [
        GUIDED_DECISION_SCOPE,
        approval.assigned_to ?? "",
        approval.id,
        review.quote_id,
        approval.status,
      ],
      db,
    );
    decisionReceiptId = decision?.id;
  }
  let managerUrl: string | undefined;
  if (approval.status === "pending" && quoteStatus === "pending_approval" && approval.assigned_to) {
    const reviewer = loaded
      ? loaded.reviewer
      : await guidedApprovalReviewer(db, review.owner_id, review.quote_id);
    if (
      reviewer?.id === approval.assigned_to &&
      (loaded || (await promotionOpportunityCurrent(db, review.quote_id)))
    )
      managerUrl = guidedManagerReviewUrl(approval.id);
  }
  return {
    quoteStatus,
    approvalStatus: status,
    approvalId: approval.id,
    ...issuance,
    ...(managerUrl ? { managerUrl } : {}),
    ...(decisionReceiptId ? { decisionReceiptId } : {}),
    ...(approval.reviewer_notes !== null ? { reviewerNotes: approval.reviewer_notes } : {}),
  };
}

async function reviewView(
  db: Queryable,
  review: ReviewRow,
  auth: RequestAuthorization,
  prepared?: { summary: GuidedApprovalSummary; quoteStatus: string },
  evidence?: ReviewEvidence,
): Promise<GuidedApprovalReviewView | null> {
  let receipt: GuidedApprovalReceipt | null = null;
  let loaded: { summary: GuidedApprovalSummary; quoteStatus: string } | null;
  if (review.state === "confirmed") {
    const confirmation = evidence ? evidence.confirmation : await verifiedConfirmation(db, review);
    if (!confirmation) return null;
    receipt = confirmation.receipt;
    loaded = { summary: confirmation.summary, quoteStatus: confirmation.quoteStatus };
  } else {
    loaded = prepared ?? (await loadHistorySummary(db, review));
  }
  if (!loaded) return null;
  const state = review.state === "pending" && review.expired ? "expired" : review.state;
  return {
    reviewId: review.id,
    state,
    expiresAt: iso(review.expires_at),
    digest: review.snapshot_digest,
    reviewerId: review.reviewer_id,
    summary: loaded.summary,
    receipt,
    current: await currentApprovalState(db, review, loaded.quoteStatus, auth, evidence),
  };
}

async function confirmedReviewForQuote(
  db: Queryable,
  owner: string,
  quoteId: string,
): Promise<ReviewRow | null> {
  return queryOne<ReviewRow>(
    `select ${REVIEW_COLUMNS} from guided_quote_approval_reviews r
      where r.owner_id=$1 and r.quote_id=$2 and r.state='confirmed'
      order by r.created_at desc,r.id desc limit 1`,
    [owner, quoteId],
    db,
  );
}

async function pendingReviewForQuote(
  db: Queryable,
  owner: string,
  quoteId: string,
  lock: boolean,
): Promise<ReviewRow | null> {
  return queryOne<ReviewRow>(
    `select ${REVIEW_COLUMNS} from guided_quote_approval_reviews r
      where r.owner_id=$1 and r.quote_id=$2 and r.state='pending'
      ${lock ? "for update of r" : ""}`,
    [owner, quoteId],
    db,
  );
}

async function reviewById(
  db: Queryable,
  owner: string,
  reviewId: string,
  lock: boolean,
): Promise<ReviewRow | null> {
  return queryOne<ReviewRow>(
    `select ${REVIEW_COLUMNS} from guided_quote_approval_reviews r
      where r.id=$1 and r.owner_id=$2${lock ? " for update of r" : ""}`,
    [reviewId, owner],
    db,
  );
}

async function linkApprovalPermission(
  db: Queryable,
  auth: RequestAuthorization,
  review: ReviewRow,
): Promise<boolean> {
  if (!review.approval_id) return true;
  const approval = await approvalById(db, review.approval_id);
  if (!approval) return false;
  return approvalViewAllowed(auth, approval);
}

async function evidencePermission(
  db: Queryable,
  auth: RequestAuthorization,
  evidence: EvidenceResult,
): Promise<EvidenceResult> {
  if (evidence.ok || evidence.reason !== "existing_approval" || !evidence.approvalId)
    return evidence;
  const approval = await approvalById(db, evidence.approvalId);
  if (!approval || !approvalViewAllowed(auth, approval)) return { ok: false, ...unavailable() };
  return evidence;
}

// The approval table has no consent column. Bind the immutable row to the
// issuing grant using the existing keyed preview primitive. Keep the browser's
// UUIDv4 wire format and leave the commercial digest and receipt protocol intact.
function guardedApprovalId(
  a: Access,
  row: Pick<
    ReviewRow,
    "quote_id" | "reviewer_id" | "brief_version" | "snapshot_digest" | "created_at"
  >,
) {
  const bytes = previewKey(a.c.key, [
    "guarded-approval-id-v1",
    a.c.owner,
    a.c.client,
    a.binding,
    row.quote_id,
    row.reviewer_id,
    String(row.brief_version),
    row.snapshot_digest,
    new Date(row.created_at).toISOString(),
  ]).subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export function approvalPreparationStep(owner: string, id: string, number: string, digest: string) {
  return clientSessionStepKey(owner, refFor(owner, "client-session:quotation:" + id), {
    action: "prepare_quotation_draft",
    owner: "You",
    due: null,
    label: "Prepare approval review",
    reason: digest,
    call: { name: "prepare_quotation_draft", arguments: { approval_quote_number: number } },
  });
}

// Use the reader's actual ranked focus. A replacement carries its own
// reason, and rolling the same link up to a parent changes the step key.
async function matchesSubmissionFocus(
  db: Queryable,
  access: Access,
  review: ReviewRow,
  key: string,
) {
  const { loadClientSessionCatalog } =
    await import("@/server/native-ops/client-session-directory.server");
  const { readCommercialSalesEvidence } =
    await import("@/server/native-ops/client-session-commercial.server");
  const now = new Date().toISOString();
  const day = { ...briefingDay(now, access.auth.session.profile.timezone), now };
  const catalog = await loadClientSessionCatalog(access.auth, db, day);
  if (!catalog.complete) return false;
  const result = await readCommercialSalesEvidence(access.auth, db, day, catalog);
  return (
    !result.unavailable.length &&
    result.evidence.some(
      ({ locator, step }) =>
        ((locator.source === "quote" && locator.id === review.quote_id) ||
          locator.source === "deal" ||
          locator.source === "engagement") &&
        step?.action === "quotation_submission" &&
        step.key === key &&
        step.expectation?.review_id === review.id &&
        step.link?.expires_at === iso(review.expires_at),
    )
  );
}

export async function prepareGuidedApprovalReview(
  owner: string,
  quoteId: string,
  request?: ReviewRequest | null,
): Promise<GuidedApprovalReviewResult> {
  if (!guidedApprovalSubmissionEnabled()) return flagDisabled();
  try {
    return await transaction(async (db) => {
      if (request) await db.query("set transaction isolation level read committed");
      const quote = await loadQuote(db, quoteId, true);
      if (!quote || quote.created_by !== owner) return unavailable();
      const access = await writeAccess(owner, db);
      if (!access || !quoteReadAllowed(access.auth, owner, quote)) return unavailable();
      if (request && !quotationEnabled(access.auth)) return unavailable();
      if (!quote.sales_brief_id) {
        return blocked(
          "not_guided",
          "This quotation does not use the guided sales brief workflow.",
        );
      }
      const brief = await loadBrief(db, quote.sales_brief_id, true);
      if (!brief || brief.created_by !== owner) return unavailable();
      if (!briefReadAllowed(access.auth, owner, brief.id)) return unavailable();
      if (!(await currentQuoteSubject(db, owner, access.auth, quote))) return quoteChanged();
      if (!quoteRequestAllowed(access.auth, owner, quote)) return unavailable();
      if (quote.quote_template_id)
        await db.query("select id from quote_templates where id=$1 for share", [
          quote.quote_template_id,
        ]);

      const confirmed = await confirmedReviewForQuote(db, owner, quote.id);
      if (confirmed) {
        if (request) return blocked("review_expired", "Recheck the selected quotation.");
        if (!(await linkApprovalPermission(db, access.auth, confirmed))) return unavailable();
        const view = await reviewView(db, confirmed, access.auth);
        if (view) return { state: "review", review: view };
        if (confirmed.approval_id) {
          const approval = await approvalById(db, confirmed.approval_id);
          if (approval)
            return blocked(
              "existing_approval",
              "An approval request already exists for this quotation.",
              approval.id,
            );
        }
        return unavailable();
      }

      const existingApproval = await latestApprovalForQuote(db, quote.id);
      if (existingApproval) {
        if (!approvalViewAllowed(access.auth, existingApproval)) return unavailable();
        return blocked(
          "existing_approval",
          "An approval request already exists for this quotation.",
          existingApproval.id,
        );
      }

      await db.query(
        "select id from sales_quote_reviewer_assignments where owner_id=$1 and quote_id=$2 for share",
        [owner, quote.id],
      );
      const evidence = await evidencePermission(
        db,
        access.auth,
        await evaluateReadyEvidence(db, owner, quote, brief),
      );
      if (!evidence.ok) return evidence;
      await db.query("select id from profiles where id=$1 for share", [evidence.reviewer.id]);
      const lockedReviewer = await guidedApprovalReviewer(db, owner, quote.id);
      if (!lockedReviewer || lockedReviewer.id !== evidence.reviewer.id)
        return request
          ? blocked("conflict", "Recheck the selected quotation.")
          : reviewerUnavailable();

      const pending = await pendingReviewForQuote(db, owner, quote.id, true);
      const identical =
        !!pending &&
        !pending.expired &&
        pending.reviewer_id === evidence.reviewer.id &&
        pending.brief_version === brief.version &&
        pending.snapshot_digest === evidence.digest;
      if (request) {
        const claims = await boundReviewGuard(access, request, {
          parentKind: "quote",
          parentId: quote.id,
        });
        if (claims === "gone") return blocked("review_expired", "Recheck the selected quotation.");
        if (!claims) return blocked("conflict", "Recheck the selected quotation.");
        const live = pending && !pending.expired ? pending : null;
        if (!live && claims.expectedReviewId)
          return blocked("review_expired", "Recheck the selected quotation.");
        // A submission link authenticates only its exact, unchanged pending
        // review. Only a fresh preparation step can change the evidence.
        if (
          claims.step !==
            approvalPreparationStep(
              owner,
              quote.id,
              evidence.summary.quoteNumber,
              evidence.digest,
            ) &&
          (!live ||
            claims.expectedReviewId !== live.id ||
            !identical ||
            !(await matchesSubmissionFocus(db, access, live, claims.step)))
        )
          return blocked("conflict", "Recheck the selected quotation.");
        const history = await reviewHistory(db, access, "quote", claims, live?.id ?? null);
        if (history === "changed")
          return blocked(live ? "conflict" : "review_expired", "Recheck the selected quotation.");
        // The immutable row must prove the current grant, either through its
        // original approval ID or a verified replacement of this quote's review.
        if (live && history !== "replacement" && guardedApprovalId(access, live) !== live.id)
          return blocked("conflict", "Recheck the selected quotation.");
        const choice = reviewGuardDecision({
          expectedReviewId: claims.expectedReviewId,
          currentReviewId: pending && !pending.expired ? pending.id : null,
          replaceReviewId: request.replaceReviewId,
          identical,
        });
        if (choice === "gone" || choice === "conflict")
          return blocked(
            choice === "gone" ? "review_expired" : "conflict",
            "Recheck the selected quotation.",
          );
      }
      if (pending) {
        if (identical) {
          const view = await reviewView(db, pending, access.auth, {
            summary: evidence.summary,
            quoteStatus: quote.status,
          });
          if (request && !(await reviewStillLive(db, owner, "quote", quote.id, pending.id)))
            return blocked("review_expired", "Recheck the selected quotation.");
          if (view) return { state: "review", review: view };
          throw new Error("Pending approval review evidence is unavailable");
        }
        const replacing = request && !pending.expired;
        const superseded = await db.query(
          `update guided_quote_approval_reviews set state='superseded' where id=$1 and state='pending'
           ${replacing ? "and expires_at>clock_timestamp()" : ""} returning id`,
          [pending.id],
        );
        if (replacing && !superseded.rows.length)
          return blocked("review_expired", "Recheck the selected quotation.");
      }

      const createdAt = request ? new Date() : null;
      const reviewId =
        request && pending && !pending.expired
          ? replacementReviewId(access, "quote", pending.id)
          : createdAt
            ? guardedApprovalId(access, {
                quote_id: quote.id,
                reviewer_id: evidence.reviewer.id,
                brief_version: brief.version,
                snapshot_digest: evidence.digest,
                created_at: createdAt,
              })
            : randomUUID();
      const inserted = await queryOne<ReviewRow>(
        `insert into guided_quote_approval_reviews(
           id,owner_id,quote_id,reviewer_id,brief_version,snapshot_digest,created_at,expires_at
         )
         select $1,$2,q.id,$3,$4,$5,coalesce($7::timestamptz,clock_timestamp()),
           least(clock_timestamp() + interval '30 minutes',
             ((q.valid_until + 1)::timestamp at time zone 'Asia/Singapore'))
         from quotes q where q.id=$6 and q.created_by=$2
         returning *, (expires_at <= clock_timestamp()) expired`,
        [
          reviewId,
          owner,
          evidence.reviewer.id,
          brief.version,
          evidence.digest,
          quote.id,
          createdAt,
        ],
        db,
      );
      if (!inserted) throw new Error("Failed to prepare guided approval review");
      const view = await reviewView(db, inserted, access.auth, {
        summary: evidence.summary,
        quoteStatus: quote.status,
      });
      if (!view) throw new Error("Prepared approval review evidence is unavailable");
      return { state: "review", review: view };
    });
  } catch (error) {
    if (isDenied(error)) return unavailable();
    throw error;
  }
}

/** Read-only readiness check for Sasha guidance; never creates or changes a review. */
export async function guidedApprovalReviewReady(
  db: Queryable,
  owner: string,
  quoteId: string,
): Promise<boolean> {
  if (!guidedApprovalSubmissionEnabled()) return false;
  if (leadConfig()?.owner !== owner) return false;
  return (await guidedApprovalBatch(db, [quoteId], true)).ready.has(quoteId);
}

export async function readGuidedApprovalReview(
  owner: string,
  reviewId: string,
): Promise<GuidedApprovalReviewView | null> {
  try {
    return await transaction(async (db) => {
      await db.query("set transaction isolation level repeatable read, read only");
      const access = await readOnlyAccess(owner, db);
      if (!access) return null;
      const review = await reviewById(db, owner, reviewId, false);
      if (!review) return null;
      const quote = await loadQuote(db, review.quote_id, false);
      if (!quote || quote.created_by !== owner || !quote.sales_brief_id) return null;
      if (!quoteReadAllowed(access.auth, owner, quote)) return null;
      if (!briefReadAllowed(access.auth, owner, quote.sales_brief_id)) return null;
      if (!(await currentQuoteSubject(db, owner, access.auth, quote))) return null;
      if (review.approval_id) {
        const approval = await approvalById(db, review.approval_id);
        if (!approval || !approvalViewAllowed(access.auth, approval)) return null;
      }
      if (review.state === "pending") {
        if (review.expired) return reviewView(db, review, access.auth);
        const brief = await loadBrief(db, quote.sales_brief_id, false);
        if (!brief || brief.created_by !== owner) return null;
        const evidence = await evidencePermission(
          db,
          access.auth,
          await evaluateReadyEvidence(db, owner, quote, brief, review),
        );
        if (!evidence.ok) return null;
        return reviewView(db, review, access.auth, {
          summary: evidence.summary,
          quoteStatus: quote.status,
        });
      }
      return reviewView(db, review, access.auth);
    });
  } catch (error) {
    if (isDenied(error)) return null;
    throw error;
  }
}

export async function readGuidedApprovalReviewBinding(
  owner: string,
  reviewId: string,
): Promise<GuidedApprovalReviewBinding | null> {
  try {
    return await transaction(async (db) => {
      await db.query("set transaction isolation level repeatable read, read only");
      const access = await readOnlyAccess(owner, db);
      if (!access) return null;
      const review = await reviewById(db, owner, reviewId, false);
      if (!review) return null;
      return {
        reviewId: review.id,
        state: review.state === "pending" && review.expired ? "expired" : review.state,
        digest: review.snapshot_digest,
        reviewerId: review.reviewer_id,
      };
    });
  } catch (error) {
    if (isDenied(error)) return null;
    throw error;
  }
}

export async function confirmGuidedApprovalReview(
  owner: string,
  reviewId: string,
): Promise<GuidedApprovalReviewResult> {
  if (!guidedApprovalSubmissionEnabled()) return flagDisabled();
  try {
    return await transaction(async (db) => {
      const preview = await reviewById(db, owner, reviewId, false);
      if (!preview) return unavailable();
      const quote = await loadQuote(db, preview.quote_id, true);
      if (!quote) return unavailable();
      if (quote.created_by !== owner) return quoteChanged();
      const access = await writeAccess(owner, db);
      if (!access || !quoteReadAllowed(access.auth, owner, quote)) return unavailable();
      if (!quote.sales_brief_id) return quoteChanged();
      const brief = await loadBrief(db, quote.sales_brief_id, true);
      if (!brief) return unavailable();
      if (brief.created_by !== owner) return quoteChanged();
      if (!briefReadAllowed(access.auth, owner, brief.id)) return unavailable();
      await lockOwnershipRows(db, quote);
      if (!(await currentQuoteSubject(db, owner, access.auth, quote))) return quoteChanged();

      const review = await reviewById(db, owner, reviewId, true);
      if (!review || review.quote_id !== quote.id) return unavailable();

      if (review.state === "confirmed") {
        if (!(await linkApprovalPermission(db, access.auth, review))) return unavailable();
        const view = await reviewView(db, review, access.auth);
        return view ? { state: "review", review: view } : unavailable();
      }
      if (review.state !== "pending") return unavailable();
      if (!quoteRequestAllowed(access.auth, owner, quote)) return unavailable();
      if (review.expired)
        return blocked(
          "review_expired",
          "This guided approval review expired. Prepare a fresh review.",
        );
      if (quote.quote_template_id)
        await db.query("select id from quote_templates where id=$1 for share", [
          quote.quote_template_id,
        ]);
      await db.query(
        "select id from sales_quote_reviewer_assignments where owner_id=$1 and quote_id=$2 for share",
        [owner, quote.id],
      );
      const evidence = await evidencePermission(
        db,
        access.auth,
        await evaluateReadyEvidence(db, owner, quote, brief, review, true),
      );
      if (!evidence.ok) return evidence;
      await db.query("select id from profiles where id=$1 for share", [evidence.reviewer.id]);
      const lockedReviewer = await guidedApprovalReviewer(db, owner, quote.id);
      if (!lockedReviewer || lockedReviewer.id !== review.reviewer_id) return reviewerUnavailable();

      const approval = await requestQuoteApprovalInTransaction(db, access.auth, {
        id: quote.id,
        assignedTo: evidence.reviewer.id,
        expectedDigest: evidence.digest,
        exactNewRequest: true,
      });
      const approvalContext =
        approval.context_data &&
        typeof approval.context_data === "object" &&
        !Array.isArray(approval.context_data)
          ? (approval.context_data as Record<string, unknown>)
          : null;
      if (
        approval.approval_type !== "quote_send" ||
        approval.status !== "pending" ||
        approval.requested_by !== owner ||
        approval.assigned_to !== review.reviewer_id ||
        approvalContext?.quote_id !== quote.id ||
        approvalContext?.sales_digest !== evidence.digest
      )
        throw new ApprovalBlocked(
          blocked("conflict", "The quotation changed while confirming. Prepare a fresh review."),
        );

      const claim = await claimCommandReceipt<GuidedApprovalReceipt>(db, {
        scope: GUIDED_APPROVAL_REQUEST_SCOPE,
        actorId: owner,
        idempotencyKey: review.id,
        payload: {
          reviewId: review.id,
          quoteId: review.quote_id,
          reviewerId: review.reviewer_id,
          digest: review.snapshot_digest,
        },
      });
      if (claim.kind !== "new")
        throw new ApprovalBlocked(
          blocked("conflict", "The quotation changed while confirming. Prepare a fresh review."),
        );
      const confirmed = await queryOne<{ confirmed_at: Date | string }>(
        `update guided_quote_approval_reviews
            set state='confirmed',confirmed_at=clock_timestamp(),approval_id=$2,receipt_id=$3
          where id=$1 and owner_id=$4 and quote_id=$5 and state='pending'
            and expires_at>clock_timestamp()
          returning confirmed_at`,
        [review.id, approval.id, claim.id, owner, quote.id],
        db,
      );
      if (!confirmed)
        throw new ApprovalBlocked(
          blocked("review_expired", "This guided approval review expired. Prepare a fresh review."),
        );
      const receipt: GuidedApprovalReceipt = {
        reviewId: review.id,
        approvalId: approval.id,
        receiptId: claim.id,
        quoteId: quote.id,
        quoteNumber: quote.number!,
        ownerId: owner,
        reviewerId: review.reviewer_id,
        reviewerName: evidence.reviewer.name,
        currency: quote.currency,
        total: Number(quote.total_value),
        briefVersion: review.brief_version,
        digest: review.snapshot_digest,
        confirmedAt: iso(confirmed.confirmed_at),
      };
      await completeCommandReceipt(db, claim.id, { ...receipt, snapshot: evidence.summary });
      const updated = await reviewById(db, owner, review.id, false);
      if (!updated)
        throw new ApprovalBlocked(
          blocked("review_unavailable", "This approval review is unavailable."),
        );
      const view = await reviewView(db, updated, access.auth);
      if (!view)
        throw new ApprovalBlocked(
          blocked("review_unavailable", "This approval review is unavailable."),
        );
      return { state: "review", review: view };
    });
  } catch (error) {
    if (isDenied(error)) return unavailable();
    if (error instanceof ApprovalBlocked) return error.result;
    if (error instanceof OperationError) {
      if (error.code === "INVALID_STATE" && /Approval already exists/i.test(error.message))
        return blocked(
          "existing_approval",
          "An approval request already exists for this quotation.",
        );
      if (error.code === "CONFLICT" || error.code === "INVALID_STATE")
        return blocked(
          "conflict",
          "The quotation changed while confirming. Prepare a fresh review.",
        );
      if (error.code === "FORBIDDEN") return unavailable();
    }
    if (error instanceof AdminError) {
      if (error.code === "CONFLICT")
        return blocked(
          "conflict",
          "The quotation changed while confirming. Prepare a fresh review.",
        );
      if (error.code === "FORBIDDEN" || error.code === "OUTSIDE_SCOPE") return unavailable();
    }
    throw error;
  }
}

async function visibleSnapshots(
  db: Queryable,
  auth: RequestAuthorization,
  snapshots: ApprovalSnapshot[],
) {
  const owner = auth.actor.profileId;
  const subjects = await guidedQuoteSubjects(db, auth, snapshots);
  const clients = snapshots.filter((q) => q.client_id).map((q) => q.id);
  const denied = clients.length ? await renewalOwnership(db, owner, clients) : new Set<string>();
  return snapshots.filter(
    (q) =>
      q.sales_brief_id &&
      q.brief_owner === owner &&
      quoteReadAllowed(auth, owner, q) &&
      briefReadAllowed(auth, owner, q.sales_brief_id) &&
      subjects.has(q.id) &&
      !denied.has(q.id),
  );
}

/** Receipt readers bind to an exact approval, even when its family has later history. */
export async function guidedApprovalReceipts(
  db: Queryable,
  owner: string,
  approvalIds: readonly string[],
) {
  if (!approvalIds.length || leadConfig()?.owner !== owner) return [];
  const { rows } = await db.query<ReviewRow>(
    `select ${REVIEW_COLUMNS} from guided_quote_approval_reviews r
       where r.owner_id=$1 and r.approval_id=any($2::uuid[]) and r.state='confirmed'`,
    [owner, approvalIds],
  );
  if (!rows.length) return [];
  const access = await readOnlyAccess(owner, db);
  if (!access) return [];
  const snapshots = await approvalSnapshots(
    db,
    owner,
    rows.map((row) => row.quote_id),
  );
  const visible = new Set((await visibleSnapshots(db, access.auth, snapshots)).map((q) => q.id));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const receipts: GuidedApprovalReceipt[] = [];
  for (const link of await receiptLinks(db, owner, [...byId.keys()])) {
    const review = byId.get(link.review_id);
    if (
      !review ||
      !visible.has(review.quote_id) ||
      !approvalViewAllowed(access.auth, {
        id: link.approval_id,
        assigned_to: link.approval_assigned_to,
      })
    )
      continue;
    const confirmation = verifyReceiptLink(review, link);
    if (confirmation) receipts.push(confirmation.receipt);
  }
  return receipts;
}

export async function getGuidedApprovalReceiptForApproval(
  db: Queryable,
  approvalId: string,
): Promise<GuidedApprovalReceipt | null> {
  const owner = leadConfig()?.owner;
  return owner ? ((await guidedApprovalReceipts(db, owner, [approvalId]))[0] ?? null) : null;
}

/**
 * One transaction-local projection. Only the configured, freshly authorized Sales
 * owner can read these rows. No cached answers or authorizations leave this call.
 */
export async function guidedApprovalBatch(
  db: Queryable,
  quoteIds: readonly string[],
  includeReadiness = false,
) {
  return loadApprovalBatch(db, quoteIds, includeReadiness);
}

function pendingManagerReady(
  quote: ApprovalSnapshot,
  link: ReceiptLinkRow,
  receipt: GuidedApprovalReceipt,
  authorized: boolean,
) {
  if (
    !guidedQuoteDecisionEnabled() ||
    quote.status !== "pending_approval" ||
    quote.total_value === null ||
    !quote.stored_digest ||
    !quote.review_brief_version ||
    !quote.current_brief_version ||
    !Array.isArray(quote.pricing)
  )
    return false;
  const scope = scopeSchema.safeParse(quote.scope);
  if (!scope.success) return false;
  return managerReadiness(
    {
      ...quote,
      digest: quote.stored_digest,
      total_value: quote.total_value,
      current_brief_version: quote.current_brief_version,
      brief_version: quote.review_brief_version,
      customer_name: quote.scope_customer,
      effective:
        quote.existing_approval === link.approval_id &&
        !link.superseded_by &&
        !quote.accepted_quote_id &&
        !quote.issued_version_id &&
        !quote.accepted_version_id &&
        !quote.approved_by &&
        receipt.quoteNumber === quote.number &&
        receipt.currency === quote.currency,
      context_digest: receipt.digest,
      context_total: String(receipt.total),
      approval_status: link.approval_status,
    },
    scope.data.currency,
    authorized,
  ).pendingReady;
}

type ApprovalInputs = {
  approvals: Map<string, ListedApproval>;
  snapshots: ApprovalSnapshot[];
  reviewers: Awaited<ReturnType<typeof guidedReviewers>>;
};

async function loadApprovalBatch(
  db: Queryable,
  quoteIds: readonly string[],
  includeReadiness: boolean,
  options: {
    inputs?: ApprovalInputs;
    status?: { quote: ApprovalSnapshot; evidence?: QuotationStatusEvidence };
    history?: boolean;
  } = {},
) {
  const { inputs, status, history } = options;
  const reviews = new Map<string, GuidedApprovalReviewView>();
  const ready = new Set<string>();
  const deniedRequests = new Set<string>();
  const deniedApprovals = new Set<string>();
  const result = { reviews, ready, deniedRequests, deniedApprovals };
  const owner = leadConfig()?.owner;
  if (!quoteIds.length || !owner) return result;

  const { rows } = status
    ? { rows: status.quote.exact_review ? [status.quote.exact_review] : [] }
    : await db.query<ReviewRow>(
        `select distinct on (r.quote_id) ${REVIEW_COLUMNS}
       from guided_quote_approval_reviews r
      where r.owner_id=$1 and r.quote_id=any($2::uuid[])
        and ((r.state='confirmed' and ($3::uuid[] is null or r.approval_id=any($3))) or (r.state='pending' and r.expires_at>clock_timestamp()))
      order by r.quote_id,(r.state='confirmed') desc,r.created_at desc,r.id desc`,
        [
          owner,
          quoteIds,
          inputs
            ? inputs.snapshots.flatMap((q) => (q.existing_approval ? [q.existing_approval] : []))
            : null,
        ],
      );
  if (!rows.length && !includeReadiness && !status) return result;
  const access = await readOnlyAccess(
    owner,
    db,
    rows.filter((r) => r.state === "confirmed").map((r) => r.reviewer_id),
  );
  if (!access) return result;
  const { auth } = access;
  const byQuote = new Map(rows.map((review) => [review.quote_id, review]));
  const snapshots =
    (status ? [status.quote] : inputs?.snapshots) ??
    (await approvalSnapshots(
      db,
      owner,
      includeReadiness || status ? quoteIds : [...byQuote.keys()],
    ));
  const visible = await visibleSnapshots(db, access.auth, snapshots);
  if (!visible.length) return result;
  const reviewers =
    inputs?.reviewers ??
    (await guidedReviewers(
      db,
      owner,
      visible.map((q) => q.id),
    ));
  const confirmedIds = rows
    .filter((review) => review.state === "confirmed")
    .map((review) => review.id);
  const links = new Map(
    (confirmedIds.length ? await receiptLinks(db, owner, confirmedIds) : []).map((row) => [
      row.review_id,
      row,
    ]),
  );

  const issues = await batchIssueStates(db, auth, visible);
  for (const quote of visible) {
    const review = byQuote.get(quote.id);
    const reviewer = reviewers.guided.get(quote.id) ?? null;
    const issue = issues.get(quote.id);
    const statusEvidence = {
      issue: issue ? { current: !!issue.currentIssued, version: issue.version } : null,
      expired:
        quote.status === "expired" ||
        (!!quote.valid_until &&
          (!quote.valid_today || quote.valid_until < localDay(new Date(), "Asia/Singapore"))),
    };
    if (status && quote.existing_approval && quote.existing_approval !== review?.approval_id) {
      const approval = await approvalById(db, quote.existing_approval);
      if (!approval || !approvalViewAllowed(auth, approval)) continue;
    }
    if (review?.state === "confirmed") {
      const link = links.get(review.id);
      if (!link) continue;
      if (
        !approvalViewAllowed(auth, { id: link.approval_id, assigned_to: link.approval_assigned_to })
      ) {
        // A visibility denial must not fall through to legacy manager routing.
        deniedApprovals.add(link.approval_id);
        continue;
      }
      if (status && mappedApprovalStatus(link.approval_status) === "none") continue;
      const confirmation = verifyReceiptLink(review, link);
      if (!confirmation) continue;
      const authorized =
        reviewer?.id === review.reviewer_id &&
        reviewerCanAccessDecision(access.authorizations.get(review.reviewer_id), link.approval_id);
      if (status && !authorized) continue;
      const includeReviewer =
        !quote.promotion_changed &&
        (history
          ? authorized && !link.superseded_by
          : pendingManagerReady(quote, link, confirmation.receipt, authorized));
      if (status) status.evidence = statusEvidence;
      inputs?.approvals.set(link.approval_id, {
        id: link.approval_id,
        status: link.approval_status,
        assigned_to: link.approval_assigned_to,
        reviewer_notes: link.reviewer_notes,
        decision_id: link.decision_id,
      });
      const view = await reviewView(db, review, auth, undefined, {
        confirmation,
        issuance: issue,
        reviewer: includeReviewer ? reviewer : null,
        decisionReceiptId: link.decision_id ?? undefined,
        approval: {
          id: link.approval_id,
          status: link.approval_status,
          assigned_to: link.approval_assigned_to,
          reviewer_notes: link.reviewer_notes,
        },
      });
      if (view) reviews.set(quote.id, view);
      continue;
    }
    if (status) status.evidence = statusEvidence;
    if (!quoteRequestAllowed(auth, owner, quote)) {
      deniedRequests.add(quote.id);
      continue;
    }
    // Reuse the same snapshot and digest even if an old preparation no longer
    // matches and the replacement needs a fresh preparation.
    const evidence = readyEvidence(quote, reviewer, review);
    if (includeReadiness && (evidence.ok || (review && readyEvidence(quote, reviewer).ok)))
      ready.add(quote.id);
    if (!review || review.expired || !evidence.ok) continue;
    const view = await reviewView(
      db,
      review,
      auth,
      { summary: evidence.summary, quoteStatus: quote.status },
      { approval: null, reviewer, confirmation: null },
    );
    if (view?.state === "pending") reviews.set(quote.id, view);
  }
  return result;
}

type ListedApproval = Pick<ApprovalRow, "id" | "status" | "assigned_to" | "reviewer_notes"> & {
  decision_id: string | null;
};
export type RenewalApproval = {
  managerReady: boolean;
  canRequest: boolean;
  digest: string | null;
  reviewer: Evidence["reviewer"] | null;
  approval: ListedApproval | null;
  review: GuidedApprovalReviewView | null;
};

/** Reuse the exact snapshots and reviewer choices for the renewal summary,
 * progress and guided fields. Unguided approvals still need their own decision. */
export async function renewalApprovalBatch(
  db: Queryable,
  auth: RequestAuthorization,
  quoteIds: readonly string[],
  withReviews: boolean,
) {
  const result = new Map<string, RenewalApproval>();
  const owner = auth.actor.profileId;
  if (!quoteIds.length || leadConfig()?.owner !== owner) return result;
  const snapshots = await approvalSnapshots(db, owner, quoteIds);
  const reviewers = await guidedReviewers(
    db,
    owner,
    snapshots.map((q) => q.id),
  );
  const approvals = new Map<string, ListedApproval>();
  const batch = withReviews
    ? await loadApprovalBatch(db, quoteIds, false, { inputs: { snapshots, reviewers, approvals } })
    : null;
  // Legacy and unavailable confirmations still need a visibility-checked
  // approval status. Avoid rereading the ones verified through receiptLinks.
  const missing = snapshots.flatMap((q) =>
    q.existing_approval && !approvals.has(q.existing_approval) ? [q.existing_approval] : [],
  );
  if (missing.length) {
    const { rows } = await db.query<ListedApproval>(
      `select a.id,a.status,a.assigned_to,a.reviewer_notes,
         (select id from command_receipts where scope=$2 and actor_id=a.assigned_to and idempotency_key=a.id::text
           and result is not null and result->>'approvalId'=a.id::text
           and result->>'quoteId'=a.context_data->>'quote_id' and result->>'decision'=a.status
           order by created_at desc,id desc limit 1) decision_id
       from human_approvals a where a.id=any($1::uuid[]) and a.approval_type='quote_send'`,
      [missing, GUIDED_DECISION_SCOPE],
    );
    for (const row of rows) approvals.set(row.id, row);
  }
  const legacy = await guidedManagerLinks(
    db,
    owner,
    snapshots.flatMap((q) =>
      q.status === "pending_approval" && q.existing_approval && !batch?.reviews.get(q.id)?.receipt
        ? [{ quote: q.id, id: q.existing_approval }]
        : [],
    ),
  );
  for (const quote of snapshots) {
    const review = batch?.reviews.get(quote.id) ?? null;
    const approval = quote.existing_approval ? approvals.get(quote.existing_approval) : null;
    result.set(quote.id, {
      canRequest: quoteRequestAllowed(auth, owner, quote) && !batch?.deniedRequests.has(quote.id),
      managerReady:
        !!approval &&
        (review?.receipt
          ? review.current.managerUrl === guidedManagerReviewUrl(approval.id)
          : !!legacy.get(approval.id)?.ready),
      digest: quote.current_digest,
      reviewer: reviewers.eligible.get(quote.id) ?? null,
      approval: approval ?? null,
      review,
    });
  }
  return result;
}

type QuotationStatusEvidence = {
  expired: boolean;
  issue: { current: boolean; version: number } | null;
};

/** Select one owned number and its review in the same snapshot, including
 * inactive history so stale preparations cannot appear as ordinary drafts. */
export async function readGuidedApprovalStatusEvidence(
  db: Queryable,
  owner: string,
  number: string,
) {
  if (leadConfig()?.owner !== owner) return null;
  const matches = await approvalSnapshots(db, owner, number);
  if (matches.length !== 1) return null;
  const [quote] = matches;
  const status: { quote: ApprovalSnapshot; evidence?: QuotationStatusEvidence } = { quote };
  const { reviews } = await loadApprovalBatch(db, [quote.id], false, { status });
  if (!status.evidence) return null;
  return {
    ...status.evidence,
    quote: { status: quote.status as QuoteStatus, has_review: !!quote.has_review },
    review: reviews.get(quote.id) ?? null,
  };
}

export async function getGuidedApprovalReviewForQuote(
  db: Queryable,
  owner: string,
  quoteId: string,
): Promise<GuidedApprovalReviewView | null> {
  if (leadConfig()?.owner !== owner) return null;
  // Replay the confirmed review just as the owner history page does.
  // Actionable readers use the current manager projection instead.
  return (
    (await loadApprovalBatch(db, [quoteId], false, { history: true })).reviews.get(quoteId) ?? null
  );
}
