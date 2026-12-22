import { randomUUID } from "node:crypto";
import { clientSessionStepKey } from "@/server/native-ops/client-session-continuation.server";
import {
  checkCommercialReview,
  reviewStillLive,
  reviewPreparation,
  reviewStopped,
  supersedeCommercialReview,
} from "./review-guard.server";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { evaluateAuthorization } from "@/lib/admin/policy";
import {
  priceProposalOptions,
  proposalAlternativesInput,
  type PricedProposalOption,
  type ProposalAlternativesInput,
  type ProposalOptionSuggestion,
  type ProposalPreference,
} from "@/lib/proposal-alternatives";
import { localDay } from "@/lib/sales-briefing";
import type { Rate } from "@/lib/sales-scope";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { query, queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { refFor, visible } from "@/server/native-ops/briefing-access.server";
import { openPreview, previewKey, sealPreview } from "./draft-preview.server";
import { draftAccess } from "./lead-draft.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { denied } from "./sales-brief.server";
import { salesDigestSql } from "./sales-guard.server";

const saveScope = "proposal.options.save";
const listLimit = 20;
const stale = { status: "stale", saved: false } as const;

export function proposalAlternativesEnabled(): boolean {
  return process.env.CLIENTOPS_PROPOSAL_ALTERNATIVES === "true";
}

// Native reminders need the same owner capabilities as Sasha, independent of MCP consent.
export function requireProposalCapabilities(auth: RequestAuthorization) {
  const target = { ownerProfileId: auth.actor.profileId };
  for (const capability of [
    "leads.view",
    "leads.create",
    "accounts.view",
    "quotes.view",
    "quotes.create",
  ] as const)
    requireResolvedCapability(auth, capability, target);
}

export async function proposalAccess(owner: string, db: Queryable, lock = true) {
  const access = await draftAccess(owner, db, lock ? "no key update" : "none");
  requireProposalCapabilities(access.auth);
  return access;
}

export type ProposalAccess = Awaited<ReturnType<typeof proposalAccess>>;

export type ProposalOpportunity = {
  id: string;
  owner: string;
  name: string;
  stage: string;
  status: string;
  value: number;
  probability: number;
  currency: string;
  expected_close_date: string | null;
  quote_id: string | null;
  lead_id: string | null;
  lead_account_id: string | null;
  lead_status: string | null;
  account_id: string | null;
  client_id: string | null;
  contact_id: string | null;
  source_campaign_id: string | null;
  subject_type: "lead" | "client";
  subject_name: string;
  updated_at: string;
};

function reference(owner: string, id: string) {
  return refFor(owner, "proposal-opportunity:" + id);
}

export function canEdit(
  access: Pick<ProposalAccess, "auth">,
  type: "lead" | "account" | "client" | "quote" | "deal",
  id: string,
) {
  const { actor, overrides, now } = access.auth;
  return (
    visible(access.auth, type, id) &&
    evaluateAuthorization({
      actor,
      overrides,
      now,
      capability:
        type === "lead" ? "leads.update" : type === "quote" ? "quotes.update" : "accounts.update",
      target: { resourceType: type, resourceId: id, ownerProfileId: actor.profileId },
    }).allowed
  );
}

const openDeal = `d.status='open' and d.stage not in ('won','lost')
  and d.renewal_engagement_id is null
  and not exists (select 1 from sales_renewal_drafts renewal where renewal.deal_id=d.id)`;

export function readProposalOpportunities(
  db: Queryable,
  auth: RequestAuthorization,
  ids: readonly string[] | null,
): Promise<ProposalOpportunity[]> {
  return ownedOpportunities(db, { auth }, ids);
}

async function ownedOpportunities(
  db: Queryable,
  access: Pick<ProposalAccess, "auth">,
  ids: readonly string[] | null,
  history = false,
) {
  const rows = await query<ProposalOpportunity>(
    `select d.id,d.owner,d.name,d.stage,d.status,d.value,d.probability,d.currency,
       d.expected_close_date::text,d.quote_id,d.lead_id,d.account_id,d.contact_id,d.source_campaign_id,
       extract(epoch from d.updated_at)::text updated_at,l.account_id lead_account_id,l.status lead_status,
       c.id client_id,case when d.lead_id is not null then 'lead' else 'client' end subject_type,
       coalesce(l.company_name,c.company_name) subject_name
     from deals d
     left join leads l on l.id=d.lead_id and l.assigned_to=d.owner
     left join accounts a on a.id=coalesce(d.account_id,l.account_id) and a.account_owner=d.owner
     left join clients c on d.lead_id is null and c.account_id=a.id and c.account_owner=d.owner
     where d.owner=$1 and ($2::uuid[] is null or d.id=any($2))
       ${history ? "" : `and ${openDeal}`}
       and (coalesce(d.account_id,l.account_id) is null or a.id is not null)
       and (d.account_id is null or l.account_id is null or d.account_id=l.account_id)
       and (l.id is not null or (c.id is not null and not exists (
         select 1 from clients other where other.account_id=a.id and other.account_owner=d.owner and other.id<>c.id
       )))
     order by d.updated_at desc,d.id`,
    [access.auth.actor.profileId, ids],
    db,
  );
  return rows.filter((row) => editableOpportunity(access, row));
}

function editableOpportunity(access: Pick<ProposalAccess, "auth">, row: ProposalOpportunity) {
  const accountId = row.account_id ?? row.lead_account_id;
  const subjectId = row.lead_id ?? row.client_id;
  return (
    subjectId &&
    canEdit(access, "deal", row.id) &&
    (!accountId || canEdit(access, "account", accountId)) &&
    canEdit(access, row.subject_type, subjectId)
  );
}

// NO KEY UPDATE on the profile does not block a new scoped denial.
// Reload after the deal, destination, catalogue and pending review locks.
export async function requireProposalReviewScope(
  db: Queryable,
  access: ProposalAccess,
  deal: ProposalOpportunity,
  destination?: { quote_id: string; brief_id: string },
) {
  const fresh = await proposalAccess(access.c.owner, db);
  if (fresh.binding !== access.binding || !editableOpportunity(fresh, deal)) return denied();
  const { reviewRelationships } =
    await import("@/server/native-ops/client-session-directory.server");
  const nodes = await reviewRelationships(fresh.auth, db);
  const node = (kind: string, id: string) =>
    nodes.get(refFor(fresh.c.owner, "client-session:" + kind + ":" + id));
  if (node("opportunity", deal.id)?.locator.source !== "deal") return denied();
  if (
    destination &&
    (!canEdit(fresh, "quote", destination.quote_id) ||
      !visible(fresh.auth, "sales_brief", destination.brief_id) ||
      node("quotation", destination.quote_id)?.locator.source !== "quote")
  )
    return denied();
}

export async function proposalOpportunity(db: Queryable, access: ProposalAccess, id: string) {
  const owner = access.c.owner;
  const deal = await queryOne<Pick<ProposalOpportunity, "account_id" | "lead_id">>(
    `select d.account_id,d.lead_id from deals d where d.id=$1 and d.owner=$2 and ${openDeal} for update`,
    [id, owner],
    db,
  );
  if (!deal) return null;
  let accountId = deal.account_id;
  if (deal.lead_id) {
    const lead = await queryOne<{ account_id: string | null }>(
      "select account_id from leads where id=$1 and assigned_to=$2 for update",
      [deal.lead_id, owner],
      db,
    );
    if (!lead) return null;
    accountId ??= lead.account_id;
  }
  if (accountId) {
    const account = await queryOne(
      "select id from accounts where id=$1 and account_owner=$2 for update",
      [accountId, owner],
      db,
    );
    if (!account) return null;
    if (!deal.lead_id)
      await db.query("select id from clients where account_id=$1 order by id for update", [
        accountId,
      ]);
  }
  const rows = await ownedOpportunities(db, access, [id]);
  return rows.length === 1 ? rows[0] : null;
}

type LinkedQuote = {
  opportunity_id: string;
  id: string;
  client_id: string | null;
  lead_id: string | null;
  editable: boolean;
};

export const proposalDraftEligibleSql = `(
  q.status in ('draft','revised') and q.approved_by is null
  and q.issued_version_id is null and q.accepted_version_id is null
  and q.accepted_at is null and q.accepted_by is null
  and b.issued_quote_id is null and b.accepted_quote_id is null
  and b.created_by=q.created_by and b.lead_id is not distinct from q.lead_id
  and b.client_id is not distinct from q.client_id and b.version=r.brief_version
  and r.replaces_id is null and r.digest=${salesDigestSql}
  and not exists(select 1 from quotes sibling where sibling.sales_brief_id=b.id and sibling.id<>q.id)
  and not exists(select 1 from sales_renewal_drafts where quote_id=q.id or brief_id=b.id)
  and not exists(select 1 from human_approvals where approval_type='quote_send' and context_data->>'quote_id'=q.id::text)
  and not exists(select 1 from guided_quote_approval_reviews where quote_id=q.id and state='confirmed')
  and not exists(select 1 from quote_versions where quote_id=q.id and reason in ('issued','accepted'))
  and not exists(select 1 from guided_quotation_sends where quote_id=q.id)
)`;

async function promotionBlockers(
  db: Queryable,
  access: ProposalAccess,
  deals: ProposalOpportunity[],
) {
  const linked = await query<LinkedQuote>(
    `select d.id opportunity_id,q.id,q.client_id,q.lead_id,
       (q.created_by=d.owner and q.currency=d.currency
        and (q.deal_id is null or q.deal_id=d.id) and (q.account_id is null or q.account_id=d.account_id)
        and not exists(select 1 from deals other where other.quote_id=q.id and other.id<>d.id)
        and ${proposalDraftEligibleSql}
       ) editable
     from deals d join quotes q on q.id=d.quote_id or q.deal_id=d.id
     left join sales_briefs b on b.id=q.sales_brief_id
     left join sales_quote_reviews r on r.quote_id=q.id and r.brief_id=b.id
     left join sales_brief_versions v on v.brief_id=b.id and v.version=r.brief_version
     where d.owner=$1 and d.id=any($2::uuid[])`,
    [access.c.owner, deals.map((deal) => deal.id)],
    db,
  );
  const blockers = new Map<string, string>();
  for (const deal of deals) {
    const quotes = linked.filter((quote) => quote.opportunity_id === deal.id);
    if (!quotes.length && !deal.quote_id) continue;
    const quote = quotes[0];
    if (
      quotes.length !== 1 ||
      !quote.editable ||
      quote.lead_id !== deal.lead_id ||
      quote.client_id !== deal.client_id ||
      !canEdit(access, "quote", quote.id)
    )
      blockers.set(deal.id, "Review the existing quotation before promoting an option.");
  }
  return blockers;
}

export async function listProposalOpportunities(owner: string) {
  return transaction(async (db) => {
    const access = await proposalAccess(owner, db);
    const rows = await ownedOpportunities(db, access, null);
    const deals = rows.slice(0, listLimit);
    const blockers = await promotionBlockers(db, access, deals);
    const items = deals.map((deal) => ({
      reference: reference(owner, deal.id),
      name: deal.name,
      subject_type: deal.subject_type,
      subject_name: deal.subject_name,
      stage: deal.stage,
      currency: deal.currency,
      expected_close_date: deal.expected_close_date,
      promotion_blocker: blockers.get(deal.id) ?? null,
    }));
    return { items, truncated: rows.length > listLimit };
  });
}

type SharedProposal = {
  title: string;
  opportunity_reference: string;
  opportunity_name: string;
  subject_type: "lead" | "client";
  subject_name: string;
  objective: string;
  audience: string;
  kpi: string;
  payment_terms: string;
  valid_until: string;
  business_unit: string;
  currency: string;
  planned_budget: number | null;
  preference: ProposalPreference | null;
  suggestion: ProposalOptionSuggestion | null;
};

export type ProposalAlternativesSnapshot = SharedProposal & {
  options: Array<
    Omit<PricedProposalOption, "lines"> & {
      lines: Omit<PricedProposalOption["lines"][number], "rate_id">[];
    }
  >;
};

export type StoredProposalSnapshot = SharedProposal & {
  input: ProposalAlternativesInput;
  opportunity: ProposalOpportunity;
  template_id: string;
  template_digest: string;
  terms_and_conditions: string | null;
  rates: Rate[];
  options: PricedProposalOption[];
};

export function publicProposalSnapshot(
  stored: StoredProposalSnapshot,
): ProposalAlternativesSnapshot {
  const {
    input: _input,
    opportunity: _deal,
    template_id: _template,
    template_digest: _digest,
    terms_and_conditions: _terms,
    rates: _rates,
    options,
    ...shared
  } = stored;
  return {
    ...shared,
    options: options.map(({ lines, ...option }) => ({
      ...option,
      lines: lines.map(({ rate_id: _rate, ...line }) => line),
    })),
  };
}

type ProposalTemplate = {
  id: string;
  business_unit: string;
  default_terms_and_conditions: string | null;
  digest: string;
};

function rateIds(input: ProposalAlternativesInput) {
  return input.options.flatMap((option) => option.deliverables.map((line) => line.rate_id));
}

function matchesOpportunity(
  auth: RequestAuthorization,
  opportunity: ProposalOpportunity,
  input: ProposalAlternativesInput,
) {
  const owner = auth.actor.profileId;
  return (
    opportunity.owner === owner &&
    input.opportunity_reference === reference(owner, opportunity.id) &&
    input.currency === opportunity.currency
  );
}

async function snapshotEvidence(
  db: Queryable,
  auth: RequestAuthorization,
  inputs: ProposalAlternativesInput[],
  lock = true,
) {
  const share = lock ? " for share" : "";
  const rates = await query<Rate>(
    `select id,service,unit_price,currency from pricing_templates
     where active and id=any($1::uuid[]) order by id${share}`,
    [[...new Set(inputs.flatMap(rateIds))]],
    db,
  );
  const templates = await query<ProposalTemplate>(
    `select id,business_unit,default_terms_and_conditions,
       encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') digest
     from quote_templates t where id=any($1::uuid[]) and active and business_unit is not null
     order by id${share}`,
    [[...new Set(inputs.map((input) => input.template_id))]],
    db,
  );
  return {
    today: localDay(new Date(), auth.session.profile.timezone || "Asia/Singapore"),
    rates: new Map(rates.map((rate) => [rate.id, rate])),
    templates: new Map(templates.map((template) => [template.id, template])),
  };
}

function buildSnapshot(
  evidence: Awaited<ReturnType<typeof snapshotEvidence>>,
  opportunity: ProposalOpportunity,
  input: ProposalAlternativesInput,
  optionIds: string[],
): StoredProposalSnapshot | null {
  const template = evidence.templates.get(input.template_id.toLowerCase());
  if (!template || input.valid_until < evidence.today) return null;
  // Keep the original PostgreSQL UUID order and only this comparison's rates.
  const rates: Rate[] = [];
  for (const id of [...new Set(rateIds(input))].sort()) {
    const rate = evidence.rates.get(id);
    if (!rate) return null;
    rates.push(rate);
  }
  let priced: ReturnType<typeof priceProposalOptions>;
  try {
    priced = priceProposalOptions(input, rates, optionIds);
  } catch {
    return null;
  }
  return {
    input,
    opportunity,
    rates,
    template_id: template.id,
    template_digest: template.digest,
    terms_and_conditions: template.default_terms_and_conditions,
    title: input.title,
    opportunity_reference: input.opportunity_reference,
    opportunity_name: opportunity.name,
    subject_type: opportunity.subject_type,
    subject_name: opportunity.subject_name,
    objective: input.objective,
    audience: input.audience,
    kpi: input.kpi,
    payment_terms: input.payment_terms,
    valid_until: input.valid_until,
    business_unit: template.business_unit,
    currency: input.currency,
    planned_budget: input.planned_budget,
    preference: input.preference ?? null,
    ...priced,
  };
}

const snapshotSource = z.object({
  input: proposalAlternativesInput,
  options: z
    .array(z.object({ option_id: z.uuid() }))
    .min(2)
    .max(4),
});

export type ProposalSnapshotCandidate = {
  key: string;
  opportunity: ProposalOpportunity;
  stored: StoredProposalSnapshot;
};

export async function rebuildProposalSnapshots(
  db: Queryable,
  auth: RequestAuthorization,
  candidates: readonly ProposalSnapshotCandidate[],
  lock = true,
): Promise<Map<string, StoredProposalSnapshot>> {
  const result = new Map<string, StoredProposalSnapshot>();
  const valid = candidates.flatMap((candidate) => {
    const source = snapshotSource.safeParse(candidate.stored);
    return source.success &&
      candidate.stored.opportunity &&
      matchesOpportunity(auth, candidate.opportunity, source.data.input)
      ? [{ ...candidate, ...source.data }]
      : [];
  });
  if (!valid.length) return result;
  const evidence = await snapshotEvidence(
    db,
    auth,
    valid.map(({ input }) => input),
    lock,
  );
  for (const { key, opportunity, stored, input, options } of valid) {
    const rebuilt = buildSnapshot(
      evidence,
      opportunity,
      input,
      options.map((option) => option.option_id),
    );
    if (!rebuilt) continue;
    const { quote_id, value, updated_at } = opportunity;
    const current = {
      ...stored,
      opportunity: { ...stored.opportunity, quote_id, value, updated_at },
    };
    if (isDeepStrictEqual(rebuilt, current)) result.set(key, rebuilt);
  }
  return result;
}

export async function rebuildProposalSnapshot(
  db: Queryable,
  access: ProposalAccess,
  opportunity: ProposalOpportunity,
  stored: StoredProposalSnapshot,
) {
  const snapshots = await rebuildProposalSnapshots(db, access.auth, [
    { key: opportunity.id, opportunity, stored },
  ]);
  return snapshots.get(opportunity.id) ?? null;
}

function reviewKey(access: ProposalAccess, id: string, dealId: string) {
  return previewKey(access.c.key, [
    "proposal-options-v1",
    access.c.owner,
    access.c.client,
    access.binding,
    id,
    dealId,
  ]);
}

function comparisonStep(
  owner: string,
  opportunity: string,
  version: number,
  pending?: { id: string; expires_at: Date; origin: string },
) {
  const ref = refFor(owner, "client-session:opportunity:" + opportunity);
  return clientSessionStepKey(
    owner,
    ref,
    pending
      ? {
          action: "proposal_comparison",
          owner: "You",
          due: null,
          label: "Review the proposed alternatives.",
          reason: "Comparison awaiting confirmation",
          expectation: { review_id: pending.id },
          link: {
            label: "Review proposal options",
            audience: "you",
            url: pending.origin + "/api/proposal-options?id=" + pending.id,
            expires_at: new Date(pending.expires_at).toISOString(),
          },
        }
      : {
          action: "prepare_proposal_alternatives",
          owner: "You",
          due: null,
          label: "Confirm the options and scope to compare.",
          reason: "Open opportunity",
          expectation: { version },
          call: {
            name: "prepare_proposal_alternatives",
            arguments: { opportunity_reference: reference(owner, opportunity) },
          },
        },
  );
}

export const prepareProposalAlternatives = reviewPreparation(
  async (owner: string, raw: Record<string, unknown>, request) => {
    if (!proposalAlternativesEnabled()) return denied();
    const input = proposalAlternativesInput.parse(raw);
    return transaction(async (db) => {
      if (request) await db.query("set transaction isolation level read committed");
      const access = await proposalAccess(owner, db);
      const candidates = await query<{ id: string }>(
        `select d.id from deals d where d.owner=$1 and ${openDeal}`,
        [owner],
        db,
      );
      const matches = candidates.filter(
        (deal) => reference(owner, deal.id) === input.opportunity_reference,
      );
      if (matches.length !== 1) return denied();
      const opportunity = await proposalOpportunity(db, access, matches[0].id);
      if (!opportunity || !matchesOpportunity(access.auth, opportunity, input)) return denied();
      const optionIds = input.options.map(() => randomUUID());
      const evidence = await snapshotEvidence(db, access.auth, [input]);
      const snapshot = buildSnapshot(evidence, opportunity, input, optionIds);
      if (!snapshot) return denied();
      const response = (id: string, expires: Date | string, content: StoredProposalSnapshot) => ({
        status: "preview" as const,
        saved: false as const,
        review_id: id,
        review_url: access.c.origin + "/api/proposal-options?id=" + id,
        expires: new Date(expires).toISOString(),
        snapshot: publicProposalSnapshot(content),
      });
      const history =
        request &&
        (await queryOne<{ version: number }>(
          "select count(*)::int+1 as version from proposal_option_sets where owner_id=$1 and opportunity_id=$2",
          [owner, opportunity.id],
          db,
        ));
      const version = history?.version ?? 1;
      let content = snapshot;
      const choice =
        request &&
        (await checkCommercialReview(
          db,
          access,
          request,
          "comparison",
          opportunity.id,
          comparisonStep(owner, opportunity.id, version),
          (row) => {
            const stored = openComparison(access, row.id, opportunity.id, row.sealed);
            if (!stored) return denied();
            const prior = snapshotSource.parse(stored);
            if (prior.options.length !== input.options.length) return false;
            // Option UUIDs are assigned at preparation. Re-price with the original
            // IDs so both the suggestion and every individual line must match.
            const rebuilt = buildSnapshot(
              evidence,
              opportunity,
              input,
              prior.options.map((o) => o.option_id),
            );
            if (!rebuilt || !isDeepStrictEqual(stored, rebuilt)) return false;
            content = rebuilt;
            return true;
          },
          (row) =>
            comparisonStep(owner, opportunity.id, version, { ...row, origin: access.c.origin }),
        ));
      if (choice && !("id" in choice)) return choice;
      if (request) await requireProposalReviewScope(db, access, opportunity);
      if (choice?.status === "reuse") {
        if (!(await reviewStillLive(db, owner, "comparison", opportunity.id, choice.id)))
          return reviewStopped("gone");
        return response(choice.id, choice.expires_at, content);
      }
      const id = choice?.id ?? randomUUID();
      const sealed = sealPreview(reviewKey(access, id, opportunity.id), snapshot);
      if (!(await supersedeCommercialReview(db, owner, "comparison", opportunity.id, choice)))
        return reviewStopped("gone");
      const review = await queryOne<{ expires_at: string | Date }>(
        `with prepared as (select clock_timestamp() as created)
       insert into proposal_option_reviews(id,owner_id,opportunity_id,client_digest,consent_digest,sealed,created_at,expires_at)
       select $1,$2,$3,$4,$5,$6,created,created+interval '60 minutes' from prepared returning expires_at`,
        [id, owner, opportunity.id, access.c.client, access.binding, sealed],
        db,
      );
      if (!review) return denied();
      return response(id, review.expires_at, snapshot);
    });
  },
);

type SavedSet = {
  id: string;
  opportunity_id: string;
  receipt_id: string;
  snapshot: StoredProposalSnapshot;
  created_at: string | Date;
};

const savedSelect = `select s.id,s.opportunity_id,s.receipt_id,s.snapshot,s.created_at
  from proposal_option_sets s
  join proposal_option_reviews r on r.id=s.review_id and r.owner_id=s.owner_id
    and r.opportunity_id=s.opportunity_id and r.state='saved'
  join command_receipts receipt on receipt.id=s.receipt_id and receipt.actor_id=s.owner_id
    and receipt.scope='${saveScope}' and receipt.idempotency_key=r.id::text
    and receipt.result->>'receipt'=s.receipt_id::text
    and receipt.result->>'option_set_id'=s.id::text
    and receipt.result->>'digest'=encode(sha256(convert_to(s.snapshot::text,'UTF8')),'hex')
  where s.owner_id=$1 and r.client_digest=$2 and r.consent_digest=$3`;

export async function proposalOptionSet(
  db: Queryable,
  access: ProposalAccess,
  id: string,
  by: "set" | "review" = "set",
  lock = true,
) {
  const row = await queryOne<SavedSet>(
    savedSelect +
      (by === "review" ? " and r.id=$4" : " and s.id=$4") +
      (lock ? " for share of receipt" : ""),
    [access.c.owner, access.c.client, access.binding, id],
    db,
  );
  if (!row) return null;
  const [current] = await ownedOpportunities(db, access, [row.opportunity_id], true);
  return sameSubject(row, current) ? row : null;
}

export async function readProposalSnapshotCandidates(
  db: Queryable,
  access: ProposalAccess,
  setIds: readonly string[],
): Promise<ProposalSnapshotCandidate[]> {
  if (!setIds.length) return [];
  const sets = await query<SavedSet>(
    savedSelect + " and s.id=any($4::uuid[])",
    [access.c.owner, access.c.client, access.binding, setIds],
    db,
  );
  if (!sets.length) return [];
  const deals = await readProposalOpportunities(
    db,
    access.auth,
    sets.map((set) => set.opportunity_id),
  );
  const byId = new Map(deals.map((deal) => [deal.id, deal]));
  return sets.flatMap((set) => {
    const opportunity = byId.get(set.opportunity_id);
    return opportunity && sameSubject(set, opportunity)
      ? [{ key: set.id, opportunity, stored: set.snapshot }]
      : [];
  });
}

function sameSubject(row: SavedSet, current: ProposalOpportunity | undefined) {
  const original = row.snapshot.opportunity;
  return (
    current &&
    original &&
    current.id === original.id &&
    current.owner === original.owner &&
    current.lead_id === original.lead_id &&
    current.client_id === original.client_id &&
    current.account_id === original.account_id &&
    current.lead_account_id === original.lead_account_id &&
    row.snapshot.opportunity_reference === reference(current.owner, current.id)
  );
}

function savedResult(row: SavedSet) {
  return {
    status: "saved" as const,
    saved: true as const,
    receipt: row.receipt_id,
    option_set_id: row.id,
    snapshot: publicProposalSnapshot(row.snapshot),
  };
}

type ReviewResult =
  | { status: "pending"; expires: string; snapshot: ProposalAlternativesSnapshot }
  | ReturnType<typeof savedResult>
  | { status: "cancelled"; saved: false }
  | typeof stale;

const deadline = "least(expires_at,created_at+interval '60 minutes')";

function openComparison(access: ProposalAccess, id: string, opportunity: string, sealed: string) {
  try {
    return openPreview(reviewKey(access, id, opportunity), sealed) as StoredProposalSnapshot;
  } catch {
    return null;
  }
}

export async function pendingComparisons(
  db: Queryable,
  access: ProposalAccess,
  opportunities: ProposalOpportunity[],
) {
  const byId = new Map(opportunities.map((deal) => [deal.id, deal]));
  const reviews = await query<{
    id: string;
    opportunity_id: string;
    sealed: string | null;
    expires: string;
    client_digest: string;
    consent_digest: string;
  }>(
    `select id,opportunity_id,sealed,${deadline} expires,client_digest,consent_digest
     from proposal_option_reviews where owner_id=$1 and opportunity_id=any($2::uuid[]) and state='pending' and ${deadline}>clock_timestamp()`,
    [access.c.owner, [...byId.keys()]],
    db,
  );
  const result = new Map<string, { id: string; url: string; expires_at: string } | null>();
  const candidates = reviews.flatMap((r) => {
    result.set(r.opportunity_id, null);
    const opportunity = byId.get(r.opportunity_id);
    if (
      !opportunity ||
      !r.sealed ||
      r.client_digest !== access.c.client ||
      r.consent_digest !== access.binding
    )
      return [];
    const stored = openComparison(access, r.id, r.opportunity_id, r.sealed);
    return stored && isDeepStrictEqual(stored.opportunity, opportunity)
      ? [{ key: r.id, opportunity, stored }]
      : [];
  });
  const current = await rebuildProposalSnapshots(db, access.auth, candidates, false);
  for (const row of reviews) {
    if (
      current.has(row.id) &&
      reviews.filter((r) => r.opportunity_id === row.opportunity_id).length === 1
    )
      result.set(row.opportunity_id, {
        id: row.id,
        url: access.c.origin + "/api/proposal-options?id=" + row.id,
        expires_at: new Date(row.expires).toISOString(),
      });
  }
  return result;
}

export async function reviewProposalOptions(
  owner: string,
  id: string,
  action?: "save" | "cancel",
): Promise<ReviewResult> {
  if (!z.uuid().safeParse(id).success) return denied();
  return transaction<ReviewResult>(async (db) => {
    const access = await proposalAccess(owner, db);
    const binding = [owner, access.c.client, access.binding, id];
    const review = await queryOne<{
      opportunity_id: string;
      state: string;
      sealed: string | null;
      expires: Date | string;
      valid: boolean;
    }>(
      `select opportunity_id,state,sealed,${deadline} expires,${deadline}>clock_timestamp() valid
       from proposal_option_reviews where owner_id=$1 and client_digest=$2 and consent_digest=$3
       and id=$4 for update`,
      binding,
      db,
    );
    if (!review) return denied();
    if (review.state === "saved") {
      const row = await proposalOptionSet(db, access, id, "review");
      return row ? savedResult(row) : denied();
    }
    if (!proposalAlternativesEnabled()) return denied();
    if (review.state !== "pending" || !review.valid || !review.sealed) return stale;
    if (action === "cancel") {
      await db.query(
        "update proposal_option_reviews set state='cancelled',sealed=null where id=$1 and owner_id=$2",
        [id, owner],
      );
      return { status: "cancelled", saved: false };
    }
    const original = openComparison(access, id, review.opportunity_id, review.sealed);
    if (!original) return stale;
    const opportunity = await proposalOpportunity(db, access, review.opportunity_id);
    if (!opportunity || !isDeepStrictEqual(original.opportunity, opportunity)) return stale;
    const rebuilt = await rebuildProposalSnapshot(db, access, opportunity, original);
    if (!rebuilt) return stale;
    if (action === undefined)
      return {
        status: "pending",
        expires: new Date(review.expires).toISOString(),
        snapshot: publicProposalSnapshot(rebuilt),
      };
    if (action !== "save" || !proposalAlternativesEnabled()) return denied();
    const closed = await queryOne(
      `update proposal_option_reviews set state='saved',sealed=null
       where id=$1 and owner_id=$2 and state='pending' and ${deadline}>clock_timestamp() returning id`,
      [id, owner],
      db,
    );
    if (!closed) return stale;
    const ticket = await claimCommandReceipt(db, {
      scope: saveScope,
      actorId: owner,
      idempotencyKey: id,
      payload: rebuilt,
    });
    if (ticket.kind !== "new") return denied();
    const created = await queryOne<SavedSet & { digest: string }>(
      `insert into proposal_option_sets(owner_id,opportunity_id,review_id,receipt_id,snapshot)
       values($1,$2,$3,$4,$5::jsonb)
       returning id,opportunity_id,receipt_id,snapshot,created_at,
         encode(sha256(convert_to(snapshot::text,'UTF8')),'hex') digest`,
      [owner, opportunity.id, id, ticket.id, JSON.stringify(rebuilt)],
      db,
    );
    if (!created) return denied();
    await completeCommandReceipt(db, ticket.id, {
      option_set_id: created.id,
      receipt: ticket.id,
      digest: created.digest,
    });
    return savedResult(created);
  });
}

type Promotion = {
  option_set_id: string;
  option_id: string;
  receipt: string;
  quote_id: string;
  quote_number: string | null;
  quote_status: string;
};

async function promotionsForSets(db: Queryable, access: ProposalAccess, sets: SavedSet[]) {
  if (!sets.length) return [];
  const rows = await query<Promotion>(
    `select p.option_set_id,p.option_id,p.receipt_id receipt,q.id quote_id,q.number quote_number,q.status quote_status
     from proposal_option_promotions p
     join proposal_option_promotion_reviews r on r.id=p.review_id and r.owner_id=p.owner_id
       and r.opportunity_id=p.opportunity_id and r.option_set_id=p.option_set_id and r.option_id=p.option_id
       and r.receipt_id=p.receipt_id and r.result_quote_id=p.quote_id and r.state='saved'
     join command_receipts receipt on receipt.id=p.receipt_id and receipt.actor_id=p.owner_id
       and receipt.scope='proposal.options.promote' and receipt.idempotency_key=r.id::text
       and receipt.result is not null
     join quotes q on q.id=p.quote_id and q.created_by=p.owner_id and q.sales_brief_id=p.brief_id
       and (q.deal_id is null or q.deal_id=p.opportunity_id)
     join sales_briefs b on b.id=p.brief_id and b.created_by=p.owner_id
     where p.owner_id=$1 and r.client_digest=$2 and r.consent_digest=$3 and p.option_set_id=any($4::uuid[])
     order by p.created_at desc,p.id`,
    [access.c.owner, access.c.client, access.binding, sets.map((row) => row.id)],
    db,
  );
  return rows.filter((row) => visible(access.auth, "quote", row.quote_id));
}

export async function listProposalOptions(owner: string, opportunityReference?: string) {
  return transaction(async (db) => {
    const access = await proposalAccess(owner, db);
    const rows = await query<SavedSet>(
      savedSelect +
        ` and ($4::text is null or s.snapshot->>'opportunity_reference'=$4)
        order by s.created_at desc,s.id desc`,
      [owner, access.c.client, access.binding, opportunityReference ?? null],
      db,
    );
    const ids = [...new Set(rows.map((row) => row.opportunity_id))];
    const current = await ownedOpportunities(db, access, ids, true);
    const deals = new Map(current.map((deal) => [deal.id, deal]));
    const owned = rows.filter((row) => sameSubject(row, deals.get(row.opportunity_id)));
    const sets = owned.slice(0, listLimit);
    const promotions = await promotionsForSets(db, access, sets);
    const items = sets.map(({ id, receipt_id, snapshot, created_at }) => ({
      option_set_id: id,
      receipt: receipt_id,
      opportunity_reference: snapshot.opportunity_reference,
      title: snapshot.title,
      currency: snapshot.currency,
      planned_budget: snapshot.planned_budget,
      options: snapshot.options.map(({ option_id, name, total, over_budget, budget_variance }) => ({
        option_id,
        name,
        total,
        over_budget,
        budget_variance,
      })),
      suggestion: snapshot.suggestion,
      created_at: new Date(created_at).toISOString(),
      promotions: promotions.flatMap((promotion) => {
        if (promotion.option_set_id !== id) return [];
        const option = snapshot.options.find((item) => item.option_id === promotion.option_id);
        if (!option) return [];
        return [
          {
            receipt: promotion.receipt,
            option_id: option.option_id,
            option_name: option.name,
            quote_number: promotion.quote_number,
            quote_status: promotion.quote_status,
          },
        ];
      }),
    }));
    return { items, truncated: owned.length > listLimit };
  });
}
