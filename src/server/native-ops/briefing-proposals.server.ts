import { AdminError } from "@/lib/admin/errors";
import { evaluateAuthorization } from "@/lib/admin/policy";
import type { Signal } from "@/lib/sales-briefing";
import { query, type Queryable } from "@/server/db/neon.server";
// Initialize the access module before the command modules. Importing lead-draft
// first otherwise reaches campaign-brief before reviewText is initialized.
import { leadConfig } from "@/server/mcp/lead-draft-access.server";
import {
  proposalAccess,
  proposalAlternativesEnabled,
  readProposalOpportunities,
  rebuildProposalSnapshots,
  type StoredProposalSnapshot,
} from "@/server/commands/proposal-alternatives.server";
import {
  readConfirmableProposalPromotions,
  resolveProposalDestinations,
  type ConfirmableProposalPromotion,
} from "@/server/commands/proposal-option-promotion.server";
import { stamp, type Reader } from "./briefing-access.server";

type LatestChoice = {
  id: string;
  opportunity_id: string;
  created_at: string | Date;
  snapshot: StoredProposalSnapshot | null;
  pending_id: string | null;
  promoted: boolean;
};

function latestChoices(db: Queryable, owner: string) {
  // Rank before validating a receipt. A damaged latest set cannot revive an
  // older baseline or hide a separately prepared choice of an older set.
  // Keep both event comparisons in PostgreSQL to retain microsecond precision.
  return query<LatestChoice>(
    `with latest as (
       select distinct on (opportunity_id) id
       from proposal_option_sets where owner_id=$1
       order by opportunity_id,created_at desc,id desc
     )
     select s.id,s.opportunity_id,s.created_at,
       case when receipt.result->>'digest'=encode(sha256(convert_to(s.snapshot::text,'UTF8')),'hex')
         then s.snapshot end snapshot,
       pending.id pending_id,
       coalesce(promotions.last_at>=s.created_at,false) promoted
     from latest join proposal_option_sets s on s.id=latest.id
     join profiles owner on owner.id=s.owner_id and owner.status='active' and owner.role='sales'
     left join proposal_option_reviews r on r.id=s.review_id and r.owner_id=s.owner_id
       and r.opportunity_id=s.opportunity_id and r.state='saved'
     left join command_receipts receipt on receipt.id=s.receipt_id and receipt.actor_id=s.owner_id
       and receipt.scope='proposal.options.save' and receipt.idempotency_key=r.id::text
       and receipt.result->>'receipt'=s.receipt_id::text and receipt.result->>'option_set_id'=s.id::text
     left join (
       select opportunity_id,max(created_at) last_at
       from proposal_option_promotions where owner_id=$1 group by opportunity_id
     ) promotions on promotions.opportunity_id=s.opportunity_id
     left join proposal_option_promotion_reviews pending on pending.owner_id=s.owner_id
       and pending.opportunity_id=s.opportunity_id and pending.state='pending'
       and pending.created_at>s.created_at and pending.expires_at>clock_timestamp()`,
    [owner],
    db,
  );
}

async function pendingChoices(db: Queryable, owner: string, ids: string[]) {
  const result = new Map<string, ConfirmableProposalPromotion & { url: string }>();
  if (!ids.length) return result;
  const config = leadConfig();
  if (!config || config.owner !== owner) return result;
  // Only an explicit access denial can degrade to a native baseline. Query
  // failures must reach the action centre's source savepoint.
  const access = await proposalAccess(owner, db, false).catch((error: unknown) => {
    if (
      error instanceof AdminError &&
      (error.code === "FORBIDDEN" || error.code === "OUTSIDE_SCOPE")
    )
      return null;
    throw error;
  });
  if (!access) return result;
  const reviews = await readConfirmableProposalPromotions(db, access, ids);
  for (const review of reviews.values()) {
    result.set(review.opportunity_id, {
      ...review,
      url: `${config.origin}/api/proposal-option-promotion?id=${review.review_id}`,
    });
  }
  return result;
}

function redactDisplayUuids(text: string): string {
  return text.replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi, "[identifier hidden]");
}

export const proposalChoices: Reader = async (ctx, _day, db) => {
  if (!proposalAlternativesEnabled()) return [];
  const { actor, overrides, now } = ctx;
  const owner = actor.profileId;
  if (actor.role !== "sales" || actor.status !== "active" || ctx.session.profile.id !== owner)
    return [];
  const target = { ownerProfileId: owner };
  if (
    !(["accounts.view", "quotes.view", "quotes.create"] as const).every(
      (capability) => evaluateAuthorization({ actor, overrides, now, target, capability }).allowed,
    )
  )
    return [];

  const latest = await latestChoices(db, owner);
  if (!latest.length) return [];
  const byDeal = new Map(latest.map((row) => [row.opportunity_id, row]));
  const deals = await readProposalOpportunities(db, ctx, [...byDeal.keys()]);
  const pending = await pendingChoices(
    db,
    owner,
    deals.flatMap(({ id }) => {
      const review = byDeal.get(id)!.pending_id;
      return review ? [review] : [];
    }),
  );
  const candidates = deals.flatMap((opportunity) => {
    const row = byDeal.get(opportunity.id)!;
    if (pending.has(opportunity.id) || row.promoted || !row.snapshot) return [];
    return [{ key: row.id, opportunity, stored: row.snapshot }];
  });
  const current = await rebuildProposalSnapshots(db, ctx, candidates, false);

  // A chosen older comparison can be creatable even if the latest title
  // duplicates a brief. Resolve the family using only the selected title.
  const selected = deals.flatMap((deal) => {
    const row = byDeal.get(deal.id)!;
    const review = pending.get(deal.id);
    const title = review?.title ?? current.get(row.id)?.title;
    return title ? [{ deal, row, review, title }] : [];
  });
  const destinations = await resolveProposalDestinations(
    db,
    { auth: ctx },
    selected.map(({ deal, title }) => ({ ...deal, comparisonTitle: title })),
    false,
  );
  const signals: Signal[] = [];
  for (const { deal, row, review, title } of selected) {
    const destination = destinations.get(deal.id);
    if (!destination) continue;
    const key = "proposal-opportunity:" + deal.id;
    const at = review?.prepared_at ?? stamp(row.created_at);
    signals.push({
      key,
      kind: "proposal",
      label: "Proposal options · " + redactDisplayUuids(title),
      priority: 3,
      owner: "You",
      group: "my_actions",
      due: null,
      created: at,
      action_evidence_at: at,
      sales_action: {
        stage: "proposal_choice_review",
        family: destination.mode === "update" ? destination.brief_id : key,
      },
      ...(review
        ? {
            reason: "Option confirmation awaiting your browser review",
            next: `Finish the browser review Sasha prepared for "${redactDisplayUuids(review.option_name)}" to save this option as a quotation draft.`,
            proposal_promotion_url: review.url,
            proposal_promotion_expires_at: review.expires_at,
          }
        : {
            reason: "Saved comparison awaiting your choice",
            next:
              destination.mode === "update"
                ? "Ask Sasha to prepare the option you want to update the current draft quotation."
                : "Ask Sasha to prepare the option you want as a new draft quotation.",
          }),
    });
  }
  return signals;
};
