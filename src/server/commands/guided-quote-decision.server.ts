import { localDay } from "@/lib/sales-briefing";
import type { Profile } from "@/lib/types";
import { scopeSchema, type Scope } from "@/lib/sales-scope";
import { AdminError } from "@/lib/admin/errors";
import {
  loadAuthorizationForProfile,
  loadProfileAuthorizations,
  type RequestAuthorization,
  requireResolvedCapability,
} from "@/server/auth/authorization.server";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { decideApprovalInTransaction } from "@/server/repositories/approvals";
import { updateQuoteLifecycle } from "@/server/repositories/quotes";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import {
  activePilotReviewer,
  assertGuidedQuoteReady,
  pilotAssignments,
  reviewerCandidates,
  quoteReviewerPilotEnabled,
  promotionOpportunityChangedSql,
  salesDigestSql,
  type GuidedQuote,
} from "./sales-guard.server";

export const GUIDED_DECISION_SCOPE = "quote.guided_decision";
export const guidedManagerReviewUrl = (approvalId: string) =>
  "https://clientops-uat-20260930.vercel.app/api/guided-quote-approval?id=" + approvalId;
export type GuidedDecisionChoice = "approve" | "reject";
export type GuidedQuoteDecisionResult = {
  receiptId: string;
  approvalId: string;
  quoteId: string;
  decision: "approved" | "rejected";
  notes: string;
  decidedAt: string;
  reviewerId: string;
};

export function guidedQuoteDecisionEnabled() {
  return quoteReviewerPilotEnabled() && process.env.CLIENTOPS_GUIDED_QUOTE_DECISIONS === "true";
}

function unavailable(message = "Guided quotation decision unavailable"): never {
  throw new AdminError("FORBIDDEN", message);
}
function checkedNotes(raw: string | undefined) {
  const notes = (raw ?? "").trim();
  if (
    notes.length > 800 ||
    [...notes].some((ch) => {
      const code = ch.charCodeAt(0);
      return (
        (code < 32 && ![9, 10, 13].includes(code)) ||
        code === 127 ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
      );
    })
  )
    throw new AdminError("VALIDATION_FAILED", "Check the manager notes");
  return notes;
}
function contextValue(approval: { context_data: unknown }, key: string) {
  const context = approval.context_data;
  return context && typeof context === "object" && !Array.isArray(context)
    ? (context as Record<string, unknown>)[key]
    : undefined;
}

export async function decideGuidedQuote(input: {
  approvalId: string;
  actor: string;
  decision: GuidedDecisionChoice;
  notes?: string;
  expectedVersion: number;
  expectedDigest: string;
}): Promise<GuidedQuoteDecisionResult> {
  if (!guidedQuoteDecisionEnabled()) unavailable();
  const notes = checkedNotes(input.notes);
  if (input.decision === "reject" && !notes) {
    throw new AdminError("VALIDATION_FAILED", "A rejection reason is required");
  }
  if (
    !/^[0-9a-f]{64}$/.test(input.expectedDigest) ||
    !Number.isInteger(input.expectedVersion) ||
    input.expectedVersion < 0
  )
    throw new AdminError("VALIDATION_FAILED", "Review the current quotation");

  return transaction(async (db) => {
    const claim = await claimCommandReceipt<GuidedQuoteDecisionResult>(db, {
      scope: GUIDED_DECISION_SCOPE,
      actorId: input.actor,
      idempotencyKey: input.approvalId,
      payload: {
        approvalId: input.approvalId,
        decision: input.decision,
        notes,
        expectedVersion: input.expectedVersion,
        expectedDigest: input.expectedDigest,
      },
    });
    if (claim.kind === "replay") return claim.result;

    const approval = await queryOne<{
      id: string;
      approval_type: string;
      status: string;
      requested_by: string | null;
      assigned_to: string | null;
      row_version: number;
      context_data: unknown;
    }>(
      "select id,approval_type,status,requested_by,assigned_to,row_version,context_data from human_approvals where id=$1 for update",
      [input.approvalId],
      db,
    );
    if (
      !approval ||
      approval.approval_type !== "quote_send" ||
      approval.status !== "pending" ||
      !approval.requested_by ||
      approval.assigned_to !== input.actor ||
      approval.requested_by === input.actor ||
      approval.row_version !== input.expectedVersion
    )
      unavailable("Open the current assigned manager review");

    const quoteId = contextValue(approval, "quote_id");
    if (typeof quoteId !== "string") unavailable();
    const quote = await queryOne<GuidedQuote>(
      "select q.* from quotes q where q.id=$1 for update of q",
      [quoteId],
      db,
    );
    if (
      !quote ||
      !quote.sales_brief_id ||
      quote.created_by !== approval.requested_by ||
      quote.status !== "pending_approval" ||
      quote.issued_version_id ||
      quote.accepted_version_id ||
      quote.approved_by
    )
      unavailable("The quotation is no longer awaiting this decision");

    const reviewer = await activePilotReviewer(db, approval.requested_by, quote.id);
    if (!reviewer || reviewer.id !== input.actor)
      unavailable("The reviewer assignment is no longer active");
    const family = await assertGuidedQuoteReady(db, quote);
    if (
      input.expectedDigest !== family.digest ||
      contextValue(approval, "sales_digest") !== family.digest ||
      contextValue(approval, "quote_number") !== quote.number ||
      Number(contextValue(approval, "total_value")) !== Number(quote.total_value) ||
      contextValue(approval, "currency") !== quote.currency
    )
      unavailable("The quotation changed. Ask the salesperson for a fresh review");

    const profile = await queryOne<Profile>(
      "select * from profiles where id=$1",
      [input.actor],
      db,
    );
    if (!profile) unavailable();
    const authorization = await loadAuthorizationForProfile(profile, db);
    for (const capability of ["approvals.decide", "quotes.approve"] as const) {
      try {
        requireResolvedCapability(authorization, capability, {
          resourceType: "human_approval",
          resourceId: approval.id,
          ownerProfileId: approval.assigned_to ?? undefined,
        });
      } catch {
        unavailable();
      }
    }

    const decided = await decideApprovalInTransaction(db, authorization, {
      id: approval.id,
      decision: input.decision === "approve" ? "approved" : "rejected",
      notes: notes || undefined,
      expectedVersion: input.expectedVersion,
    });
    if (decided.status !== (input.decision === "approve" ? "approved" : "rejected")) unavailable();
    await updateQuoteLifecycle(
      quote.id,
      input.decision === "approve"
        ? { status: "approved", approved_by: input.actor }
        : { status: "rejected" },
      db,
    );
    const decidedAt = new Date(decided.decided_at ?? Date.now()).toISOString();
    const result: GuidedQuoteDecisionResult = {
      receiptId: claim.id,
      approvalId: approval.id,
      quoteId: quote.id,
      decision: input.decision === "approve" ? "approved" : "rejected",
      notes,
      decidedAt,
      reviewerId: input.actor,
    };
    await completeCommandReceipt(db, claim.id, result);
    return result;
  });
}

type PricingLine = {
  service: string;
  description: string;
  quantity: number;
  discount: number;
  reason: string;
  standard: number | null;
  gross: number;
  net: number;
  total: number;
  exception: boolean;
};
type ReviewRow = {
  effective: boolean;
  context_digest: string | null;
  context_total: string | null;
  valid_today: boolean;
  approval_id: string;
  approval_status: string;
  row_version: number;
  requested_by: string;
  assigned_to: string;
  reviewer_name: string;
  reviewer_role: string;
  reviewer_status: string;
  reviewer_blocked: boolean;
  assignment_id: string;
  assignment_reviewer: string;
  assignment_revoked_at: string | null;
  promotion_changed: boolean;
  owner_role: string;
  owner_status: string;
  quote_id: string;
  number: string;
  quote_status: string;
  currency: string;
  total_value: string | number;
  valid_until: string | null;
  business_unit: string | null;
  approved_by: string | null;
  issued_version_id: string | null;
  payment_terms: string | null;
  pricing: unknown;
  digest: string;
  brief_version: number;
  current_brief_version: number;
  replaces_id: string | null;
  issued_quote_id: string | null;
  scope: unknown;
  customer_name: string | null;
  company: string | null;
  created_at: string;
  decided_at: string | null;
  notes: string | null;
  decision_receipt_id: string | null;
};
export type GuidedQuoteReview = {
  approvalId: string;
  approvalStatus: string;
  rowVersion: number;
  requestedBy: string;
  assignedTo: string;
  reviewer: { id: string; name: string; activeManager: boolean; blocked: boolean };
  assignmentRevoked: boolean;
  ownerActive: boolean;
  quoteId: string;
  number: string;
  quoteStatus: string;
  company: string;
  businessUnit: string;
  currency: string;
  total: number;
  validUntil: string | null;
  issuedVersionId: string | null;
  approvedBy: string | null;
  paymentTerms: string;
  scope: Scope;
  pricing: PricingLine[];
  briefVersion: number;
  digest: string;
  stale: boolean;
  pendingReady: boolean;
  createdAt: string;
  decidedAt: string | null;
  notes: string | null;
  decisionReceiptId: string | null;
};

export async function guidedQuoteReview(
  db: Queryable,
  approvalId: string,
): Promise<GuidedQuoteReview | null> {
  return (await guidedQuoteReviews(db, [approvalId])).get(approvalId) ?? null;
}

async function guidedQuoteReviews(db: Queryable, approvalIds: readonly string[]) {
  const { rows } = await db.query<ReviewRow & { current_digest: string }>(
    `select a.id approval_id,a.status approval_status,a.row_version,a.requested_by,a.assigned_to,
 a.context_data->>'sales_digest' context_digest,a.context_data->>'total_value' context_total,
 coalesce(q.valid_until >= (clock_timestamp() at time zone 'Asia/Singapore')::date,false) valid_today,
 (a.superseded_by is null and a.id=(select h.id from human_approvals h where h.approval_type='quote_send'
   and h.context_data->>'quote_id'=q.id::text order by h.created_at desc,h.id desc limit 1)
   and q.created_by=a.requested_by and b.created_by=q.created_by and b.accepted_quote_id is null
   and q.issued_version_id is null and q.accepted_version_id is null and q.approved_by is null
   and a.context_data->>'quote_number'=q.number and a.context_data->>'currency'=q.currency
   and a.context_data->>'total_value' is not null) effective,
 m.name reviewer_name,m.role reviewer_role,m.status reviewer_status,
 exists(select 1 from permission_overrides o where o.profile_id=m.id and o.effect='deny' and o.capability in ('quotes.view','approvals.view','quotes.approve','approvals.decide') and o.revoked_at is null and (o.expires_at is null or o.expires_at>now()) and (o.resource_id is null or o.resource_id::text=a.context_data->>'quote_id')) reviewer_blocked,
 assignment.id assignment_id,assignment.reviewer_id assignment_reviewer,assignment.revoked_at assignment_revoked_at,
 owner.role owner_role,owner.status owner_status,
 q.id quote_id,q.number,q.status quote_status,q.currency,q.total_value,q.valid_until::text valid_until,q.business_unit,q.approved_by,q.issued_version_id,q.payment_terms,
 r.pricing,r.digest,r.brief_version,b.version current_brief_version,r.replaces_id,b.issued_quote_id,v.scope-'customer_name' scope,v.scope->>'customer_name' customer_name,
 coalesce(l.company_name,c.company_name) company,a.created_at,a.decided_at,a.reviewer_notes notes,
 ${promotionOpportunityChangedSql()} promotion_changed,
 receipt.id decision_receipt_id, ${salesDigestSql} current_digest
 from human_approvals a
 join quotes q on q.id::text=a.context_data->>'quote_id'
 join profiles owner on owner.id=a.requested_by
 join sales_quote_reviews r on r.quote_id=q.id and r.brief_id=q.sales_brief_id
 join sales_briefs b on b.id=r.brief_id
 join sales_brief_versions v on v.brief_id=b.id and v.version=r.brief_version
 left join leads l on l.id=b.lead_id left join clients c on c.id=b.client_id
 join lateral(select id,reviewer_id,revoked_at from sales_quote_reviewer_assignments
   where owner_id=a.requested_by and quote_id=q.id order by (revoked_at is null) desc,assigned_at desc,id desc limit 1) assignment on true
 join profiles m on m.id=assignment.reviewer_id
 left join command_receipts receipt on receipt.scope=$2 and receipt.actor_id=a.assigned_to
   and receipt.idempotency_key=a.id::text and receipt.result is not null
 where a.id=any($1::uuid[]) and a.approval_type='quote_send'`,
    [approvalIds, GUIDED_DECISION_SCOPE],
  );
  return new Map(rows.map((row) => [row.approval_id, guidedReviewView(row)]));
}

// Both the stored submission snapshot and legacy approval views use this
// predicate. A current assignment is independent of the historical receipt.
export function managerReadiness(
  row: Pick<
    ReviewRow,
    | "promotion_changed"
    | "current_brief_version"
    | "brief_version"
    | "digest"
    | "replaces_id"
    | "issued_quote_id"
    | "currency"
    | "company"
    | "customer_name"
    | "valid_today"
    | "valid_until"
    | "effective"
    | "context_digest"
    | "context_total"
    | "total_value"
    | "approval_status"
    | "quote_status"
  > & { current_digest: string | null },
  scopeCurrency: string,
  assignmentActive: boolean,
) {
  const stale =
    row.promotion_changed ||
    row.current_brief_version !== row.brief_version ||
    row.digest !== row.current_digest ||
    row.replaces_id !== row.issued_quote_id ||
    row.currency !== scopeCurrency ||
    row.company !== row.customer_name ||
    !row.valid_today ||
    !row.valid_until ||
    row.valid_until < localDay(new Date(), "Asia/Singapore");
  const pendingReady =
    row.effective === true &&
    row.context_digest === row.current_digest &&
    Number(row.context_total) === Number(row.total_value) &&
    row.approval_status === "pending" &&
    row.quote_status === "pending_approval" &&
    assignmentActive &&
    !stale;

  return { stale, pendingReady };
}

function guidedReviewView(row: ReviewRow & { current_digest: string }): GuidedQuoteReview | null {
  const scope = scopeSchema.safeParse(row.scope);
  if (!scope.success || !Array.isArray(row.pricing)) return null;
  const activeManager =
    row.reviewer_role === "manager" && row.reviewer_status === "active" && !row.reviewer_blocked;
  const ownerActive = row.owner_role === "sales" && row.owner_status === "active";
  const { stale, pendingReady } = managerReadiness(
    row,
    scope.data.currency,
    activeManager &&
      ownerActive &&
      !row.assignment_revoked_at &&
      row.assignment_reviewer === row.assigned_to,
  );
  return {
    approvalId: row.approval_id,
    approvalStatus: row.approval_status,
    rowVersion: row.row_version,
    requestedBy: row.requested_by,
    assignedTo: row.assigned_to,
    reviewer: {
      id: row.assignment_reviewer,
      name: row.reviewer_name,
      activeManager: row.reviewer_role === "manager" && row.reviewer_status === "active",
      blocked: row.reviewer_blocked,
    },
    assignmentRevoked: !!row.assignment_revoked_at,
    ownerActive,
    quoteId: row.quote_id,
    number: row.number,
    quoteStatus: row.quote_status,
    company: row.company ?? "Client enquiry",
    businessUnit: row.business_unit ?? "Quotation",
    currency: row.currency,
    total: Number(row.total_value),
    validUntil: row.valid_until,
    issuedVersionId: row.issued_version_id,
    approvedBy: row.approved_by,
    paymentTerms: row.payment_terms ?? "See quotation",
    scope: scope.data,
    pricing: row.pricing as PricingLine[],
    briefVersion: row.brief_version,
    digest: row.digest,
    stale,
    pendingReady,
    createdAt: new Date(row.created_at).toISOString(),
    decidedAt: row.decided_at ? new Date(row.decided_at).toISOString() : null,
    notes: row.notes,
    decisionReceiptId: row.decision_receipt_id,
  };
}

export async function getGuidedQuoteReview(approvalId: string) {
  return transaction((db) => guidedQuoteReview(db, approvalId));
}

export async function guidedManagerLinkReady(
  db: Queryable,
  owner: string,
  quoteId: string,
  approvalId: string,
) {
  return (
    (await guidedManagerLinks(db, owner, [{ quote: quoteId, id: approvalId }])).get(approvalId) ?? {
      pilot: false as const,
      ready: false as const,
    }
  );
}

export function reviewerCanAccessDecision(
  auth: RequestAuthorization | undefined,
  approvalId: string,
) {
  if (!auth || auth.actor.status !== "active" || auth.actor.role !== "manager") return false;
  try {
    for (const capability of [
      "quotes.view",
      "approvals.view",
      "quotes.approve",
      "approvals.decide",
    ] as const)
      requireResolvedCapability(auth, capability, {
        resourceType: "human_approval",
        resourceId: approvalId,
        ownerProfileId: auth.actor.profileId,
      });
    return true;
  } catch (error) {
    if (error instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(error.code))
      return false;
    throw error;
  }
}

/** One permission and commercial-readiness policy for every manager action.
 * Discovery also needs to flag revoked pilot assignments for reconciliation. */
export async function guidedManagerLinks(
  db: Queryable,
  owner: string,
  approvals: readonly { quote: string; id: string }[],
) {
  const links = new Map<string, { pilot: true; ready: boolean }>();
  if (!approvals.length || !guidedQuoteDecisionEnabled()) return links;
  const ids = approvals.map((a) => a.quote);
  const assignments = await pilotAssignments(db, owner, ids);
  const candidates = approvals.filter((a) => assignments.has(a.quote));
  if (!candidates.length) return links;
  const guided = (await guidedReviewers(db, owner, ids)).guided;
  const auths = await loadProfileAuthorizations(
    db,
    [...guided.values()].map((r) => r.id),
  );
  const views = await guidedQuoteReviews(
    db,
    candidates.map((a) => a.id),
  );
  for (const { quote, id } of candidates) {
    const view = views.get(id);
    const reviewer = guided.get(quote);
    links.set(id, {
      pilot: true,
      ready:
        !!view &&
        !!reviewer &&
        view.requestedBy === owner &&
        view.quoteId === quote &&
        view.reviewer.id === reviewer.id &&
        view.pendingReady &&
        reviewerCanAccessDecision(auths.get(reviewer.id), id),
    });
  }
  return links;
}

export async function guidedReviewers(db: Queryable, owner: string, ids: readonly string[]) {
  const configured = process.env.CLIENTOPS_GUIDED_QUOTE_REVIEWER;
  const { pilots, managers } = await reviewerCandidates(db, owner, ids);
  const guided = new Map<string, { id: string; name: string }>();
  const eligible = new Map([...pilots, ...managers]);
  for (const [id, pilot] of pilots) {
    if (pilot.id === configured && eligible.get(id)?.id === pilot.id) guided.set(id, pilot);
  }
  return { guided, eligible };
}
