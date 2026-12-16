import { isDeepStrictEqual } from "node:util";
import { nativeCutover } from "@/lib/native-cutover";
import { renewalLinePricing } from "@/lib/renewal-draft";
import type { calculateSalesOffer } from "@/lib/sales-scope";
import { queryOne, type Queryable } from "@/server/db/neon.server";
import { renewalFollowthroughEnabled } from "./guided-quote-subject.server";
import { pilotError } from "./sales-guard.server";

export const renewalPlannerEnabled = () =>
  nativeCutover() && process.env.CLIENTOPS_RENEWAL_PLANNER === "true";

export function renewalDraftEnabled() {
  return renewalPlannerEnabled() && process.env.CLIENTOPS_RENEWAL_DRAFTS === "true";
}

export function renewalExceptionsEnabled() {
  return (
    renewalDraftEnabled() &&
    renewalFollowthroughEnabled() &&
    process.env.CLIENTOPS_RENEWAL_EXCEPTIONS === "true"
  );
}

type Offer = ReturnType<typeof calculateSalesOffer>;

/** Apply renewal policy only to descendants of a confirmed renewal brief. */
export async function checkRenewalEdit(
  db: Queryable,
  briefId: string,
  owner: string,
  previousId: string,
  offer: Offer,
) {
  const renewal = await queryOne<{
    account_id: string;
    deal_id: string;
    owner_id: string;
    pricing: Offer["lines"];
    active: boolean;
  }>(
    `select d.account_id,d.deal_id,d.owner_id,r.pricing,
      (e.owner=d.owner_id and e.client_id=d.client_id and a.account_owner=d.owner_id
       and c.account_owner=d.owner_id and c.account_id=d.account_id and q.client_id=d.client_id
       and q.created_by=d.owner_id and (
         (q.account_id=d.account_id and q.deal_id=d.deal_id) or
         (q.account_id is null and q.deal_id is null and q.status in ('draft','revised','rejected')
           and exists(select 1 from quotes parent where parent.id=q.parent_quote_id
             and parent.sales_brief_id=d.brief_id and parent.created_by=d.owner_id and parent.client_id=d.client_id)
           and exists(select 1 from quotes root where root.id=d.quote_id and root.sales_brief_id=d.brief_id
             and root.account_id=d.account_id and root.deal_id=d.deal_id and root.created_by=d.owner_id)))
       and rd.renewal_engagement_id=d.engagement_id and rd.stage='proposal' and rd.status='open'
       and rd.owner=d.owner_id and rd.account_id=d.account_id) active
     from sales_renewal_drafts d join engagements e on e.id=d.engagement_id
     join accounts a on a.id=d.account_id join clients c on c.id=d.client_id
     join deals rd on rd.id=d.deal_id join quotes q on q.id=$2 and q.sales_brief_id=d.brief_id
     join sales_quote_reviews r on r.quote_id=q.id where d.brief_id=$1`,
    [briefId, previousId],
    db,
  );
  if (!renewal) return null;
  if (renewal.owner_id !== owner || !renewal.active)
    pilotError("The renewal owner or opportunity changed.");
  if (offer.total <= 0) pilotError("The renewal total must be positive.");
  const seen = new Set<string>();
  for (const line of offer.lines) {
    if (!line.rateId || line.standard == null || seen.has(line.rateId))
      pilotError("Select a distinct current catalogue rate for every renewal line.");
    seen.add(line.rateId);
    if (!line.exception) {
      line.reason = "";
      continue;
    }
    if (
      !renewalExceptionsEnabled() &&
      !renewal.pricing.some((saved) => isDeepStrictEqual(saved, line))
    )
      pilotError("Flexible renewal pricing is disabled. Use the saved terms or standard rates.");
    const pricing =
      line.discount > 0
        ? { mode: "discount", discount: line.discount, reason: line.reason }
        : { mode: "custom_unit_price", unit_price: line.gross, reason: line.reason };
    if (
      (line.discount > 0 && line.gross !== line.standard) ||
      !renewalLinePricing.safeParse(pricing).success
    )
      pilotError("Choose a fixed price or a discount and provide a reason of 3 to 500 characters.");
  }
  return renewal;
}
