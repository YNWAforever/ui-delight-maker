import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { AdminError } from "@/lib/admin/errors";
import { OperationError } from "@/lib/operations/errors";
import type { PricedProposalOption } from "@/lib/proposal-alternatives";
import type { Scope } from "@/lib/sales-scope";
import { query, queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { refFor, visible } from "@/server/native-ops/briefing-access.server";
import { clientSessionStepKey } from "@/server/native-ops/client-session-continuation.server";
import {
  checkCommercialReview,
  reviewStillLive,
  reviewPreparation,
  reviewStopped,
  supersedeCommercialReview,
} from "./review-guard.server";
import { openPreview, previewKey, sealPreview } from "./draft-preview.server";
import {
  canEdit,
  proposalAccess,
  requireProposalReviewScope,
  proposalAlternativesEnabled,
  proposalDraftEligibleSql,
  proposalOpportunity,
  proposalOptionSet,
  publicProposalSnapshot,
  rebuildProposalSnapshot,
  rebuildProposalSnapshots,
  readProposalSnapshotCandidates,
  type ProposalAccess,
  type ProposalOpportunity,
  type StoredProposalSnapshot,
} from "./proposal-alternatives.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { resolveSubject, saveBrief } from "./sales-brief.server";
import { quoteReviewerPilotEnabled } from "./sales-guard.server";
import { saveSalesQuote } from "./sales-quote.server";

const promotionInput = z.strictObject({
  option_set_id: z.uuid().toLowerCase(),
  option_id: z.uuid().toLowerCase(),
});
const promotionScope = "proposal.options.promote";
const deadline = "least(expires_at,created_at+interval '60 minutes')";
const stale = { status: "stale", saved: false } as const;
const blocked = {
  status: "blocked",
  saved: false,
  reason:
    "Review the opportunity and quotation. Use revision or change order for an existing document.",
} as const;

type Selection = z.infer<typeof promotionInput>;
type Draft = {
  quote_id: string;
  quote_number: string | null;
  status: "draft" | "revised";
  brief_id: string;
  version: number;
  digest: string;
};
export type ProposalDestination = { mode: "create" } | ({ mode: "update" } & Draft);
type Promotion = {
  snapshot: StoredProposalSnapshot;
  option: PricedProposalOption;
  destination: ProposalDestination;
};
type Review = Selection & {
  id: string;
  opportunity_id: string;
  target_draft_id: string | null;
  target_digest: string | null;
  sealed: string | null;
  state: "pending" | "saved";
  expires_at: Date | string;
};
type PromotionLinks = {
  receipt: string;
  quote_id: string;
  quote_number: string | null;
  brief_id: string;
};

function promotionKey(access: ProposalAccess, id: string, selection: Selection) {
  return previewKey(access.c.key, [
    promotionScope,
    access.c.owner,
    access.c.client,
    access.binding,
    id,
    selection.option_set_id,
    selection.option_id,
  ]);
}

function refused(error: unknown) {
  return (
    error instanceof AdminError ||
    error instanceof OperationError ||
    error instanceof z.ZodError ||
    (error instanceof Error && "code" in error && error.code === "55P03")
  );
}

// A baseline uses the latest saved title. Commands and pending reviews can
// explicitly select an older comparison, whose title must be checked instead.
type DestinationDeal = ProposalOpportunity & { comparisonTitle?: string };

async function creatableDeals(db: Queryable, owner: string, deals: DestinationDeal[]) {
  if (!deals.length) return [];
  return query<{ id: string }>(
    `with comparisons as (
       select d.id,d.lead_id,chosen.client_id,
         coalesce(chosen.title, (
           select s.snapshot->>'title' from proposal_option_sets s
           where s.owner_id=d.owner and s.opportunity_id=d.id
           order by s.created_at desc,s.id desc limit 1
         )) comparison_title
       from unnest($2::uuid[],$3::uuid[],$4::text[]) chosen(id,client_id,title)
       join deals d on d.id=chosen.id and d.owner=$1
     )
     select c.id from comparisons c where c.comparison_title is not null
       and not exists (
         select 1 from sales_briefs b join sales_brief_versions v
           on v.brief_id=b.id and v.version=b.version
         where (b.lead_id=c.lead_id or b.client_id=c.client_id)
           and lower(v.scope->>'title')=lower(c.comparison_title)
       )`,
    [
      owner,
      deals.map((d) => d.id),
      deals.map((d) => d.client_id),
      deals.map((d) => d.comparisonTitle ?? null),
    ],
    db,
  );
}

async function editableDrafts(
  db: Queryable,
  owner: string,
  targets: { deal: ProposalOpportunity; quoteId: string }[],
  lock: boolean,
) {
  if (!targets.length) return [];
  return query<Draft & { opportunity_id: string }>(
    `select d.id opportunity_id,q.id quote_id,q.number quote_number,q.status,b.id brief_id,b.version,r.digest
     from unnest($2::uuid[],$3::uuid[],$4::uuid[]) target(id,quote_id,client_id)
     join deals d on d.id=target.id and d.owner=$1
     join quotes q on q.id=target.quote_id
     join sales_briefs b on b.id=q.sales_brief_id
     join sales_quote_reviews r on r.quote_id=q.id and r.brief_id=b.id and r.brief_version=b.version
     join sales_brief_versions v on v.brief_id=b.id and v.version=b.version
     where q.created_by=d.owner and q.currency=d.currency
       and (q.deal_id is null or q.deal_id=d.id) and (q.account_id is null or q.account_id=d.account_id)
       and q.lead_id is not distinct from d.lead_id and q.client_id is not distinct from target.client_id
       and not exists(select 1 from deals other where other.quote_id=q.id and other.id<>d.id)
       and ${proposalDraftEligibleSql}
     ${lock ? "for update of b,r nowait" : ""}`,
    [
      owner,
      targets.map(({ deal }) => deal.id),
      targets.map(({ quoteId }) => quoteId),
      targets.map(({ deal }) => deal.client_id),
    ],
    db,
  );
}

export async function resolveProposalDestinations(
  db: Queryable,
  access: Pick<ProposalAccess, "auth">,
  deals: readonly DestinationDeal[],
  lock = true,
): Promise<Map<string, ProposalDestination | null>> {
  const destinations = new Map<string, ProposalDestination | null>(
    deals.map(({ id }) => [id, null]),
  );
  const owner = access.auth.actor.profileId;
  const owned = new Map(
    deals.filter((deal) => deal.owner === owner).map((deal) => [deal.id, deal]),
  );
  if (!owned.size) return destinations;
  const candidates = await query<{ id: string; quote_ids: string[] }>(
    `select d.id,array(
       select q.id from quotes q where q.deal_id=d.id or q.id=d.quote_id
       order by q.id limit 2 ${lock ? "for update nowait" : ""}
     ) quote_ids from deals d where d.owner=$1 and d.id=any($2::uuid[])`,
    [owner, [...owned.keys()]],
    db,
  );
  const creates: DestinationDeal[] = [];
  const updates: { deal: ProposalOpportunity; quoteId: string }[] = [];
  for (const { id, quote_ids } of candidates) {
    const deal = owned.get(id)!;
    if (!quote_ids.length && !deal.quote_id) creates.push(deal);
    if (quote_ids.length !== 1) continue;
    const [quoteId] = quote_ids;
    if (deal.quote_id && deal.quote_id !== quoteId) continue;
    if (canEdit(access, "quote", quoteId)) updates.push({ deal, quoteId });
  }
  for (const { id } of await creatableDeals(db, owner, creates))
    destinations.set(id, { mode: "create" });
  for (const { opportunity_id, ...draft } of await editableDrafts(db, owner, updates, lock))
    destinations.set(opportunity_id, { mode: "update", ...draft });
  return destinations;
}

async function destinationFor(
  db: Queryable,
  access: ProposalAccess,
  deal: ProposalOpportunity,
  title: string,
) {
  const destinations = await resolveProposalDestinations(db, access, [
    { ...deal, comparisonTitle: title },
  ]);
  return destinations.get(deal.id) ?? null;
}

async function currentPromotion(
  db: Queryable,
  access: ProposalAccess,
  selection: Selection,
): Promise<Promotion | null> {
  const set = await proposalOptionSet(db, access, selection.option_set_id);
  if (!set) return null;
  const deal = await proposalOpportunity(db, access, set.opportunity_id);
  if (!deal) return null;
  const snapshot = await rebuildProposalSnapshot(db, access, deal, set.snapshot);
  const option = snapshot?.options.find((entry) => entry.option_id === selection.option_id);
  if (!snapshot || !option) return null;
  const destination = await destinationFor(db, access, deal, snapshot.title);
  return destination ? { snapshot, option, destination } : null;
}

function openPromotion(access: ProposalAccess, review: Review): unknown {
  if (!review.sealed) return null;
  try {
    return openPreview(promotionKey(access, review.id, review), review.sealed);
  } catch {
    return null;
  }
}

function matchesPromotion(
  review: Review,
  original: unknown,
  snapshot: StoredProposalSnapshot,
  destination: ProposalDestination,
) {
  return (
    review.opportunity_id === snapshot.opportunity.id &&
    review.target_draft_id === (destination.mode === "update" ? destination.quote_id : null) &&
    review.target_digest === (destination.mode === "update" ? destination.digest : null) &&
    isDeepStrictEqual(original, { snapshot, destination })
  );
}

export type ConfirmableProposalPromotion = Selection & {
  review_id: string;
  opportunity_id: string;
  title: string;
  option_name: string;
  prepared_at: string;
  expires_at: string;
};

export async function readConfirmableProposalPromotions(
  db: Queryable,
  access: ProposalAccess,
  reviewIds: readonly string[],
): Promise<Map<string, ConfirmableProposalPromotion>> {
  const result = new Map<string, ConfirmableProposalPromotion>();
  const ids = reviewIds.filter((id) => z.uuid().safeParse(id).success);
  if (!ids.length || !proposalAlternativesEnabled()) return result;
  const reviews = await query<Review & { created_at: Date | string }>(
    `select id,option_set_id,option_id,opportunity_id,target_draft_id,target_digest,
            state,sealed,created_at,${deadline} expires_at
     from proposal_option_promotion_reviews
     where id=any($1::uuid[]) and owner_id=$2 and client_digest=$3 and consent_digest=$4
       and state='pending' and ${deadline}>clock_timestamp()`,
    [ids, access.c.owner, access.c.client, access.binding],
    db,
  );
  const candidates = await readProposalSnapshotCandidates(
    db,
    access,
    reviews.map((r) => r.option_set_id),
  );
  const snapshots = await rebuildProposalSnapshots(db, access.auth, candidates, false);
  const destinations = await resolveProposalDestinations(
    db,
    access,
    [...snapshots.values()].map(({ opportunity, title }) => ({
      ...opportunity,
      comparisonTitle: title,
    })),
    false,
  );
  for (const review of reviews) {
    const { option_set_id, option_id } = review;
    const selection = promotionInput.safeParse({ option_set_id, option_id });
    if (!selection.success) continue;
    const snapshot = snapshots.get(option_set_id);
    const option = snapshot?.options.find((entry) => entry.option_id === option_id);
    const destination = destinations.get(review.opportunity_id);
    if (!snapshot || !option || !destination) continue;
    if (!matchesPromotion(review, openPromotion(access, review), snapshot, destination)) continue;
    const prepared = new Date(review.created_at);
    const expires = new Date(review.expires_at);
    if (!Number.isFinite(prepared.getTime()) || !Number.isFinite(expires.getTime())) continue;
    result.set(review.id, {
      review_id: review.id,
      opportunity_id: review.opportunity_id,
      ...selection.data,
      title: snapshot.title,
      option_name: option.name,
      prepared_at: prepared.toISOString(),
      expires_at: expires.toISOString(),
    });
  }
  return result;
}

function summaryFor({ snapshot, option: selected, destination }: Promotion) {
  const { options, suggestion, ...shared } = publicProposalSnapshot(snapshot);
  const option = options.find((entry) => entry.option_id === selected.option_id);
  if (!option) throw new OperationError("CONFLICT", "The selected option changed.");
  return {
    ...shared,
    option,
    destination: {
      mode: destination.mode,
      quote_number: destination.mode === "update" ? destination.quote_number : null,
    },
  };
}

// The option is a later Sales decision, but the saved comparison is part
// of the selected work. The reader and locked command must pin the same set.
export function promotionPreparationStep(owner: string, opportunity: string, set: string) {
  return clientSessionStepKey(owner, refFor(owner, "client-session:opportunity:" + opportunity), {
    action: "proposal_comparison",
    owner: "You",
    due: null,
    label: "Review the saved comparison and choose an option.",
    reason: "Saved comparison awaiting your choice",
    call: { name: "prepare_proposal_option_promotion", arguments: { option_set_id: set } },
  });
}

function promotionStep(
  owner: string,
  opportunity: string,
  pending: { id: string; expires_at: Date; origin: string },
) {
  return clientSessionStepKey(owner, refFor(owner, "client-session:opportunity:" + opportunity), {
    action: "proposal_promotion",
    owner: "You",
    due: null,
    label: "Confirm the chosen option in your browser.",
    reason: "Option confirmation awaiting your browser review",
    expectation: { review_id: pending.id },
    link: {
      label: "Continue option confirmation",
      audience: "you",
      url: pending.origin + "/api/proposal-option-promotion?id=" + pending.id,
      expires_at: new Date(pending.expires_at).toISOString(),
    },
  });
}

export const prepareProposalOptionPromotion = reviewPreparation(
  async (owner: string, raw: Record<string, unknown>, request) => {
    const parsed = promotionInput.safeParse(raw);
    if (!parsed.success || !proposalAlternativesEnabled()) return blocked;
    const selection = parsed.data;
    try {
      return await transaction(async (db) => {
        if (request) await db.query("set transaction isolation level read committed");
        const access = await proposalAccess(owner, db);
        const current = await currentPromotion(db, access, selection);
        if (!current || !proposalAlternativesEnabled()) return blocked;
        const { snapshot, destination } = current;
        const deal = snapshot.opportunity.id;
        if (request) {
          // The owner and opportunity are locked. Compare before any review
          // reuse, replacement or insertion, including a replay of an old guard.
          const latest = await queryOne<{ id: string }>(
            "select id from proposal_option_sets where owner_id=$1 and opportunity_id=$2 order by created_at desc,id desc limit 1",
            [owner, deal],
            db,
          );
          if (latest?.id !== selection.option_set_id) return reviewStopped();
        }
        const response = (id: string, expires: Date | string) => ({
          status: "preview" as const,
          saved: false as const,
          review_id: id,
          review_url: access.c.origin + "/api/proposal-option-promotion?id=" + id,
          expires: new Date(expires).toISOString(),
          summary: summaryFor(current),
        });
        const choice =
          request &&
          (await checkCommercialReview(
            db,
            access,
            request,
            "promotion",
            deal,
            promotionPreparationStep(owner, deal, selection.option_set_id),
            (row) => {
              if (row.option_set_id !== selection.option_set_id) return "stale";
              const prior = promotionInput.parse({
                option_set_id: row.option_set_id,
                option_id: row.option_id,
              });
              const original = openPreview(promotionKey(access, row.id, prior), row.sealed);
              // Explicit consent to change the chosen option cannot authorize
              // overwriting an independently edited or redirected draft.
              if (
                row.target_draft_id !==
                  (destination.mode === "update" ? destination.quote_id : null) ||
                row.target_digest !== (destination.mode === "update" ? destination.digest : null) ||
                !original ||
                typeof original !== "object" ||
                !("destination" in original) ||
                !isDeepStrictEqual(original.destination, destination)
              )
                return "stale";
              return (
                isDeepStrictEqual(prior, selection) &&
                isDeepStrictEqual(original, { snapshot, destination })
              );
            },
            (row) => promotionStep(owner, deal, { ...row, origin: access.c.origin }),
          ));
        if (choice && !("id" in choice)) return choice;
        if (request)
          await requireProposalReviewScope(
            db,
            access,
            snapshot.opportunity,
            destination.mode === "update" ? destination : undefined,
          );
        if (choice?.status === "reuse") {
          if (!(await reviewStillLive(db, owner, "promotion", deal, choice.id)))
            return reviewStopped("gone");
          return response(choice.id, choice.expires_at);
        }
        const id = choice?.id ?? randomUUID();
        const sealed = sealPreview(promotionKey(access, id, selection), { snapshot, destination });
        if (!(await supersedeCommercialReview(db, owner, "promotion", deal, choice)))
          return reviewStopped("gone");
        const { rows } = await db.query<{ expires_at: Date | string }>(
          `with prepared as (select clock_timestamp() as created)
         insert into proposal_option_promotion_reviews
           (id,owner_id,option_set_id,option_id,opportunity_id,target_draft_id,target_digest,
            client_digest,consent_digest,sealed,created_at,expires_at)
         select $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,created,created+interval '60 minutes' from prepared
         returning expires_at`,
          [
            id,
            owner,
            selection.option_set_id,
            selection.option_id,
            snapshot.opportunity.id,
            destination.mode === "update" ? destination.quote_id : null,
            destination.mode === "update" ? destination.digest : null,
            access.c.client,
            access.binding,
            sealed,
          ],
        );
        return response(id, rows[0].expires_at);
      });
    } catch (error) {
      if (refused(error)) return blocked;
      throw error;
    }
  },
);

function promotionResult(
  snapshot: StoredProposalSnapshot,
  option: PricedProposalOption,
  links: PromotionLinks,
) {
  return {
    status: "saved" as const,
    saved: true as const,
    ...links,
    opportunity_reference: snapshot.opportunity_reference,
    option_id: option.option_id,
    option_name: option.name,
    total: option.total,
    currency: snapshot.currency,
  };
}

export async function readSavedPromotion(db: Queryable, access: ProposalAccess, id: string) {
  const review = await queryOne<Review>(
    `select * from proposal_option_promotion_reviews where id=$1 and owner_id=$2 and client_digest=$3 and consent_digest=$4 and state='saved'`,
    [id, access.c.owner, access.c.client, access.binding],
    db,
  );
  return review ? savedPromotion(db, access, review, false) : stale;
}

async function savedPromotion(db: Queryable, access: ProposalAccess, review: Review, lock = true) {
  const set = await proposalOptionSet(db, access, review.option_set_id, "set", lock);
  const option = set?.snapshot.options.find((entry) => entry.option_id === review.option_id);
  if (!set || !option || set.opportunity_id !== review.opportunity_id) return stale;
  const deal = set.snapshot.opportunity;
  const row = await queryOne<PromotionLinks & { result: unknown }>(
    `select p.receipt_id receipt,p.quote_id,p.brief_id,q.number quote_number,c.result
     from proposal_option_promotions p
     join proposal_option_promotion_reviews r on r.id=p.review_id and r.owner_id=p.owner_id
       and r.receipt_id=p.receipt_id and r.result_quote_id=p.quote_id and r.state='saved'
       and r.option_set_id=p.option_set_id and r.option_id=p.option_id and r.opportunity_id=p.opportunity_id
     join command_receipts c on c.id=p.receipt_id and c.actor_id=p.owner_id
       and c.scope=$3 and c.idempotency_key=p.review_id::text
     join deals d on d.id=p.opportunity_id and d.owner=p.owner_id
     join quotes q on q.id=p.quote_id and q.created_by=p.owner_id and q.sales_brief_id=p.brief_id
       and (q.deal_id is null or q.deal_id=p.opportunity_id)
     join sales_briefs b on b.id=p.brief_id and b.created_by=p.owner_id
     where p.review_id=$1 and p.owner_id=$2
       and d.lead_id is not distinct from $4 and d.account_id is not distinct from $5
       and b.lead_id is not distinct from $4 and b.client_id is not distinct from $6`,
    [review.id, access.c.owner, promotionScope, deal.lead_id, deal.account_id, deal.client_id],
    db,
  );
  if (
    !row ||
    !visible(access.auth, "quote", row.quote_id) ||
    !visible(access.auth, "deal", deal.id)
  )
    return stale;
  const { result, ...links } = row;
  const expected = promotionResult(set.snapshot, option, links);
  if (!isDeepStrictEqual(result, expected)) return stale;
  await resolveSubject(access.auth, { briefId: row.brief_id }, db);
  return expected;
}

async function savePromotion(
  db: Queryable,
  access: ProposalAccess,
  review: Review,
  { snapshot, option, destination }: Promotion,
) {
  const owner = access.c.owner;
  const deal = snapshot.opportunity;
  const ticket = await claimCommandReceipt(db, {
    actorId: owner,
    scope: promotionScope,
    idempotencyKey: review.id,
    payload: {
      option_set_id: review.option_set_id,
      option_id: option.option_id,
      snapshot,
      destination,
    },
  });
  if (ticket.kind !== "new") return stale;
  const scope: Scope = {
    title: snapshot.title,
    objective: snapshot.objective,
    audience: snapshot.audience,
    kpi: snapshot.kpi,
    currency: snapshot.currency,
    budget: snapshot.planned_budget,
    timeline: option.timeline,
    dependencies: option.dependencies,
    exclusions: option.exclusions,
    deliverables: option.lines.map(({ service, description, quantity, rights }) => ({
      kind: "priced",
      service,
      description,
      quantity,
      rights,
    })),
  };
  const offer = {
    lines: option.lines.map(({ rate_id, ...line }) => ({ ...line, rateId: rate_id })),
    total: option.total,
    aboveBudget: option.over_budget,
  };
  const draft = destination.mode === "update" ? destination : null;
  const brief = await saveBrief(
    access.auth,
    {
      leadId: deal.lead_id ?? undefined,
      clientId: deal.client_id ?? undefined,
      briefId: draft?.brief_id,
      version: draft?.version ?? 0,
      scope,
      receiptId: randomUUID(),
    },
    db,
  );
  const quote = await saveSalesQuote(
    access.auth,
    {
      briefId: brief.id,
      version: brief.version,
      previousId: draft?.quote_id,
      previousDigest: draft?.digest,
      templateId: snapshot.template_id,
      prices: offer.lines.map(({ rateId, standard, gross, discount, reason }) => ({
        rateId,
        expectedRate: standard,
        unitPrice: gross,
        discount,
        reason,
      })),
      paymentTerms: snapshot.payment_terms,
      validUntil: snapshot.valid_until,
      overBudget: option.over_budget,
      receiptId: randomUUID(),
    },
    db,
    { scope, offer, proposal: { dealId: deal.id, accountId: deal.account_id } },
  );
  if ((draft && draft.quote_id !== quote.id) || quote.total !== option.total)
    throw new OperationError("CONFLICT", "The destination quotation changed.");
  if (draft) {
    await db.query(
      `update guided_quote_approval_reviews set state='superseded'
       where owner_id=$1 and quote_id=$2 and state='pending'`,
      [owner, quote.id],
    );
  }
  const linked = await queryOne(
    `update deals set quote_id=$1,value=$2,updated_at=clock_timestamp()
     where id=$3 and owner=$4 and status='open' and currency=$5
       and quote_id is not distinct from $6
       and not exists(select 1 from quotes where deal_id=$3 and id<>$1)
     returning id`,
    [quote.id, quote.total, deal.id, owner, snapshot.currency, deal.quote_id],
    db,
  );
  if (!linked) throw new OperationError("CONFLICT", "The opportunity changed.");
  const reviewer = process.env.CLIENTOPS_GUIDED_QUOTE_REVIEWER;
  if (quoteReviewerPilotEnabled() && reviewer && reviewer !== owner) {
    await db.query(
      `insert into sales_quote_reviewer_assignments(quote_id,owner_id,reviewer_id,reason)
       select $1,s.id,m.id,'Proposal option promotion UAT pilot'
       from profiles s join profiles m on m.id=$3 and m.role='manager' and m.status='active'
       where s.id=$2 and s.role='sales' and s.status='active' and s.manager_profile_id is null
         and current_database()='clientops_uat'
       on conflict (quote_id) where revoked_at is null do nothing`,
      [quote.id, owner, reviewer],
    );
  }
  const result = promotionResult(snapshot, option, {
    receipt: ticket.id,
    quote_id: quote.id,
    quote_number: quote.number,
    brief_id: brief.id,
  });
  await db.query(
    `insert into proposal_option_promotions
       (owner_id,option_set_id,option_id,review_id,receipt_id,opportunity_id,quote_id,brief_id)
     values($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      owner,
      review.option_set_id,
      option.option_id,
      review.id,
      ticket.id,
      deal.id,
      quote.id,
      brief.id,
    ],
  );
  const saved = await queryOne(
    `update proposal_option_promotion_reviews
     set state='saved',sealed=null,result_quote_id=$2,receipt_id=$3
     where id=$1 and owner_id=$4 and state='pending' and ${deadline}>clock_timestamp()
     returning id`,
    [review.id, quote.id, ticket.id, owner],
    db,
  );
  if (!saved) throw new OperationError("CONFLICT", "The promotion review expired.");
  await completeCommandReceipt(db, ticket.id, result);
  return result;
}

export async function reviewProposalOptionPromotion(
  owner: string,
  id: string,
  action?: "save" | "cancel",
) {
  if (!z.uuid().safeParse(id).success) return stale;
  try {
    return await transaction(async (db) => {
      const access = await proposalAccess(owner, db);
      const review = await queryOne<Review>(
        `select id,option_set_id,option_id,opportunity_id,target_draft_id,target_digest,
                state,sealed,${deadline} expires_at
         from proposal_option_promotion_reviews
         where id=$1 and owner_id=$2 and client_digest=$3 and consent_digest=$4
           and (state='saved' or (state='pending' and ${deadline}>clock_timestamp()))
         for update`,
        [id, owner, access.c.client, access.binding],
        db,
      );
      if (!review) return stale;
      if (review.state === "saved") return savedPromotion(db, access, review);
      if (!proposalAlternativesEnabled() || !review.sealed) return stale;
      if (action === "cancel") {
        const cancelled = await queryOne(
          `update proposal_option_promotion_reviews set state='cancelled',sealed=null
           where id=$1 and state='pending' and ${deadline}>clock_timestamp() returning id`,
          [review.id],
          db,
        );
        return cancelled ? ({ status: "cancelled", saved: false } as const) : stale;
      }
      const original = openPromotion(access, review);
      if (!original) return stale;
      const current = await currentPromotion(db, access, review);
      if (!current || !matchesPromotion(review, original, current.snapshot, current.destination))
        return stale;
      if (action === undefined)
        return {
          status: "pending" as const,
          expires: new Date(review.expires_at).toISOString(),
          summary: summaryFor(current),
        };
      if (action !== "save" || !proposalAlternativesEnabled()) return stale;
      return savePromotion(db, access, review, current);
    });
  } catch (error) {
    if (refused(error)) return stale;
    throw error;
  }
}
