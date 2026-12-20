import { createHash, randomUUID } from "node:crypto";
import {
  reviewPreparation,
  boundReviewGuard,
  checkPendingReview,
  cleanExpiredReviews,
  reviewLink,
  reviewStopped,
} from "./review-guard.server";
import { clientSessionStepKey } from "@/server/native-ops/client-session-continuation.server";
import { refFor, visible } from "@/server/native-ops/briefing-access.server";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import {
  addLocalDays,
  hasRenewalPricingExceptions,
  plannedBudgetVariance,
  renewalDraftInput,
  renewalExpiryMillis,
  renewalGoalLabel,
  type RenewalDraftInput,
  type RenewalGoal,
} from "@/lib/renewal-draft";
import {
  calculateSalesOffer,
  missingScope,
  scopeSchema,
  type Rate,
  type SalesDraft,
} from "@/lib/sales-scope";
import type { Profile } from "@/lib/types";
import {
  loadAuthorizationForProfile,
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { queryOne, query, transaction, type Queryable } from "@/server/db/neon.server";
import { leadConfig, leadConsent, leadPermission } from "@/server/mcp/lead-draft-access.server";
import { permitted } from "@/server/native-ops/access.server";
import { buildRenewalPlan } from "@/server/native-ops/renewal-planning.server";
import { openPreview, previewKey, sealPreview } from "./draft-preview.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { denied, saveBrief } from "./sales-brief.server";
import { eligibleReviewer, quoteReviewerPilotEnabled, salesDigest } from "./sales-guard.server";
import { saveSalesQuote, salesCatalog } from "./sales-quote.server";
import { renewalProgress, renewalProgressRows } from "./renewal-progress.server";
import { renewalFollowthroughEnabled } from "./guided-quote-subject.server";
import { guidedApprovalReviewsAvailable } from "@/server/native-ops/guided-approval-signals.server";
import {
  approvalViewAllowed,
  renewalApprovalBatch,
  type RenewalApproval,
} from "./guided-quote-approval.server";

import { renewalDraftEnabled, renewalExceptionsEnabled } from "./renewal-pricing.server";
export { renewalDraftEnabled, renewalExceptionsEnabled };

const renewalScope = "sales.renewal.draft";
type SavedQuote = Awaited<ReturnType<typeof saveSalesQuote>>;

type Access = {
  c: NonNullable<ReturnType<typeof leadConfig>>;
  binding: string;
  auth: RequestAuthorization;
};

async function renewalAccess(owner: string, db: Queryable, lock = true): Promise<Access> {
  const c = leadConfig();
  if (!c || c.owner !== owner || !renewalDraftEnabled()) return denied();
  const binding = await leadConsent(owner, db, lock);
  if (!binding) return denied();
  const auth = await authFor(owner, db, lock);
  for (const capability of [
    "engagements.view",
    "accounts.view",
    "accounts.update",
    "quotes.view",
    "quotes.create",
  ] as const)
    requireResolvedCapability(auth, capability, {});
  return { c, binding, auth };
}

async function authFor(owner: string, db: Queryable, lock = true) {
  const profile = await queryOne<Profile>(
    `select * from profiles where id=$1 and role='sales' and status='active'${lock ? " for update" : ""}`,
    [owner],
    db,
  );
  if (!profile) return denied();
  return loadAuthorizationForProfile(profile, db);
}

type Preview = {
  status: string;
  local_date: string;
  timezone: string;
  engagement: {
    engagement_id: string;
    client_id: string;
    client_name: string;
    product: string;
    engagement_status: string;
    renewal_date: string | null;
    recorded_renewal_risk: string;
    recorded_health_score: number;
    last_touch_at: string | null;
    stale_touch: boolean;
  };
  baseline: {
    status: string;
    quote_id?: string;
    quote_number?: string | null;
    accepted_version?: number;
    accepted_at?: string | null;
    currency?: string;
    total?: number;
    job_reference?: string | null;
    priced_deliverables?: Array<{
      service: string;
      quantity: number;
      previous_rate_identity_known: boolean;
    }>;
    reason?: string;
    choices?: Array<{
      baseline_quote_id: string;
      quote_number: string | null;
      accepted_version: number;
      accepted_at: string | null;
    }>;
  };
  delivery_evidence: Record<string, unknown>;
  possible_plays: Array<Record<string, unknown>>;
  estimate: {
    state: string;
    currency: string | null;
    total: number | null;
    lines: Array<{
      rate_id: string;
      service: string;
      quantity: number;
      unit_rate: number;
      total: number;
    }>;
    blockers: string[];
  };
  available_rates: Array<{
    rate_id: string;
    service: string;
    unit_price: number | null;
    currency: string;
  }>;
};

type ProposalLine = {
  service: string;
  quantity: number;
  description: string;
  rights: string;
  rateId: string | null;
  standard: number | null;
  gross: number;
  discount: number;
  reason: string;
  exception: boolean;
  net: number;
  total: number;
};

type Proposal = {
  version: 1;
  prepared_at: string;
  local_date: string;
  timezone: string;
  owner_id: string;
  company: string;
  client_id: string;
  account_id: string;
  engagement_id: string;
  product_id: string;
  product_name: string;
  engagement_status: string;
  renewal_date: string | null;
  goal: RenewalGoal;
  goal_label: string;
  title: string;
  objective: string;
  audience: string;
  kpi: string;
  timeline: string;
  exclusions: string;
  dependencies: string;
  rights: string;
  payment_terms: string;
  terms_and_conditions: string | null;
  valid_days: number;
  valid_until: string;
  business_unit: string;
  template_id: string;
  currency: string;
  lines: ProposalLine[];
  total: number;
  planned_budget: number;
  budget_variance: number;
  over_budget: boolean;
  baseline: ProposalBaseline;
  delivery_evidence: Record<string, unknown>;
  possible_plays: Array<Record<string, unknown>>;
  source_hash: string;
};

export type RenewalPricingException = {
  rate_id: string;
  service: string;
  description: string;
  quantity: number;
  mode: "custom_unit_price" | "discount";
  currency: string;
  standard_unit_price: number;
  proposed_gross_unit_price: number;
  discount_percent: number;
  net_unit_price: number;
  line_total: number;
  reason: string;
};

type ProposalBaseline =
  | {
      status: "verified";
      quote_id: string;
      quote_number: string | null;
      accepted_version: number;
      accepted_at: string | null;
      currency: string;
      total: number;
      job_id: string | null;
      job_reference: string | null;
      priced_deliverables: Array<{
        service: string;
        quantity: number;
        previous_rate_identity_known: boolean;
      }>;
      basis: "verified_accepted_evidence";
    }
  | {
      status: "unavailable";
      reason: string;
    };

class ProposalBlocked extends Error {
  constructor(
    public code:
      | "source_unavailable"
      | "account_required"
      | "price_selection_required"
      | "rate_unavailable"
      | "currency_mismatch"
      | "baseline_currency_mismatch"
      | "template_unavailable"
      | "pricing_invalid"
      | "exceptions_disabled"
      | "stale",
    message: string,
  ) {
    super(message);
  }
}

type Source = {
  id: string;
  client_id: string;
  product_id: string;
  owner: string;
  status: string;
  renewal_date: string | null;
  quote_id: string | null;
  company_name: string;
  account_id: string | null;
  account_owner: string | null;
  client_owner: string;
  product_name: string;
};

type BaselineDetail = {
  id: string;
  number: string | null;
  currency: string;
  total_value: string;
  accepted_version_id: string;
  accepted_at: string | null;
  version_number: number;
  business_unit: string | null;
  quote_template_id: string | null;
  payment_terms: string | null;
  pricing: unknown;
  job_id: string | null;
  job_reference: string | null;
  job_owner: string | null;
};

async function renewalSource(
  db: Queryable,
  auth: RequestAuthorization,
  engagementId: string,
  lock = true,
): Promise<Source> {
  const row = await queryOne<Source>(
    `select e.id,e.client_id,e.product_id,e.owner,e.status,e.renewal_date::text,e.quote_id,
       c.company_name,c.account_id,a.account_owner,c.account_owner client_owner,p.name product_name
     from engagements e join clients c on c.id=e.client_id
     join accounts a on a.id=c.account_id join products p on p.id=e.product_id
     where e.id=$1 and e.owner=$2 and e.status in ('active','paused')${lock ? " for share of e,c,a" : ""}`,
    [engagementId, auth.actor.profileId],
    db,
  );
  if (
    !row ||
    !row.account_id ||
    !row.account_owner ||
    row.account_owner !== auth.actor.profileId ||
    row.client_owner !== auth.actor.profileId ||
    !permitted(auth, "engagement", row.id, row.owner) ||
    !permitted(auth, "client", row.client_id, row.client_owner) ||
    !permitted(auth, "account", row.account_id, row.account_owner)
  )
    throw new ProposalBlocked(
      "source_unavailable",
      "The engagement or its account is no longer available to this salesperson.",
    );
  return row;
}

async function baselineDetail(
  db: Queryable,
  auth: RequestAuthorization,
  quoteId: string,
  clientId: string,
): Promise<BaselineDetail | null> {
  const row = await queryOne<BaselineDetail>(
    `select q.id,q.number,q.currency,q.total_value::text,q.accepted_version_id,q.accepted_at::text,
       v.version_number,q.business_unit,q.quote_template_id,q.payment_terms,r.pricing,
       j.id job_id,coalesce(j.job_number,j.number) job_reference,j.sales_owner job_owner
     from quotes q join quote_versions v on v.id=q.accepted_version_id and v.quote_id=q.id and v.reason='accepted'
     left join sales_quote_reviews r on r.quote_id=q.id
     left join lateral(
       select js.id,js.job_number,js.number,js.sales_owner
       from job_sheets js where js.quote_id=q.id and js.accepted_quote_version_id=q.accepted_version_id
       and js.sales_owner=$2 order by js.updated_at desc,js.id limit 1
     ) j on true
     join clients c on c.id=q.client_id
     where q.id=$1 and q.status='accepted' and q.created_by=$2 and q.client_id=$3
       and (q.account_id is null or q.account_id=c.account_id)`,
    [quoteId, auth.actor.profileId, clientId],
    db,
  );
  if (!row) return null;
  if (!permitted(auth, "quote", row.id, auth.actor.profileId)) return null;
  if (row.job_id && !permitted(auth, "job_sheet", row.job_id, row.job_owner ?? ""))
    return { ...row, job_id: null, job_reference: null, job_owner: null };
  return row;
}

function baselineDescription(detail: BaselineDetail | null, rateId: string, service: string) {
  const rows = Array.isArray(detail?.pricing) ? detail!.pricing : [];
  const match = rows.find((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const line = value as Record<string, unknown>;
    return (
      String(line.rateId ?? line.rate_id ?? "") === rateId &&
      String(line.service ?? "")
        .trim()
        .toLowerCase() === service.trim().toLowerCase()
    );
  }) as Record<string, unknown> | undefined;
  const description = match?.description;
  return typeof description === "string" && description.trim() ? description.trim() : service;
}

function currencyOf(rates: Array<Rate | undefined>) {
  const currencies = new Set(rates.map((rate) => rate?.currency));
  if (currencies.size !== 1) return null;
  return [...currencies][0] ?? null;
}

async function buildProposal(
  db: Queryable,
  auth: RequestAuthorization,
  input: RenewalDraftInput,
  now: Date,
  lock = true,
  guarded = false,
): Promise<Proposal> {
  requireResolvedCapability(auth, "accounts.create", {});
  const source = await renewalSource(db, auth, input.engagement_id, lock);
  if (
    guarded &&
    (!visible(auth, "engagement", source.id) ||
      !visible(auth, "client", source.client_id) ||
      !source.account_id ||
      !visible(auth, "account", source.account_id))
  )
    return denied();
  if (!source.account_id)
    throw new ProposalBlocked(
      "account_required",
      "Link this client to an active account before creating a renewal opportunity.",
    );
  const preview = (await buildRenewalPlan(
    db,
    auth,
    {
      engagement_id: input.engagement_id,
      baseline_quote_id: input.baseline_quote_id,
      goal: input.goal,
      rate_lines: input.lines?.map((line) => ({
        rate_id: line.rate_id,
        quantity: line.quantity,
      })),
      planned_budget: input.planned_budget,
    },
    now,
    !lock,
  )) as unknown as Preview;
  if (preview.status !== "preview")
    throw new ProposalBlocked(
      "source_unavailable",
      "The renewal sources changed. Prepare a fresh renewal draft.",
    );
  const baseline =
    preview.baseline.status === "verified" && preview.baseline.quote_id
      ? await baselineDetail(db, auth, preview.baseline.quote_id, source.client_id)
      : null;
  if (
    !baseline &&
    (input.baseline_quote_id || source.quote_id || preview.baseline.status !== "unavailable")
  )
    throw new ProposalBlocked(
      "source_unavailable",
      "Select one eligible accepted quotation from a fresh renewal preview.",
    );
  const catalog = await salesCatalog(auth, db);
  const chosen =
    input.lines?.map((line) => ({
      rate_id: line.rate_id,
      quantity: line.quantity,
      description: line.description,
      pricing: line.pricing,
    })) ??
    (input.goal === "renew"
      ? preview.estimate.state === "available"
        ? preview.estimate.lines.map((line) => ({
            rate_id: line.rate_id,
            quantity: line.quantity,
            description: baselineDescription(baseline, line.rate_id, line.service),
            pricing: { mode: "standard" as const },
          }))
        : []
      : []);
  if (!chosen.length || preview.estimate.state !== "available")
    throw new ProposalBlocked(
      "price_selection_required",
      "Choose current active catalogue rates and quantities before preparing the renewal draft.",
    );
  if (new Set(chosen.map((line) => line.rate_id)).size !== chosen.length)
    throw new ProposalBlocked("rate_unavailable", "Select each active rate once.");
  // Preserve the reviewed catalogue rows until the quote and receipt commit.
  const selectedRates = await query<Rate>(
    `select id,service,unit_price,currency from pricing_templates
     where active and id=any($1::uuid[]) order by id${lock ? " for share" : ""}`,
    [chosen.map((line) => line.rate_id)],
    db,
  );
  const rates = selectedRates.map((rate) => ({
    ...rate,
    unit_price: rate.unit_price == null ? null : Number(rate.unit_price),
  }));
  const chosenRates = chosen.map((line) =>
    rates.find(
      (rate) =>
        rate.id === line.rate_id && rate.unit_price != null && Number.isFinite(rate.unit_price),
    ),
  );
  if (chosenRates.some((rate) => !rate))
    throw new ProposalBlocked(
      "rate_unavailable",
      "One or more selected rates are no longer active. Prepare a fresh renewal draft.",
    );
  const activeRates = chosenRates as Rate[];
  const currency = currencyOf(activeRates);
  if (!currency)
    throw new ProposalBlocked("currency_mismatch", "Selected active rates must use one currency.");
  if (baseline && baseline.currency !== currency)
    throw new ProposalBlocked(
      "baseline_currency_mismatch",
      "The selected rates must match the accepted baseline currency.",
    );
  const requestedUnit = input.business_unit?.trim().toLowerCase();
  const requestedTemplate = requestedUnit
    ? catalog.templates.find((item) => item.business_unit?.toLowerCase() === requestedUnit)
    : null;
  if (requestedUnit && !requestedTemplate)
    throw new ProposalBlocked(
      "template_unavailable",
      "The requested business unit has no active quotation template.",
    );
  const template =
    requestedTemplate ??
    (baseline?.quote_template_id
      ? catalog.templates.find((item) => item.id === baseline.quote_template_id)
      : null) ??
    (baseline?.business_unit
      ? catalog.templates.find(
          (item) =>
            item.business_unit?.trim().toLowerCase() ===
            baseline.business_unit?.trim().toLowerCase(),
        )
      : null) ??
    catalog.templates.find((item) => item.business_unit === "fimmick") ??
    null;
  if (!template)
    throw new ProposalBlocked(
      "template_unavailable",
      "No active quotation template is available for this renewal.",
    );
  const terms = await queryOne<{ default_terms_and_conditions: string | null }>(
    `select default_terms_and_conditions from quote_templates
     where id=$1 and active and business_unit=$2${lock ? " for share" : ""}`,
    [template.id, template.business_unit],
    db,
  );
  if (!terms)
    throw new ProposalBlocked("template_unavailable", "Review the current quotation template.");
  const scope = scopeSchema.parse({
    title: input.title,
    objective: input.objective,
    audience: input.audience,
    kpi: input.kpi,
    timeline: input.timeline,
    exclusions: input.exclusions,
    dependencies: input.dependencies,
    currency,
    budget: input.planned_budget,
    deliverables: chosen.map((line, index) => ({
      service: activeRates[index]!.service,
      description: line.description,
      quantity: line.quantity,
      rights: input.rights,
      kind: "priced" as const,
    })),
  });
  if (missingScope(scope).length)
    throw new ProposalBlocked("source_unavailable", "Complete the renewal brief fields.");
  const prices: SalesDraft["prices"] = chosen.map((line, index) => {
    const standard = Number(activeRates[index]!.unit_price);
    if (line.pricing.mode === "custom_unit_price") {
      if (Math.round(line.pricing.unit_price * 100) === Math.round(standard * 100))
        throw new ProposalBlocked(
          "pricing_invalid",
          "A proposed fixed price must differ from the current standard rate.",
        );
      return {
        rateId: line.rate_id,
        expectedRate: standard,
        unitPrice: line.pricing.unit_price,
        discount: 0,
        reason: line.pricing.reason,
      };
    }
    if (line.pricing.mode === "discount")
      return {
        rateId: line.rate_id,
        expectedRate: standard,
        unitPrice: standard,
        discount: line.pricing.discount,
        reason: line.pricing.reason,
      };
    return {
      rateId: line.rate_id,
      expectedRate: standard,
      unitPrice: standard,
      discount: 0,
      reason: "",
    };
  });
  let offer: ReturnType<typeof calculateSalesOffer>;
  try {
    offer = calculateSalesOffer(scope, prices, rates);
  } catch {
    throw new ProposalBlocked(
      "rate_unavailable",
      "The selected current rates could not be verified. Prepare a fresh renewal draft.",
    );
  }
  if (offer.total <= 0)
    throw new ProposalBlocked("rate_unavailable", "The renewal total must be positive.");
  const previewRateMatches = chosen.every((line, index) => {
    const active = activeRates[index]!;
    const planned = preview.available_rates.find((rate) => rate.rate_id === line.rate_id);
    return (
      planned?.currency === active.currency &&
      planned.unit_price != null &&
      Number.isFinite(planned.unit_price) &&
      Math.round(planned.unit_price * 100) === Math.round(Number(active.unit_price) * 100)
    );
  });
  const hasExceptions = offer.lines.some((line) => line.exception);
  if (
    !previewRateMatches ||
    preview.estimate.currency !== currency ||
    (!hasExceptions &&
      (preview.estimate.total == null ||
        Math.round(Number(preview.estimate.total) * 100) !== Math.round(offer.total * 100)))
  )
    throw new ProposalBlocked(
      "stale",
      "The current renewal estimate changed. Prepare a fresh renewal draft.",
    );
  const validUntil = addLocalDays(preview.local_date, input.valid_days);
  const variance = plannedBudgetVariance(offer.total, input.planned_budget);
  const baselineEvidence: ProposalBaseline =
    baseline && preview.baseline.status === "verified"
      ? {
          status: "verified",
          quote_id: baseline.id,
          quote_number: baseline.number,
          accepted_version: baseline.version_number,
          accepted_at: baseline.accepted_at,
          currency: baseline.currency,
          total: Number(baseline.total_value),
          job_id: baseline.job_id,
          job_reference: baseline.job_reference,
          priced_deliverables: preview.baseline.priced_deliverables ?? [],
          basis: "verified_accepted_evidence",
        }
      : {
          status: "unavailable",
          reason: preview.baseline.reason ?? "No unambiguous accepted quotation is available.",
        };
  const sourceBasis = {
    owner_id: auth.actor.profileId,
    engagement: {
      id: source.id,
      client_id: source.client_id,
      account_id: source.account_id,
      product_id: source.product_id,
      owner: source.owner,
      status: source.status,
      renewal_date: source.renewal_date,
    },
    baseline: baselineEvidence,
    delivery_evidence: preview.delivery_evidence,
    rates: activeRates.map((rate) => ({
      rate_id: rate.id,
      service: rate.service,
      unit_price: rate.unit_price,
      currency: rate.currency,
    })),
    scope,
    template_id: template.id,
    business_unit: template.business_unit,
    terms_and_conditions: terms.default_terms_and_conditions,
    valid_until: validUntil,
    planned_budget: input.planned_budget,
  };
  const sourceHash = createHash("sha256").update(JSON.stringify(sourceBasis)).digest("hex");
  const proposal: Proposal = {
    version: 1,
    prepared_at: now.toISOString(),
    local_date: preview.local_date,
    timezone: preview.timezone,
    owner_id: auth.actor.profileId,
    company: source.company_name,
    client_id: source.client_id,
    account_id: source.account_id,
    engagement_id: source.id,
    product_id: source.product_id,
    product_name: source.product_name,
    engagement_status: source.status,
    renewal_date: source.renewal_date,
    goal: input.goal,
    goal_label: renewalGoalLabel(input.goal),
    title: input.title,
    objective: input.objective,
    audience: input.audience,
    kpi: input.kpi,
    timeline: input.timeline,
    exclusions: input.exclusions,
    dependencies: input.dependencies,
    rights: input.rights,
    payment_terms: input.payment_terms,
    terms_and_conditions: terms.default_terms_and_conditions,
    valid_days: input.valid_days,
    valid_until: validUntil,
    business_unit: template.business_unit,
    template_id: template.id,
    currency,
    lines: offer.lines.map((line) => ({
      service: line.service,
      quantity: line.quantity,
      description: line.description,
      rights: line.rights,
      rateId: line.rateId,
      standard: line.standard,
      gross: line.gross,
      discount: line.discount,
      reason: line.reason,
      exception: line.exception,
      net: line.net,
      total: line.total,
    })),
    total: offer.total,
    planned_budget: input.planned_budget,
    budget_variance: variance.budget_variance,
    over_budget: variance.over_budget,
    baseline: baselineEvidence,
    delivery_evidence: preview.delivery_evidence,
    possible_plays: preview.possible_plays,
    source_hash: sourceHash,
  };
  return proposal;
}

function pricingExceptions(lines: Proposal["lines"], currency: string): RenewalPricingException[] {
  return lines.flatMap((line) =>
    line.exception && line.rateId && line.standard != null
      ? [
          {
            rate_id: line.rateId,
            service: line.service,
            description: line.description,
            quantity: line.quantity,
            mode: line.discount > 0 ? ("discount" as const) : ("custom_unit_price" as const),
            currency,
            standard_unit_price: line.standard,
            proposed_gross_unit_price: line.gross,
            discount_percent: line.discount,
            net_unit_price: line.net,
            line_total: line.total,
            reason: line.reason,
          },
        ]
      : [],
  );
}

function proposalSummary(proposal: Proposal) {
  const exceptions = pricingExceptions(proposal.lines, proposal.currency);
  return {
    company: proposal.company,
    title: proposal.title,
    goal: proposal.goal,
    goal_label: proposal.goal_label,
    objective: proposal.objective,
    audience: proposal.audience,
    kpi: proposal.kpi,
    timeline: proposal.timeline,
    exclusions: proposal.exclusions,
    dependencies: proposal.dependencies,
    rights: proposal.rights,
    payment_terms: proposal.payment_terms,
    valid_days: proposal.valid_days,
    valid_until: proposal.valid_until,
    business_unit: proposal.business_unit,
    currency: proposal.currency,
    lines: proposal.lines,
    pricing_exceptions: exceptions,
    pricing_exceptions_count: exceptions.length,
    total: proposal.total,
    planned_budget: proposal.planned_budget,
    budget_variance: proposal.budget_variance,
    over_budget: proposal.over_budget,
    baseline: proposal.baseline,
    delivery_evidence: proposal.delivery_evidence,
    possible_plays: proposal.possible_plays,
  };
}

async function duplicateTitle(db: Queryable, clientId: string, title: string) {
  return !!(await queryOne(
    `select 1 from sales_briefs b join sales_brief_versions v on v.brief_id=b.id and v.version=b.version
     where b.client_id=$1 and lower(v.scope->>'title')=lower($2) limit 1`,
    [clientId, title],
    db,
  ));
}

type SavedRenewalRow = {
  id: string;
  owner_id: string;
  review_id: string;
  receipt_id: string;
  engagement_id: string;
  client_id: string;
  account_id: string;
  baseline_quote_id: string | null;
  source_job_id: string | null;
  brief_id: string;
  quote_id: string;
  deal_id: string;
  proposal: Proposal;
  proposal_digest: string;
  created_at: string;
  company_name: string;
  product_name: string;
  quote_number: string | null;
  quote_status: string;
  quote_total: string;
  quote_currency: string;
  quote_valid_until: string | null;
  needs_repricing: boolean;
  deal_name: string;
  deal_stage: string;
  deal_status: string;
  deal_value: string;
  deal_currency: string;
  deal_probability: number;
  deal_expected_close_date: string | null;
  review_digest: string;
  current_pricing: Proposal["lines"];
  current_title: string;
  current_issued_quote_id: string | null;
  current_unit: string;
};

const savedSelect = (
  current: boolean,
) => `select d.id,d.owner_id,d.review_id,d.receipt_id,d.engagement_id,d.client_id,d.account_id,d.baseline_quote_id,
 d.source_job_id,d.brief_id,q.id quote_id,d.deal_id,d.proposal,d.created_at::text,
 sqr.pricing current_pricing,q.cover_text current_title,b.issued_quote_id current_issued_quote_id,q.business_unit current_unit,
 encode(sha256(convert_to(d.proposal::text,'UTF8')),'hex') proposal_digest,
 cl.company_name,p.name product_name,q.number quote_number,q.status quote_status,q.total_value::text quote_total,
 q.currency quote_currency,q.valid_until::text quote_valid_until,deal.name deal_name,deal.stage deal_stage,
 deal.status deal_status,deal.value::text deal_value,deal.currency deal_currency,deal.probability::int deal_probability,
 deal.expected_close_date::text deal_expected_close_date,sqr.digest review_digest,
 sqr.brief_version<>b.version needs_repricing
 from sales_renewal_drafts d
 join sales_renewal_reviews r on r.id=d.review_id and r.owner_id=d.owner_id and r.engagement_id=d.engagement_id
 join clients cl on cl.id=d.client_id and cl.account_id=d.account_id and cl.account_owner=d.owner_id
 join accounts a on a.id=d.account_id and a.account_owner=d.owner_id
 join engagements e on e.id=d.engagement_id and e.client_id=d.client_id and e.owner=d.owner_id
 join products p on p.id=e.product_id
 join sales_briefs b on b.id=d.brief_id and b.client_id=d.client_id and b.created_by=d.owner_id
 join quotes q on q.id=${
   current
     ? `coalesce(b.accepted_quote_id,(
     select latest.id from quotes latest where latest.sales_brief_id=d.brief_id
     order by latest.created_at desc,latest.id desc limit 1))`
     : "d.quote_id"
 } and q.sales_brief_id=d.brief_id and q.created_by=d.owner_id
   and q.client_id=d.client_id and q.account_id=d.account_id and q.deal_id=d.deal_id
 join sales_quote_reviews sqr on sqr.quote_id=q.id and sqr.brief_id=b.id
 join deals deal on deal.id=d.deal_id and deal.quote_id=coalesce(b.issued_quote_id,d.quote_id) and deal.owner=d.owner_id and deal.account_id=d.account_id
   and deal.renewal_engagement_id=d.engagement_id
 join command_receipts c on c.id=d.receipt_id and c.actor_id=d.owner_id and c.scope='sales.renewal.draft'
   and c.idempotency_key=r.id::text and c.result->>'id'=d.id::text
   and c.result->>'digest'=encode(sha256(convert_to(d.proposal::text,'UTF8')),'hex')
   and c.result->>'quoteId'=d.quote_id::text and c.result->>'dealId'=d.deal_id::text
 where d.owner_id=$1 and r.state='saved' and r.client_digest=$2 and r.consent_digest=$3`;

async function savedSummary(
  db: Queryable,
  a: Access,
  row: SavedRenewalRow,
  current = false,
  listed?: RenewalApproval,
) {
  if (
    !permitted(a.auth, "account", row.account_id, row.owner_id) ||
    !permitted(a.auth, "client", row.client_id, row.owner_id) ||
    !permitted(a.auth, "engagement", row.engagement_id, row.owner_id) ||
    !permitted(a.auth, "quote", row.quote_id, row.owner_id)
  )
    return null;
  if (row.baseline_quote_id) {
    const baseline = await baselineDetail(db, a.auth, row.baseline_quote_id, row.client_id);
    if (!baseline || (row.source_job_id && row.source_job_id !== baseline.job_id)) return null;
  }
  const digest = listed ? listed.digest : await salesDigest(db, row.quote_id);
  if (!digest || digest !== row.review_digest) return null;
  const reviewer = listed
    ? listed.reviewer
    : await eligibleReviewer(db, row.owner_id, row.quote_id);
  const approval = listed
    ? listed.approval
    : await queryOne<{
        id: string;
        status: string;
        assigned_to: string | null;
      }>(
        `select id,status,assigned_to from human_approvals where approval_type='quote_send'
       and context_data->>'quote_id'=$1 order by created_at desc,id desc limit 1`,
        [row.quote_id],
        db,
      );
  const approvalVisible = !!approval && approvalViewAllowed(a.auth, approval);
  // Receipts replay the confirmed browser input. The owner list follows the current issue.
  const proposal = current
    ? {
        ...row.proposal,
        lines: row.current_pricing,
        title: row.current_title,
        business_unit: row.current_unit,
        valid_until: row.quote_valid_until ?? row.proposal.valid_until,
        total: Number(row.quote_total),
        ...plannedBudgetVariance(Number(row.quote_total), row.proposal.planned_budget),
      }
    : row.proposal;
  const exceptions = pricingExceptions(proposal.lines, proposal.currency);
  return {
    renewal_draft_id: row.id,
    current_issued_quote_id: row.current_issued_quote_id,
    engagement_id: row.engagement_id,
    client_id: row.client_id,
    account_id: row.account_id,
    company: row.company_name,
    product_name: row.product_name,
    status: "saved" as const,
    saved_at: row.created_at,
    receipt: row.receipt_id,
    proposal_digest: row.proposal_digest,
    source_hash: proposal.source_hash,
    title: proposal.title,
    goal: proposal.goal,
    goal_label: proposal.goal_label,
    currency: proposal.currency,
    total: proposal.total,
    planned_budget: proposal.planned_budget,
    budget_variance: proposal.budget_variance,
    over_budget: proposal.over_budget,
    valid_until: proposal.valid_until,
    lines: proposal.lines.map((line) => ({
      service: line.service,
      description: line.description,
      quantity: line.quantity,
      unit_rate: line.gross,
      standard: line.standard,
      discount: line.discount,
      net: line.net,
      total: line.total,
      exception: line.exception,
      pricing_mode: line.exception
        ? line.discount > 0
          ? ("discount" as const)
          : ("custom_unit_price" as const)
        : ("standard" as const),
      reason: line.reason,
    })),
    pricing_exceptions: exceptions,
    pricing_exceptions_count: exceptions.length,
    baseline: proposal.baseline,
    opportunity: {
      deal_id: row.deal_id,
      name: row.deal_name,
      stage: row.deal_stage,
      status: row.deal_status,
      value: Number(row.deal_value),
      currency: row.deal_currency,
      probability: row.deal_probability,
      expected_close_date: row.deal_expected_close_date,
    },
    quotation: {
      quote_id: row.quote_id,
      number: row.quote_number,
      status: row.quote_status,
      needs_repricing: row.needs_repricing,
      total: Number(row.quote_total),
      currency: row.quote_currency,
      valid_until: row.quote_valid_until,
      business_unit: proposal.business_unit,
      reviewer: reviewer?.name ?? null,
      reviewer_id: reviewer?.id ?? null,
      ...(approvalVisible && approval
        ? { approval_status: approval.status, approval_id: approval.id }
        : approval
          ? { approval_status: "unavailable" }
          : { approval_status: "not_requested", approval_id: null }),
      quote_url: a.c.origin + "/quotes/" + row.quote_id,
    },
    client_url: a.c.origin + "/clients/" + row.client_id,
  };
}

type SavedRenewal = NonNullable<Awaited<ReturnType<typeof savedSummary>>>;

async function savedDraft(
  db: Queryable,
  a: Access,
  clause: string,
  value: string,
): Promise<SavedRenewal | null> {
  const row = await queryOne<SavedRenewalRow>(
    savedSelect(false) + " and " + clause + " limit 1",
    [a.c.owner, a.c.client, a.binding, value],
    db,
  );
  return row ? savedSummary(db, a, row) : null;
}

async function openOpportunity(db: Queryable, engagementId: string) {
  return queryOne<{ id: string }>(
    "select id from deals where renewal_engagement_id=$1 and status='open' limit 1",
    [engagementId],
    db,
  );
}

function reviewKey(a: Access, id: string, engagementId: string) {
  return previewKey(a.c.key, [
    "renewal-preview-v1",
    a.c.owner,
    a.c.client,
    a.binding,
    id,
    engagementId,
  ]);
}

function renewalPreparationStep(owner: string, proposal: Proposal) {
  const id = proposal.engagement_id;
  const baseline = proposal.baseline.status === "verified" ? proposal.baseline.quote_id : null;
  return clientSessionStepKey(owner, refFor(owner, "client-session:renewal:" + id), {
    owner: "You",
    due: proposal.renewal_date,
    action: "prepare_renewal_draft",
    label: "Confirm the renewal goal, scope and rates.",
    reason: baseline
      ? "Accepted baseline verified."
      : "No verified baseline. Confirm current rates.",
    call: {
      name: "prepare_renewal_draft",
      arguments: { engagement_id: id, ...(baseline && { baseline_quote_id: baseline }) },
    },
  });
}

export const prepareRenewalDraft = reviewPreparation(
  async (owner: string, raw: z.input<typeof renewalDraftInput>, request) => {
    const input = renewalDraftInput.parse(raw);
    return transaction(async (db) => {
      const a = await renewalAccess(owner, db);
      if (request) {
        leadPermission(a.auth);
        const guard = await boundReviewGuard(a, request, {
          parentKind: "engagement",
          parentId: input.engagement_id,
        });
        if (!guard) return reviewStopped();
        if (guard === "gone") return reviewStopped("gone");
      }
      if (hasRenewalPricingExceptions(input) && !renewalExceptionsEnabled())
        return {
          status: "blocked" as const,
          saved: false,
          reason: "exceptions_disabled" as const,
          message: "Flexible renewal pricing is disabled on this UAT environment.",
        };
      // A guided caller must prove the authorized source and current step
      // before learning whether this engagement already has an opportunity.
      const existingDeal = request ? null : await openOpportunity(db, input.engagement_id);
      if (existingDeal) {
        const existing = await savedDraft(db, a, "d.deal_id=$4", existingDeal.id);
        if (existing)
          return {
            ...existing,
            status: "existing" as const,
            saved: true,
            message:
              "A saved renewal draft already exists for this engagement. Use list_my_renewal_drafts and open its quotation link.",
          };
        throw new Error("An open renewal opportunity already exists for this engagement.");
      }
      const now = new Date();
      let proposal: Proposal;
      try {
        proposal = await buildProposal(db, a.auth, input, now, true, !!request);
      } catch (error) {
        if (request && error instanceof ProposalBlocked) return reviewStopped();
        if (error instanceof ProposalBlocked)
          return {
            status: "blocked" as const,
            saved: false,
            reason: error.code,
            message: error.message,
          };
        throw error;
      }
      const pending =
        request &&
        (await checkPendingReview(
          db,
          a,
          request,
          {
            parentKind: "engagement",
            parentId: proposal.engagement_id,
            due: proposal.renewal_date,
            step: renewalPreparationStep(owner, proposal),
          },
          (id) => reviewKey(a, id, proposal.engagement_id),
          (_id, stored) => {
            // Both timestamps originate in the same call. Preserve that instant but
            // compare today's rebuilt local date, validity, source hash and terms.
            const { prepared_at } = z.object({ prepared_at: z.iso.datetime() }).parse(stored);
            return { input, proposal: { ...proposal, prepared_at }, prepared_at };
          },
        ));
      if (pending && !("id" in pending)) return pending;
      if (request && (await openOpportunity(db, input.engagement_id))) return reviewStopped("gone");
      if (await duplicateTitle(db, proposal.client_id, proposal.title))
        return {
          status: "blocked" as const,
          saved: false,
          reason: "duplicate_title" as const,
          message:
            "A sales brief with this title already exists for this client. Choose a distinct renewal title.",
        };
      const response = (id: string, expires: Date) => ({
        ...reviewLink(a.c.origin, "/api/renewal-review", id, expires),
        preview: proposalSummary(proposal),
        opportunity_preview: {
          stage: "proposal",
          probability: 0,
          expected_close_date: proposal.renewal_date,
          value: proposal.total,
          currency: proposal.currency,
        },
        message:
          "Show the exact review_url as **Review renewal draft**. Only the signed-in salesperson can confirm it in the browser. Nothing was saved to opportunities or quotations yet.",
      });
      if (pending?.status === "reuse") return response(pending.id, pending.expires_at);
      const id = pending?.id ?? randomUUID();
      const sealed = sealPreview(reviewKey(a, id, proposal.engagement_id), {
        input,
        proposal,
        prepared_at: now.toISOString(),
      });
      await cleanExpiredReviews(db, "engagement", owner);
      await db.query(
        "update sales_renewal_reviews set state='superseded',sealed=null where owner_id=$1 and engagement_id=$2 and state='pending'",
        [owner, proposal.engagement_id],
      );
      const row = await queryOne<{ expires_at: Date }>(
        `insert into sales_renewal_reviews(
         id,owner_id,engagement_id,baseline_quote_id,client_digest,consent_digest,sealed,expires_at,created_at
       ) values($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+interval '60 minutes',$8) returning expires_at`,
        [
          id,
          owner,
          proposal.engagement_id,
          proposal.baseline.status === "verified" ? String(proposal.baseline.quote_id) : null,
          a.c.client,
          a.binding,
          sealed,
          new Date(),
        ],
        db,
      );
      if (!row) denied();
      return response(id, row.expires_at);
    });
  },
);

type PendingRenewal = {
  id: string;
  engagement_id: string;
  sealed: string | null;
  expires_at: Date | string;
};
async function validateRenewalReview(
  db: Queryable,
  a: Access,
  review: PendingRenewal,
  lock: boolean,
) {
  if (!review.sealed) return denied();
  let original: { input: RenewalDraftInput; proposal: Proposal; prepared_at: string };
  try {
    original = openPreview(
      reviewKey(a, review.id, review.engagement_id),
      review.sealed,
    ) as typeof original;
  } catch {
    return { status: "stale" as const, saved: false };
  }
  let normalizedInput: RenewalDraftInput;
  try {
    normalizedInput = renewalDraftInput.parse(original.input);
  } catch {
    return { status: "stale" as const, saved: false };
  }
  if (hasRenewalPricingExceptions(normalizedInput) && !renewalExceptionsEnabled())
    return {
      status: "blocked" as const,
      saved: false,
      reason: "exceptions_disabled" as const,
    };
  let rebuilt: Proposal;
  try {
    rebuilt = await buildProposal(
      db,
      a.auth,
      normalizedInput,
      new Date(original.prepared_at),
      lock,
    );
  } catch (error) {
    if (error instanceof ProposalBlocked) return { status: "stale" as const, saved: false };
    throw error;
  }
  if (!isDeepStrictEqual(rebuilt, original.proposal))
    return { status: "stale" as const, saved: false };

  return { status: "current" as const, rebuilt };
}

export async function renewalInvitation(db: Queryable, owner: string, engagement: string) {
  const a = await renewalAccess(owner, db, false);
  if (await openOpportunity(db, engagement)) return null;
  try {
    const source = await renewalSource(db, a.auth, engagement, false);
    requireResolvedCapability(a.auth, "accounts.create", {});
    const rows = await query<PendingRenewal & { client_digest: string; consent_digest: string }>(
      `select id,engagement_id,sealed,expires_at,client_digest,consent_digest from sales_renewal_reviews where owner_id=$1 and engagement_id=$2 and state='pending' and expires_at>clock_timestamp()`,
      [owner, engagement],
      db,
    );
    if (!rows.length) return { source };
    const [review] = rows;
    if (
      rows.length !== 1 ||
      review.client_digest !== a.c.client ||
      review.consent_digest !== a.binding
    )
      return null;
    const result = await validateRenewalReview(db, a, review, false);
    if (
      result.status !== "current" ||
      result.rebuilt.engagement_id !== engagement ||
      (await duplicateTitle(db, source.client_id, result.rebuilt.title))
    )
      return null;
    return {
      source,
      review: {
        id: review.id,
        url: a.c.origin + "/api/renewal-review?id=" + review.id,
        expires_at: new Date(renewalExpiryMillis(review.expires_at)).toISOString(),
      },
    };
  } catch (error) {
    if (error instanceof ProposalBlocked) return null;
    throw error;
  }
}

export async function reviewRenewalDraft(owner: string, id: string, action?: "save" | "cancel") {
  return transaction(async (db) => {
    const a = await renewalAccess(owner, db);
    const review = await queryOne<{
      id: string;
      engagement_id: string;
      baseline_quote_id: string | null;
      sealed: string | null;
      state: "pending" | "cancelled" | "superseded" | "saved";
      expires_at: Date | string;
    }>(
      `select id,engagement_id,baseline_quote_id,sealed,state,expires_at
       from sales_renewal_reviews
       where id=$1 and owner_id=$2 and client_digest=$3 and consent_digest=$4
         and (state='saved' or (state='pending' and expires_at>clock_timestamp()))
       for update`,
      [id, owner, a.c.client, a.binding],
      db,
    );
    if (!review) return denied();
    if (review.state === "saved") {
      const saved = await savedDraft(db, a, "d.review_id=$4", review.id);
      return saved ? { ...saved, saved: true } : denied();
    }
    if (action === "cancel") {
      await db.query(
        "update sales_renewal_reviews set state='cancelled',sealed=null where id=$1 and state='pending'",
        [review.id],
      );
      return { status: "cancelled" as const, saved: false };
    }
    const checked = await validateRenewalReview(db, a, review, true);
    if (checked.status !== "current") return checked;
    const { rebuilt } = checked;
    if (!action)
      return {
        status: "preview" as const,
        saved: false,
        proposal: rebuilt,
        preview: proposalSummary(rebuilt),
        expires_at: renewalExpiryMillis(review.expires_at),
      };
    if (action !== "save") return denied();
    const existingDeal = await openOpportunity(db, review.engagement_id);
    if (existingDeal) {
      await db.query(
        "update sales_renewal_reviews set state='superseded',sealed=null where id=$1 and state='pending'",
        [review.id],
      );
      const existing = await savedDraft(db, a, "d.deal_id=$4", existingDeal.id);
      if (existing) return { ...existing, saved: true };
      throw new Error("An open renewal opportunity already exists for this engagement.");
    }
    if (await duplicateTitle(db, rebuilt.client_id, rebuilt.title))
      return { status: "blocked" as const, saved: false, reason: "duplicate_title" as const };
    const ticket = await claimCommandReceipt<{
      id: string;
      digest: string;
      quoteId: string;
      dealId: string;
      briefId: string;
    }>(db, {
      actorId: owner,
      scope: renewalScope,
      idempotencyKey: review.id,
      payload: { action: "save", proposal: rebuilt },
    });
    if (ticket.kind !== "new") return denied();
    const briefReceiptId = randomUUID();
    const quoteReceiptId = randomUUID();
    const brief = await saveBrief(
      a.auth,
      {
        clientId: rebuilt.client_id,
        scope: {
          title: rebuilt.title,
          objective: rebuilt.objective,
          audience: rebuilt.audience,
          kpi: rebuilt.kpi,
          timeline: rebuilt.timeline,
          exclusions: rebuilt.exclusions,
          dependencies: rebuilt.dependencies,
          currency: rebuilt.currency,
          budget: rebuilt.planned_budget,
          deliverables: rebuilt.lines.map((line) => ({
            service: line.service,
            description: line.description,
            quantity: line.quantity,
            rights: line.rights,
            kind: "priced" as const,
          })),
        },
        version: 0,
        receiptId: briefReceiptId,
      },
      db,
    );
    const quote: SavedQuote = await saveSalesQuote(
      a.auth,
      {
        briefId: brief.id,
        version: brief.version,
        templateId: rebuilt.template_id,
        prices: rebuilt.lines.map((line) => ({
          rateId: line.rateId,
          expectedRate: line.standard,
          unitPrice: line.gross,
          discount: line.discount,
          reason: line.reason,
        })),
        paymentTerms: rebuilt.payment_terms,
        validUntil: rebuilt.valid_until,
        overBudget: rebuilt.over_budget,
        receiptId: quoteReceiptId,
      },
      db,
    );
    const dealId = randomUUID();
    await db.query(
      `insert into deals(
         id,account_id,quote_id,name,stage,status,probability,value,currency,expected_close_date,owner,renewal_engagement_id
       ) values($1,$2,$3,$4,'proposal','open',0,$5,$6,$7,$8,$9)`,
      [
        dealId,
        rebuilt.account_id,
        quote.id,
        rebuilt.title,
        quote.total,
        rebuilt.currency,
        rebuilt.renewal_date,
        owner,
        rebuilt.engagement_id,
      ],
    );
    await db.query("update quotes set account_id=$1,deal_id=$2 where id=$3", [
      rebuilt.account_id,
      dealId,
      quote.id,
    ]);
    await db.query("update sales_quote_reviews set digest=$1 where quote_id=$2", [
      await salesDigest(db, quote.id),
      quote.id,
    ]);
    if (quoteReviewerPilotEnabled()) {
      const manager = await queryOne<{ manager_profile_id: string | null }>(
        "select manager_profile_id from profiles where id=$1",
        [owner],
        db,
      );
      const configured =
        process.env.CLIENTOPS_GUIDED_QUOTE_REVIEWER ?? process.env.CLIENTOPS_QUOTATION_REVIEWER;
      if (!manager?.manager_profile_id && configured && configured !== owner) {
        const reviewer = await queryOne<{ id: string }>(
          "select id from profiles where id=$1 and role='manager' and status='active'",
          [configured],
          db,
        );
        if (reviewer)
          await db.query(
            `insert into sales_quote_reviewer_assignments(quote_id,owner_id,reviewer_id,reason)
             values($1,$2,$3,'Renewal quotation UAT pilot')`,
            [quote.id, owner, reviewer.id],
          );
      }
    }
    const renewalId = randomUUID();
    const saved = await queryOne<{ id: string; proposal_digest: string }>(
      `insert into sales_renewal_drafts(
         id,owner_id,engagement_id,client_id,account_id,baseline_quote_id,source_job_id,review_id,
         receipt_id,deal_id,brief_id,quote_id,proposal
       ) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)
       returning id,encode(sha256(convert_to(proposal::text,'UTF8')),'hex') proposal_digest`,
      [
        renewalId,
        owner,
        rebuilt.engagement_id,
        rebuilt.client_id,
        rebuilt.account_id,
        rebuilt.baseline.status === "verified" ? rebuilt.baseline.quote_id : null,
        rebuilt.baseline.status === "verified" ? (rebuilt.baseline.job_id ?? null) : null,
        review.id,
        ticket.id,
        dealId,
        brief.id,
        quote.id,
        JSON.stringify(rebuilt),
      ],
      db,
    );
    if (!saved) denied();
    await completeCommandReceipt(db, ticket.id, {
      id: saved.id,
      digest: saved.proposal_digest,
      quoteId: quote.id,
      quoteNumber: quote.number,
      dealId,
      briefId: brief.id,
    });
    const updated = await queryOne(
      "update sales_renewal_reviews set state='saved',sealed=null where id=$1 and state='pending' returning id",
      [review.id],
      db,
    );
    if (!updated) denied();
    const result = await savedDraft(db, a, "d.review_id=$4", review.id);
    if (!result) denied();
    return { ...result, saved: true };
  });
}

export async function listRenewalDrafts(owner: string, company?: string) {
  return transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read, read only");
    const items = await readRenewalDrafts(db, owner, { company });
    return { items: items.map(({ summary }) => summary) };
  });
}

export async function readRenewalDrafts(
  db: Queryable,
  owner: string,
  filter: { company?: string } | { engagements: string[] },
) {
  const a = await renewalAccess(owner, db, false);
  const targeted = "engagements" in filter;
  const rows = await query<SavedRenewalRow>(
    savedSelect(true) +
      (targeted
        ? " and d.engagement_id=any($4::uuid[]) order by d.created_at desc,d.id"
        : " and ($4::text is null or strpos(lower(d.proposal->>'company'),lower($4))>0) order by d.created_at desc,d.id limit 5"),
    [owner, a.c.client, a.binding, targeted ? filter.engagements : filter.company?.trim() || null],
    db,
  );
  const followthrough = renewalFollowthroughEnabled();
  const approvalTable = await guidedApprovalReviewsAvailable(db);
  const ids = rows.map((row) => row.quote_id);
  const approvals = await renewalApprovalBatch(db, a.auth, ids, followthrough && approvalTable);
  const progressRows = followthrough ? await renewalProgressRows(db, a.auth, ids) : null;
  const items: {
    reviewId: string;
    summary: SavedRenewal & { progress?: Awaited<ReturnType<typeof renewalProgress>> };
  }[] = [];
  for (const row of rows) {
    const listed = approvals.get(row.quote_id);
    if (!listed) continue;
    const summary = await savedSummary(db, a, row, true, listed);
    if (!summary) continue;
    if (!progressRows) {
      items.push({ reviewId: row.review_id, summary });
      continue;
    }
    const quote = progressRows.get(row.quote_id);
    if (!quote) return denied();
    const { review, approval } = listed;
    const receipt = review?.receipt;
    const evidence =
      receipt &&
      receipt.approvalId === approval?.id &&
      receipt.quoteId === quote.id &&
      receipt.ownerId === owner
        ? {
            approval_id: receipt.approvalId,
            approval_request_receipt: receipt.receiptId,
            reviewer_name: receipt.reviewerName,
          }
        : null;
    items.push({
      reviewId: row.review_id,
      summary: {
        ...summary,
        progress: await renewalProgress(db, a.auth, quote.id, review, approvalTable, evidence, {
          quote,
          approval,
          canRequest: listed.canRequest,
          managerReady: listed.managerReady,
        }),
      },
    });
  }
  return items;
}

export type RenewalDraftPreview = ReturnType<typeof proposalSummary>;
export type RenewalDraftProposal = Proposal;
export type RenewalDraftSaved = Awaited<ReturnType<typeof listRenewalDrafts>>["items"][number];
