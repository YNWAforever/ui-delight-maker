import { createHash, randomUUID } from "node:crypto";
import { AdminError } from "@/lib/admin/errors";
import {
  changedScopeLabels,
  revisionBasisIssues,
  revisionDelta,
  revisionDraftSchema,
  scopeChanged,
  storedScope,
  tagRevisionLines,
  type RevisionDraft,
} from "@/lib/guided-quotation-revision";
import { calculateSalesOffer, missingScope, type Scope } from "@/lib/sales-scope";
import { nativeCutover } from "@/lib/native-cutover";
import { OperationError } from "@/lib/operations/errors";
import type { Profile } from "@/lib/types";
import {
  loadAuthorizationForProfile,
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { getBusinessUnitQuoteTemplate } from "@/server/repositories/quote-templates";
import { requestQuoteApprovalInTransaction } from "./quote-lifecycle.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { eligibleReviewer, reviewerCandidates, salesDigest } from "./sales-guard.server";
import { denied, saveBrief } from "./sales-brief.server";
import { checkRenewalEdit } from "./renewal-pricing.server";
import { salesCatalog, saveSalesQuote } from "./sales-quote.server";
import { approvalViewAllowed } from "./guided-quote-approval.server";

export const REVISION_SAVE_SCOPE = "sales.guided_quotation.revision.save";
export const REVISION_REQUEST_SCOPE = "sales.guided_quotation.revision.request";
export const revisionPath = (id: string) => "/api/guided-quotation-revision?id=" + id;
export const revisionEnabled = () =>
  nativeCutover() && process.env.CLIENTOPS_GUIDED_QUOTE_REVISIONS === "true";

const originalKeys = (scope: Scope) => scope.deliverables.map((_, index) => "orig-" + index);
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const reviewSchema = {
  safeParse(value: unknown) {
    const parsed = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
    return typeof parsed.expectedState === "string" &&
      /^[a-f0-9]{64}$/.test(parsed.expectedState) &&
      typeof parsed.idempotencyKey === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        parsed.idempotencyKey,
      )
      ? {
          success: true as const,
          data: { expectedState: parsed.expectedState, idempotencyKey: parsed.idempotencyKey },
        }
      : { success: false as const };
  },
};

type FamilyRow = {
  brief_id: string;
  current_brief_version: number;
  issued_quote_id: string | null;
  accepted_quote_id: string | null;
  owner_id: string;
  lead_id: string | null;
  client_id: string | null;
};
type QuoteRow = {
  id: string;
  number: string | null;
  status: string;
  parent_quote_id: string | null;
  business_unit: string | null;
  quote_template_id: string | null;
  valid_until: string | null;
  payment_terms: string | null;
  currency: string;
  total_value: string | number;
  issued_version_id: string | null;
  brief_version: number;
  pricing: unknown;
  digest: string;
  scope: unknown;
  created_at: string;
};
type Outcome = {
  id: string;
  kind: string;
  summary: string | null;
  receipt_id: string;
  created_at: string;
};
type SavedResult = {
  status: "saved";
  sourceQuoteId: string;
  quoteId: string;
  number: string | null;
  total: number;
  mode: "created" | "updated";
  scopeChanged: boolean;
  changedFields: string[];
  deliverableKeys: string[];
  delta: ReturnType<typeof revisionDelta>;
};
type RevisionStatus =
  | "editable_new"
  | "editable_draft"
  | "rejected"
  | "pending_review"
  | "approved_unissued"
  | "change_order_required"
  | "closed"
  | "unavailable"
  | "reconcile";
export type RevisionState = Awaited<ReturnType<typeof loadRevisionState>>;

async function salesContext(db: Queryable, owner: string): Promise<RequestAuthorization> {
  const profile = await queryOne<Profile>(
    "select * from profiles where id=$1 and role='sales' and status='active'",
    [owner],
    db,
  );
  if (!profile) return denied();
  return loadAuthorizationForProfile(profile, db);
}

async function familyFor(db: Queryable, owner: string, id: string, lock: boolean) {
  const family = await queryOne<FamilyRow>(
    `select b.id brief_id,b.version current_brief_version,b.issued_quote_id,b.accepted_quote_id,b.created_by owner_id,b.lead_id,b.client_id
     from quotes q join sales_briefs b on b.id=q.sales_brief_id
     where q.id=$1 and q.created_by=$2 and b.created_by=$2 ${lock ? "for update of b" : ""}`,
    [id, owner],
    db,
  );
  if (!family?.issued_quote_id) return denied();
  return family;
}

const quoteColumns = `q.id,q.number,q.status,q.parent_quote_id,q.business_unit,q.quote_template_id,q.valid_until::text,q.payment_terms,q.currency,q.total_value,q.issued_version_id,
 r.brief_version,r.pricing,r.digest,v.scope,q.created_at`;

async function familyQuotes(db: Queryable, family: FamilyRow) {
  const source = await queryOne<QuoteRow>(
    `select ${quoteColumns} from quotes q
     join sales_quote_reviews r on r.quote_id=q.id and r.brief_id=$2
     join sales_brief_versions v on v.brief_id=r.brief_id and v.version=r.brief_version
     where q.id=$1 and q.sales_brief_id=$2`,
    [family.issued_quote_id, family.brief_id],
    db,
  );
  const latest = await queryOne<QuoteRow>(
    `select ${quoteColumns} from quotes q
     join sales_quote_reviews r on r.quote_id=q.id and r.brief_id=$1
     join sales_brief_versions v on v.brief_id=r.brief_id and v.version=r.brief_version
     where q.sales_brief_id=$1 order by q.created_at desc,q.id desc limit 1`,
    [family.brief_id],
    db,
  );
  return { source, latest };
}

async function latestOutcome(db: Queryable, source: QuoteRow) {
  if (!source.issued_version_id) return null;
  return queryOne<Outcome>(
    `select o.id,o.kind,o.summary,o.receipt_id,o.created_at
     from guided_quotation_outcomes o join guided_quotation_sends s on s.id=o.send_id and s.superseded_at is null
     where s.version_id=$1 and o.superseded_at is null order by o.created_at desc,o.id desc limit 1`,
    [source.issued_version_id],
    db,
  );
}

async function receiptResult(db: Queryable, scope: string, owner: string, quoteId: string) {
  return queryOne<{ id: string; created_at: string; result: Record<string, unknown> }>(
    `select id,created_at,result from command_receipts
     where scope=$1 and actor_id=$2 and result is not null and result->>'quoteId'=$3
     order by created_at desc,id desc limit 1`,
    [scope, owner, quoteId],
    db,
  );
}

async function reviewerFor(
  db: Queryable,
  owner: string,
  quoteId: string,
  status: string,
  auth?: RequestAuthorization,
) {
  if (status === "pending_review" || status === "approved_unissued" || status === "rejected") {
    const row = await queryOne<{
      id: string;
      name: string;
      notes: string | null;
      approval_id: string;
      assigned_to: string | null;
    }>(
      `select p.id,p.name,a.reviewer_notes notes,a.id approval_id,a.assigned_to
       from human_approvals a join profiles p on p.id=a.assigned_to
       where a.approval_type='quote_send' and a.context_data->>'quote_id'=$1
       and a.status in ('pending','escalated','approved','rejected') order by a.created_at desc,a.id desc limit 1`,
      [quoteId],
      db,
    );
    if (row) {
      const canView =
        !!auth && approvalViewAllowed(auth, { id: row.approval_id, assigned_to: row.assigned_to });
      return { id: row.id, name: row.name, notes: canView ? row.notes : null };
    }
  }
  const reviewer = await eligibleReviewer(db, owner, quoteId);
  return reviewer ? { ...reviewer, notes: null } : null;
}

type RevisionInputs = {
  family: FamilyRow;
  source: QuoteRow | null;
  latest: QuoteRow | null;
  outcome: Outcome | null;
  job: { id: string } | null;
  saved: Awaited<ReturnType<typeof receiptResult>>;
  requested: Awaited<ReturnType<typeof receiptResult>>;
  reviewer: Awaited<ReturnType<typeof reviewerFor>>;
};

/** One projection per issued brief. Only the read-only briefing uses this path. */
export async function briefingRevisionStates(
  db: Queryable,
  auth: RequestAuthorization,
  briefIds: readonly string[],
) {
  const states = new Map<string, RevisionState>();
  if (!revisionEnabled() || !briefIds.length) return states;
  const owner = auth.actor.profileId;
  const { rows } = await db.query<
    Omit<RevisionInputs, "reviewer"> & {
      assigned: {
        id: string;
        name: string;
        notes: string | null;
        approval_id: string;
        assigned_to: string;
      } | null;
    }
  >(
    `with revision_families as (
      select b.id brief_id,b.version current_brief_version,b.issued_quote_id,b.accepted_quote_id,
        b.created_by owner_id,b.lead_id,b.client_id
      from sales_briefs b where b.created_by=$1 and b.id=any($2::uuid[]) and b.issued_quote_id is not null
    ), family_quotes as (
      select q.sales_brief_id,${quoteColumns}
      from revision_families f join quotes q on q.sales_brief_id=f.brief_id
      join sales_quote_reviews r on r.quote_id=q.id and r.brief_id=f.brief_id
      join sales_brief_versions v on v.brief_id=r.brief_id and v.version=r.brief_version
    ), replacements as (
      select distinct on (sales_brief_id) * from family_quotes
      order by sales_brief_id,created_at desc,id desc
    )
    select to_jsonb(f) family,to_jsonb(original) source,to_jsonb(latest) latest,
      to_jsonb(outcome) outcome,to_jsonb(job) job,to_jsonb(saved) saved,to_jsonb(requested) requested,
      to_jsonb(assigned) assigned
    from revision_families f
    join family_quotes original on original.id=f.issued_quote_id and original.sales_brief_id=f.brief_id
    join replacements latest on latest.sales_brief_id=f.brief_id
    left join lateral (
      select o.id,o.kind,o.summary,o.receipt_id,o.created_at
      from guided_quotation_outcomes o join guided_quotation_sends s on s.id=o.send_id and s.superseded_at is null
      where s.version_id=original.issued_version_id and o.superseded_at is null order by o.created_at desc,o.id desc limit 1
    ) outcome on true
    left join lateral (
      select j.id from job_sheets j join quotes q on q.id=j.quote_id
      where q.sales_brief_id=f.brief_id order by j.created_at,j.id limit 1
    ) job on true
    left join lateral (
      select id,created_at,result from command_receipts where scope=$3 and actor_id=$1
        and result->>'quoteId'=latest.id::text order by created_at desc,id desc limit 1
    ) saved on true
    left join lateral (
      select id,created_at,result from command_receipts where scope=$4 and actor_id=$1
        and result->>'quoteId'=latest.id::text order by created_at desc,id desc limit 1
    ) requested on true
    left join lateral (
      select p.id,p.name,a.reviewer_notes notes,a.id approval_id,a.assigned_to
      from human_approvals a join profiles p on p.id=a.assigned_to
      where a.approval_type='quote_send' and a.context_data->>'quote_id'=original.id::text
        and a.status in ('pending','escalated','approved','rejected') order by a.created_at desc,a.id desc limit 1
    ) assigned on true`,
    [owner, briefIds, REVISION_SAVE_SCOPE, REVISION_REQUEST_SCOPE],
  );
  const ids = rows.flatMap(({ source, latest }) =>
    source && latest ? [source.id, latest.id] : [],
  );
  const reviewers = await reviewerCandidates(db, owner, ids);
  for (const row of rows) {
    const { source, latest, assigned, family } = row;
    if (!source || !latest) continue;
    const editable = ["draft", "revised", "rejected"].includes(latest.status);
    const selected = editable ? latest.id : source.id;
    const eligible = reviewers.managers.get(selected) ?? reviewers.pilots.get(selected);
    const reviewer =
      assigned &&
      latest.id !== source.id &&
      ["pending_approval", "approved"].includes(latest.status)
        ? {
            id: assigned.id,
            name: assigned.name,
            notes: approvalViewAllowed(auth, {
              id: assigned.approval_id,
              assigned_to: assigned.assigned_to,
            })
              ? assigned.notes
              : null,
          }
        : eligible
          ? { ...eligible, notes: null }
          : null;
    states.set(
      family.brief_id,
      await projectRevision(db, owner, family, row, auth, { ...row, reviewer }),
    );
  }
  return states;
}

/** Read the exact family state. Locks only when the caller already holds a write transaction. */
export async function loadRevisionState(
  db: Queryable,
  owner: string,
  id: string,
  lock = false,
  auth?: RequestAuthorization,
) {
  const family = await familyFor(db, owner, id, lock);
  return projectRevision(db, owner, family, await familyQuotes(db, family), auth);
}

async function projectRevision(
  db: Queryable,
  owner: string,
  family: FamilyRow,
  { source, latest }: Pick<RevisionInputs, "source" | "latest">,
  auth?: RequestAuthorization,
  loaded?: RevisionInputs,
) {
  if (!source || !latest || source.id !== family.issued_quote_id || !source.issued_version_id)
    return emptyRevision(owner, family, "reconcile");
  const original = storedScope(source.scope);
  if (!original) return emptyRevision(owner, family, "reconcile");
  const outcome = loaded ? loaded.outcome : await latestOutcome(db, source);
  const job = loaded
    ? loaded.job
    : await queryOne<{ id: string }>(
        `select id from job_sheets where quote_id in (select id from quotes where sales_brief_id=$1) order by created_at,id limit 1`,
        [family.brief_id],
        db,
      );
  const baseKeys = originalKeys(original);
  const originalMeta = {
    quoteId: source.id,
    number: source.number,
    issuedVersionId: source.issued_version_id,
    currency: source.currency,
    total: Number(source.total_value),
    validUntil: source.valid_until,
    paymentTerms: source.payment_terms ?? "See quotation",
    templateId: source.quote_template_id,
    businessUnit: source.business_unit,
    briefVersion: source.brief_version,
    digest: source.digest,
    scope: original,
    customerName:
      source.scope && typeof source.scope === "object" && !Array.isArray(source.scope)
        ? String((source.scope as Record<string, unknown>).customer_name ?? "")
        : "",
    pricing: tagRevisionLines(
      original,
      Array.isArray(source.pricing) ? source.pricing : [],
      baseKeys,
    ),
  };
  const originalOutcome = outcome
    ? {
        id: outcome.id,
        kind: outcome.kind,
        summary: outcome.summary,
        receiptId: outcome.receipt_id,
        createdAt: outcome.created_at,
      }
    : null;
  let status: RevisionStatus = "unavailable";
  let canSave = false;
  let canRequestApproval = false;
  let baseQuoteId = source.id;
  let reviewer: { id: string; name: string; notes?: string | null } | null = null;
  let replacement: null | Record<string, unknown> = null;
  let seed: RevisionDraft | null = null;
  let currentKeys: string[] = baseKeys;
  let savedReceipt: Awaited<ReturnType<typeof receiptResult>> = null;
  let requestReceipt: Awaited<ReturnType<typeof receiptResult>> = null;
  const expired =
    !!source.valid_until &&
    source.valid_until <
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Singapore",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());

  if (family.accepted_quote_id || job) {
    status = latest.id !== source.id ? "change_order_required" : "closed";
    if (latest.id !== source.id)
      replacement = {
        quoteId: latest.id,
        number: latest.number,
        status: latest.status,
        total: Number(latest.total_value),
        parentQuoteId: latest.parent_quote_id,
      };
  } else if (latest.id === source.id) {
    if (outcome?.kind === "changes_requested") {
      status = "editable_new";
      canSave = true;
      reviewer = loaded ? loaded.reviewer : await reviewerFor(db, owner, source.id, status, auth);
      seed = {
        templateId: source.quote_template_id!,
        validUntil: source.valid_until ?? "",
        paymentTerms: source.payment_terms ?? "",
        overBudget: false,
        scope: original,
        prices: original.deliverables
          .filter((item) => item.kind === "priced")
          .map((_, index) => {
            const line = originalMeta.pricing[index];
            return {
              rateId: line?.rateId ?? null,
              expectedRate: line?.standard ?? null,
              unitPrice: line?.gross ?? null,
              discount: line?.discount ?? 0,
              reason: line?.reason ?? "",
            };
          }),
        deliverableKeys: baseKeys,
      };
    }
  } else {
    const existingScope = storedScope(latest.scope);
    if (!existingScope || !latest.parent_quote_id) {
      status = "reconcile";
    } else {
      savedReceipt = loaded
        ? loaded.saved
        : await receiptResult(db, REVISION_SAVE_SCOPE, owner, latest.id);
      requestReceipt = loaded
        ? loaded.requested
        : await receiptResult(db, REVISION_REQUEST_SCOPE, owner, latest.id);
      currentKeys = Array.isArray(savedReceipt?.result.deliverableKeys)
        ? (savedReceipt!.result.deliverableKeys as string[])
        : originalKeys(existingScope);
      if (latest.status === "revised" || latest.status === "draft") {
        status = "editable_draft";
        canSave = true;
        canRequestApproval = true;
        baseQuoteId = latest.id;
      } else if (latest.status === "rejected") {
        status = "rejected";
        canSave = true;
        baseQuoteId = latest.id;
      } else if (latest.status === "pending_approval") status = "pending_review";
      else if (latest.status === "approved") status = "approved_unissued";
      else status = "reconcile";
      reviewer = loaded
        ? loaded.reviewer
        : await reviewerFor(
            db,
            owner,
            baseQuoteId,
            status === "editable_draft" || status === "rejected" ? "draft" : status,
            auth,
          );
      const pricedLines = Array.isArray(latest.pricing) ? latest.pricing : [];
      const currentDelta = savedReceipt?.result.delta as
        | ReturnType<typeof revisionDelta>
        | undefined;
      const currentPricing = tagRevisionLines(existingScope, pricedLines, currentKeys);
      replacement = {
        quoteId: latest.id,
        number: latest.number,
        status: latest.status,
        total: Number(latest.total_value),
        validUntil: latest.valid_until,
        paymentTerms: latest.payment_terms,
        templateId: latest.quote_template_id,
        parentQuoteId: latest.parent_quote_id,
        digest: latest.digest,
        briefVersion: latest.brief_version,
        saveReceipt: savedReceipt?.id ?? null,
        requestReceipt: requestReceipt?.id ?? null,
        delta: currentDelta ?? null,
      };
      if (canSave && latest.quote_template_id && latest.valid_until && latest.payment_terms)
        seed = {
          templateId: latest.quote_template_id,
          validUntil: latest.valid_until,
          paymentTerms: latest.payment_terms,
          overBudget:
            !!currentDelta?.over_budget ||
            Number(latest.total_value) > (existingScope.budget ?? Number.POSITIVE_INFINITY),
          scope: existingScope,
          prices: pricedLines.map((line, index) => {
            const item = currentPricing[index];
            const raw = line as Record<string, unknown>;
            return {
              rateId: item?.rateId ?? null,
              expectedRate:
                item?.standard ?? (raw.expectedRate == null ? null : Number(raw.expectedRate)),
              unitPrice: item?.gross ?? (raw.unitPrice == null ? null : Number(raw.unitPrice)),
              discount: item?.discount ?? 0,
              reason: item?.reason ?? "",
            };
          }),
          deliverableKeys: currentKeys,
        };
    }
  }
  const binding = sha([
    "revision-state-v1",
    owner,
    family.brief_id,
    family.issued_quote_id,
    family.accepted_quote_id,
    family.current_brief_version,
    source.issued_version_id,
    source.digest,
    source.brief_version,
    outcome?.id ?? null,
    outcome?.receipt_id ?? null,
    status,
    latest.id,
    latest.status,
    latest.digest,
    latest.brief_version,
    reviewer?.id ?? null,
    job?.id ?? null,
  ]);
  return {
    status,
    binding,
    enabled: true as const,
    briefId: family.brief_id,
    ownerId: owner,
    original: originalMeta,
    originalOutcome,
    expired,
    replacement,
    seed,
    deliverableKeys: currentKeys,
    reviewer:
      status === "editable_new" || status === "editable_draft" || status === "rejected"
        ? reviewer
        : null,
    assignedReviewer: reviewer,
    canSave,
    canRequestApproval,
    savedReceipt: savedReceipt
      ? { id: savedReceipt.id, result: savedReceipt.result, createdAt: savedReceipt.created_at }
      : null,
    requestReceipt: requestReceipt
      ? {
          id: requestReceipt.id,
          result: requestReceipt.result,
          createdAt: requestReceipt.created_at,
        }
      : null,
    revisionUrl: "https://clientops-uat-20260930.vercel.app" + revisionPath(source.id),
    currentBriefVersion: family.current_brief_version,
  };
}

function emptyRevision(owner: string, family: FamilyRow, status: RevisionStatus) {
  return {
    status,
    binding: sha(["revision-unavailable", owner, family.brief_id, status]),
    enabled: true as const,
    briefId: family.brief_id,
    ownerId: owner,
    original: null,
    originalOutcome: null,
    expired: false,
    replacement: null,
    seed: null,
    deliverableKeys: [] as string[],
    reviewer: null,
    assignedReviewer: null,
    canSave: false,
    canRequestApproval: false,
    savedReceipt: null,
    requestReceipt: null,
    revisionUrl: "",
    currentBriefVersion: family.current_brief_version,
  };
}

async function candidateState(
  db: Queryable,
  owner: string,
  id: string,
  raw: RevisionDraft,
  lock = false,
) {
  const parsed = revisionDraftSchema.safeParse(raw);
  if (!parsed.success)
    throw new OperationError("INVALID_INPUT", "Review the scope, prices and deliverable rows.");
  const candidate = parsed.data;
  const state = await loadRevisionState(db, owner, id, lock);
  if (!state.original || !state.briefId) return denied();
  const original = state.original;
  const current = state.seed;
  if (!current)
    throw new OperationError("INVALID_STATE", "This quotation cannot be revised in this state.");
  if (!["editable_new", "editable_draft", "rejected"].includes(state.status))
    throw new OperationError("INVALID_STATE", "This replacement is no longer editable.");

  const scope = candidate.scope;
  const scopeErrors = [
    ...missingScope(scope).map((item) => item + " is required."),
    ...revisionBasisIssues(original.scope, scope),
  ];
  if (scopeErrors.length) throw new OperationError("INVALID_INPUT", scopeErrors[0]);
  const linkedName = await queryOne<{ name: string; scope: unknown }>(
    `select coalesce(l.company_name,c.company_name) name,v.scope from sales_briefs b
     join sales_brief_versions v on v.brief_id=b.id and v.version=b.version
     left join leads l on l.id=b.lead_id left join clients c on c.id=b.client_id where b.id=$1`,
    [state.briefId],
    db,
  );
  if (!linkedName || linkedName.name !== original.customerName)
    throw new OperationError(
      "INVALID_STATE",
      "Customer name changed. Use the new customer workflow before pricing.",
    );

  const activeScope = storedScope(linkedName.scope);
  if (
    !activeScope ||
    (scopeChanged(current.scope, activeScope) && scopeChanged(activeScope, scope))
  )
    throw new OperationError(
      "CONFLICT",
      "The brief changed separately. Reconcile the current scope before revising the quotation.",
    );
  const auth = await salesContext(db, owner);
  for (const capability of [
    "quotes.view",
    "quotes.update",
    "quotes.create",
    "quotes.request_approval",
  ] as const)
    requireResolvedCapability(auth, capability, {
      resourceType: "quote",
      resourceId: id,
      ownerProfileId: owner,
    });
  const template = await getBusinessUnitQuoteTemplate(candidate.templateId, db);
  if (!template?.active || template.business_unit !== original.businessUnit)
    throw new OperationError(
      "INVALID_INPUT",
      "Choose an active template for the same business unit.",
    );
  const { rates } = await salesCatalog(auth, db);
  let offer: ReturnType<typeof calculateSalesOffer>;
  try {
    candidate.prices = candidate.prices.map((price) => {
      if (!price.rateId || (lock && price.expectedRate != null)) return price;
      const selected = rates.find((rate) => rate.id === price.rateId);
      return {
        ...price,
        expectedRate: selected?.unit_price == null ? null : Number(selected.unit_price),
      };
    });
    offer = calculateSalesOffer(scope, candidate.prices, rates);
  } catch (error) {
    throw new OperationError(
      "INVALID_INPUT",
      error instanceof Error ? error.message : "Review the catalogue rate.",
    );
  }
  const previousId = state.replacement?.quoteId ?? original.quoteId;
  if (typeof previousId !== "string") return denied();
  await checkRenewalEdit(db, state.briefId, owner, previousId, offer);
  if (offer.aboveBudget && !candidate.overBudget)
    throw new OperationError("INVALID_INPUT", "Acknowledge the budget overrun before saving.");
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Singapore",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  if (candidate.validUntil < today)
    throw new OperationError("INVALID_INPUT", "Validity must not be in the past.");
  const proposedKeys = candidate.deliverableKeys;
  const baselineScope = original.scope;
  const delta = revisionDelta(
    baselineScope,
    original.pricing,
    originalKeys(baselineScope),
    scope,
    offer.lines,
    proposedKeys,
  );
  const changed = scopeChanged(current.scope, scope);
  return { auth, state, candidate, scope, template, offer, delta, changed, today };
}

export async function revisionState(owner: string, id: string) {
  if (!revisionEnabled()) return denied();
  return transaction((db) => loadRevisionState(db, owner, id));
}

/** Briefing sources skip unrelated or unissued quotations without making the whole source partial. */
export async function optionalRevisionState(
  db: Queryable,
  owner: string,
  id: string,
  auth?: RequestAuthorization,
) {
  try {
    return await loadRevisionState(db, owner, id, false, auth);
  } catch (error) {
    if (error instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(error.code))
      return null;
    throw error;
  }
}

export async function revisionCatalog(owner: string) {
  if (!revisionEnabled()) return denied();
  return transaction(async (db) => {
    const auth = await salesContext(db, owner);
    return salesCatalog(auth, db);
  });
}

export async function previewGuidedRevision(owner: string, id: string, raw: RevisionDraft) {
  if (!revisionEnabled()) return denied();
  return transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read, read only");
    const value = await candidateState(db, owner, id, raw);
    return {
      ...value.state,
      preview: {
        draft: value.candidate,
        pricing: value.offer.lines,
        delta: value.delta,
        changed: value.changed,
      },
    };
  });
}

export async function saveGuidedRevision(
  owner: string,
  id: string,
  raw: RevisionDraft,
  rawReview: unknown,
) {
  if (!revisionEnabled()) return denied();
  const review = reviewSchema.safeParse(rawReview);
  if (!review.success) throw new OperationError("INVALID_INPUT", "Refresh the revision review.");
  return transaction(async (db) => {
    const claim = await claimCommandReceipt<SavedResult>(db, {
      scope: REVISION_SAVE_SCOPE,
      actorId: owner,
      idempotencyKey: review.data.idempotencyKey,
      payload: { action: "save", source: id, expectedState: review.data.expectedState, draft: raw },
    });
    if (claim.kind === "replay") return claim.result;
    const value = await candidateState(db, owner, id, raw, true);
    if (value.state.binding !== review.data.expectedState)
      throw new OperationError(
        "CONFLICT",
        "The quotation changed. Refresh the revision workspace before saving.",
      );
    const current = value.state.seed!;
    const currentReplacement = value.state.replacement as { quoteId: string } | null;
    const baseId =
      value.state.status === "editable_draft" || value.state.status === "rejected"
        ? currentReplacement!.quoteId
        : value.state.original.quoteId;
    let version = value.state.currentBriefVersion;
    if (value.changed) {
      const brief = await saveBrief(
        value.auth,
        {
          briefId: value.state.briefId,
          version,
          scope: value.scope,
          receiptId: randomUUID(),
        },
        db,
      );
      version = brief.version;
    }
    const saved = await saveSalesQuote(
      value.auth,
      {
        briefId: value.state.briefId,
        version,
        templateId: value.candidate.templateId,
        previousId: baseId,
        ...(value.state.status === "editable_draft"
          ? { previousDigest: (value.state.replacement as { digest: string }).digest }
          : {}),
        prices: value.candidate.prices,
        paymentTerms: value.candidate.paymentTerms,
        validUntil: value.candidate.validUntil,
        overBudget: value.candidate.overBudget,
        receiptId: randomUUID(),
      },
      db,
      { scope: value.scope, offer: value.offer },
    );
    const mode = value.state.status === "editable_draft" ? "updated" : "created";
    const result: SavedResult = {
      status: "saved",
      sourceQuoteId: value.state.original.quoteId,
      quoteId: saved.id,
      number: saved.number,
      total: saved.total,
      mode,
      scopeChanged: value.changed,
      changedFields: value.changed
        ? changedScopeLabels(current.scope, value.scope)
        : ["commercial terms"],
      deliverableKeys: value.candidate.deliverableKeys,
      delta: value.delta,
    };
    await db.query(
      `insert into activity_logs(actor_type,actor_id,action,object_type,object_id,diff_data)
       values('user',$1,'quote.guided_revision_saved','quote',$2,$3::jsonb)`,
      [
        owner,
        saved.id,
        JSON.stringify({
          source: value.state.original.quoteId,
          sourceVersion: value.state.original.issuedVersionId,
          parent: baseId,
          mode,
          scopeChanged: value.changed,
          total: saved.total,
          keys: value.candidate.deliverableKeys,
          outcomeReceipt: value.state.originalOutcome?.receiptId ?? null,
        }),
      ],
    );
    await completeCommandReceipt(db, claim.id, result);
    return result;
  });
}

export async function requestGuidedRevisionApproval(owner: string, id: string, rawReview: unknown) {
  if (!revisionEnabled()) return denied();
  const review = reviewSchema.safeParse(rawReview);
  if (!review.success) throw new OperationError("INVALID_INPUT", "Refresh the approval request.");
  return transaction(async (db) => {
    const claim = await claimCommandReceipt<Record<string, unknown>>(db, {
      scope: REVISION_REQUEST_SCOPE,
      actorId: owner,
      idempotencyKey: review.data.idempotencyKey,
      payload: { action: "request_approval", source: id, expectedState: review.data.expectedState },
    });
    if (claim.kind === "replay") return claim.result;
    const state = await loadRevisionState(db, owner, id, true);
    if (state.binding !== review.data.expectedState)
      throw new OperationError(
        "CONFLICT",
        "The replacement changed. Refresh the workspace before requesting approval.",
      );
    if (state.status !== "editable_draft" || !state.replacement)
      throw new OperationError(
        "INVALID_STATE",
        "Save an editable replacement draft before requesting approval.",
      );
    const quoteId = state.replacement.quoteId as string;
    const reviewer = await eligibleReviewer(db, owner, quoteId);
    if (!reviewer)
      throw new OperationError(
        "INVALID_STATE",
        "Reviewer needs attention. Ask an administrator to check the assignment before requesting approval.",
      );
    const auth = await salesContext(db, owner);
    const expectedDigest = await salesDigest(db, quoteId);
    const approval = await requestQuoteApprovalInTransaction(db, auth, {
      id: quoteId,
      assignedTo: reviewer.id,
      expectedDigest,
    });
    const result = {
      status: "requested",
      sourceQuoteId: state.original.quoteId,
      quoteId,
      number: state.replacement.number,
      approvalId: approval.id,
      approvalStatus: approval.status,
      reviewerId: reviewer.id,
      reviewerName: reviewer.name,
      total: Number(state.replacement.total),
    };
    await completeCommandReceipt(db, claim.id, result);
    return result;
  });
}
