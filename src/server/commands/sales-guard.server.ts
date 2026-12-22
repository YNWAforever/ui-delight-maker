import { queryOne } from "@/server/db/neon.server";
import { requireResolvedCapability } from "@/server/auth/authorization.server";
import type { Quote, HumanApproval } from "@/lib/types";
import { OperationError } from "@/lib/operations/errors";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import type { Queryable } from "@/server/db/neon.server";
import { nativeCutover } from "@/lib/native-cutover";
export type GuidedQuote = Quote & { sales_brief_id?: string | null };
export function pilotError(message: string): never {
  throw new OperationError("INVALID_STATE", message);
}
// UAT exact-quote reviewer exception. Never changes the salesperson's reporting line
// or grants the reviewer access to other CRM records.
export function quoteReviewerPilotEnabled() {
  return nativeCutover() && process.env.CLIENTOPS_QUOTATION_QUOTE_PILOT === "true";
}
export type PilotReviewerAssignment = {
  id: string;
  quote_id: string;
  owner_id: string;
  reviewer_id: string;
  reason: string;
  assigned_at: string;
  revoked_at: string | null;
};
export async function pilotAssignments(db: Queryable, owner: string, quoteIds: readonly string[]) {
  const { rows } = await db.query<PilotReviewerAssignment>(
    `select distinct on (quote_id) id,quote_id,owner_id,reviewer_id,reason,assigned_at,revoked_at
 from sales_quote_reviewer_assignments where owner_id=$1 and quote_id=any($2::uuid[])
 order by quote_id,(revoked_at is null) desc,assigned_at desc,id desc`,
    [owner, quoteIds],
  );
  return new Map(rows.map((row) => [row.quote_id, row]));
}
export async function pilotAssignment(db: Queryable, owner: string, quoteId: string) {
  return (await pilotAssignments(db, owner, [quoteId])).get(quoteId) ?? null;
}
type Reviewer = { id: string; name: string };

const pilotSql = `select a.quote_id,m.id,m.name from sales_quote_reviewer_assignments a
 join profiles m on m.id=a.reviewer_id and m.status='active' and m.role='manager'
 join profiles p on p.id=a.owner_id and p.status='active' and p.role='sales'
 where a.quote_id=any($2::uuid[]) and a.owner_id=$1 and a.revoked_at is null and m.id<>p.id
 and current_database()='clientops_uat'
 and not exists(select 1 from permission_overrides o where o.profile_id=m.id and o.effect='deny' and o.capability in ('quotes.view','approvals.view','quotes.approve','approvals.decide') and o.revoked_at is null and (o.expires_at is null or o.expires_at>now()) and (o.resource_id is null or o.resource_id::text=a.quote_id::text))`;
const managerSql = `select candidate.quote_id,m.id,m.name from profiles p join profiles m on m.id=p.manager_profile_id
 cross join unnest($2::uuid[]) candidate(quote_id)
 where p.id=$1 and m.id<>p.id and p.status='active' and m.status='active' and m.role='manager'
 and not exists(select 1 from permission_overrides o where o.profile_id=m.id and o.effect='deny' and o.capability in ('quotes.view','approvals.view','quotes.approve','approvals.decide') and o.revoked_at is null and (o.expires_at is null or o.expires_at>now()) and (o.resource_id is null or o.resource_id::text=candidate.quote_id::text))`;

export async function reviewerCandidates(db: Queryable, owner: string, ids: readonly string[]) {
  const managers = new Map<string, Reviewer>();
  const pilots = new Map<string, Reviewer>();
  if (ids.length) {
    const { rows } = await db.query<Reviewer & { quote_id: string; pilot: boolean }>(
      `select true pilot, a.* from (${pilotSql}) a where $3
       union all select false pilot, m.* from (${managerSql}) m`,
      [owner, ids, quoteReviewerPilotEnabled()],
    );
    for (const { quote_id, id, name, pilot } of rows)
      (pilot ? pilots : managers).set(quote_id, { id, name });
  }
  return { managers, pilots };
}

export async function activePilotReviewers(
  db: Queryable,
  owner: string,
  quoteIds: readonly string[],
) {
  if (!quoteReviewerPilotEnabled()) return new Map<string, Reviewer>();
  const { rows } = await db.query<Reviewer & { quote_id: string }>(pilotSql, [owner, quoteIds]);
  return new Map(rows.map(({ quote_id, id, name }) => [quote_id, { id, name }]));
}

export async function reportingManagers(db: Queryable, owner: string, quoteIds: readonly string[]) {
  const { rows } = await db.query<Reviewer & { quote_id: string }>(managerSql, [owner, quoteIds]);
  return new Map(rows.map(({ quote_id, id, name }) => [quote_id, { id, name }]));
}

export async function activePilotReviewer(db: Queryable, owner: string, quoteId: string) {
  return (await activePilotReviewers(db, owner, [quoteId])).get(quoteId) ?? null;
}
export async function eligibleReviewer(db: Queryable, owner: string, quoteId: string) {
  const manager = (await reportingManagers(db, owner, [quoteId])).get(quoteId);
  return manager ?? activePilotReviewer(db, owner, quoteId);
}
// Every receipt for this exact quote must still identify the same live opportunity.
// The inner positive match makes missing rows and NULL comparisons fail closed.
// Writers hold the matching deal and owner through commit, including after a concurrent edit.
export function promotionOpportunityChangedSql(lock = false) {
  return `exists (
    select 1 from proposal_option_promotions promotion
    where promotion.quote_id=q.id and not exists (
      select 1 from deals deal
      join profiles seller on seller.id=deal.owner and seller.status='active' and seller.role='sales'
      where deal.id=promotion.opportunity_id and deal.id=q.deal_id
        and deal.owner=promotion.owner_id and deal.owner=q.created_by
        and deal.status='open' and deal.stage not in ('won','lost')
        and deal.renewal_engagement_id is null
        and deal.quote_id=q.id and deal.currency=q.currency and deal.value=q.total_value
        and deal.lead_id is not distinct from q.lead_id
        and deal.account_id is not distinct from q.account_id
      ${lock ? "for share of deal,seller" : ""}
    )
  )`;
}

export async function promotionOpportunityCurrent(db: Queryable, quoteId: string, lock = false) {
  const row = await queryOne<{ changed: boolean }>(
    `select ${promotionOpportunityChangedSql(lock)} changed from quotes q where q.id=$1`,
    [quoteId],
    db,
  );
  return row?.changed === false;
}

// Automatic vacuum or another save can hold one of these tables for a moment.
// Retry for three seconds without queueing, which could deadlock or stall other writers.
export const lockTablesSql = (tables: string) => `do $$ begin
  for attempt in 1..30 loop
    begin
      lock table ${tables} in share row exclusive mode nowait;
      return;
    exception when lock_not_available then
      if attempt = 30 then raise; end if;
      perform pg_sleep(0.1);
    end;
  end loop;
end $$`;

// Conversion receipts and issued PDFs store this digest. The writer, the PDF check and
// the session directory must hash the same columns in the same order.
export const commercialDigestSql = `encode(sha256(convert_to(jsonb_build_array(q.id,q.number,q.created_by,q.approved_by,q.lead_id,q.client_id,q.account_id,q.deal_id,q.contact_id,q.currency,q.total_value,q.line_items,q.valid_until,q.quote_template_id,q.business_unit,q.cover_text,q.assumptions,q.payment_terms,q.terms_and_conditions,q.document_sections,q.parent_quote_id)::text,'UTF8')),'hex')`;

export const salesDigestSql = `encode(sha256(convert_to(jsonb_build_array(q.id,q.number,q.created_by,q.lead_id,q.client_id,q.contact_id,q.account_id,q.deal_id,q.parent_quote_id,q.business_unit,q.quote_template_id,q.valid_until,q.currency,q.line_items,q.total_value,q.payment_terms,q.document_sections,q.assumptions,q.cover_text,q.terms_and_conditions,r.pricing,r.brief_version,r.replaces_id,r.over_budget,v.scope)::text,'UTF8')),'hex')`;
// Only the commercial projection enters the digest. Mutable status fields must not invalidate a decision.
export async function salesDigest(db: Queryable, id: string) {
  const record = (
    await db.query<{ digest: string }>(
      `select ${salesDigestSql} digest
 from quotes q join sales_quote_reviews r on r.quote_id=q.id and r.brief_id=q.sales_brief_id
 join sales_brief_versions v on v.brief_id=r.brief_id and v.version=r.brief_version where q.id=$1`,
      [id],
    )
  ).rows[0];
  if (!record) pilotError("Missing quote review snapshot");
  return record.digest;
}
type Family = {
  customer_name: string;
  name_ok: boolean;
  currency_ok: boolean;
  version: number;
  brief_version: number;
  issued_quote_id: string | null;
  accepted_quote_id: string | null;
  digest: string;
  replaces_id: string | null;
  owned: boolean;
  current_date_valid: boolean;
};
async function lockFamily(db: Queryable, q: GuidedQuote) {
  const b = (
    await db.query<Family>(
      `select b.version,r.brief_version,b.issued_quote_id,b.accepted_quote_id,r.digest,r.replaces_id,
 v.scope->>'customer_name' as customer_name,coalesce(l.company_name,c.company_name)=v.scope->>'customer_name' as name_ok,q.currency=v.scope->>'currency' as currency_ok,
 (q.valid_until>=current_date) current_date_valid,
 (case when b.lead_id is not null then b.lead_id=q.lead_id and l.assigned_to=q.created_by else b.client_id=q.client_id and c.account_owner=q.created_by end) owned
 from sales_briefs b join sales_quote_reviews r on r.brief_id=b.id join quotes q on q.id=r.quote_id and q.sales_brief_id=b.id
 join sales_brief_versions v on v.brief_id=b.id and v.version=r.brief_version left join leads l on l.id=b.lead_id left join clients c on c.id=b.client_id where b.id=$1 and q.id=$2 for update of b`,
      [q.sales_brief_id, q.id],
    )
  ).rows[0];
  if (!b || !b.owned)
    pilotError("The responsible salesperson has changed. Reconcile ownership before proceeding.");
  if (b.accepted_quote_id)
    pilotError("Already accepted. Refer the new scope for change order review.");
  if (!b.currency_ok) pilotError("Quote currency differs from the sales brief");
  if (!b.current_date_valid) pilotError("Check the validity date before proceeding");
  if ((await salesDigest(db, q.id)) !== b.digest)
    pilotError("Quote differs from the reviewed scope. Prepare a fresh draft.");
  return b;
}
export async function assertGuidedQuoteReady(db: Queryable, q: GuidedQuote) {
  const family = await lockFamily(db, q);
  if (!(await promotionOpportunityCurrent(db, q.id, true)))
    pilotError("The promoted opportunity changed. Reconcile it before proceeding.");
  if (!family.name_ok) pilotError("Customer name changed. Refresh the brief and review again.");
  if (family.version !== family.brief_version || family.replaces_id !== family.issued_quote_id)
    pilotError("The brief or active quote changed. Refresh and submit a new review.");
  return family;
}
export async function reviewSubmission(
  db: Queryable,
  ctx: RequestAuthorization,
  q: GuidedQuote,
  assignedTo?: string | null,
  expectedDigest?: string,
) {
  if (!q.sales_brief_id) return null;
  if (!q.created_by || q.created_by !== ctx.actor.profileId)
    pilotError("Only the salesperson who owns this quote can submit it");
  const family = await assertGuidedQuoteReady(db, q);
  const reviewer = await eligibleReviewer(db, q.created_by, q.id);
  if (!reviewer || assignedTo !== reviewer.id)
    pilotError("No eligible assigned manager. Ask an administrator to check the reporting line.");
  if (!expectedDigest || expectedDigest !== family.digest)
    pilotError("Review the current quote before submitting");
  return { reviewer: reviewer.id, digest: family.digest };
}
export async function validateSalesDecision(
  db: Queryable,
  ctx: RequestAuthorization,
  q: GuidedQuote,
  approval: HumanApproval,
) {
  if (!q.sales_brief_id) return;
  if (approval.requested_by === ctx.actor.profileId || approval.assigned_to !== ctx.actor.profileId)
    pilotError("The assigned independent reviewer must decide");
  if (approval.status === "approved") {
    if (
      !q.created_by ||
      (await eligibleReviewer(db, q.created_by, q.id))?.id !== ctx.actor.profileId
    )
      pilotError("The assigned manager has changed");
    const family = await assertGuidedQuoteReady(db, q);
    if ((approval.context_data as Record<string, unknown>).sales_digest !== family.digest)
      pilotError("Review no longer matches this version");
  }
}
export async function registerIssue(db: Queryable, q: GuidedQuote) {
  if (!q.sales_brief_id) return;
  const family = await assertGuidedQuoteReady(db, q);
  const receipt = await db.query(
    "select id from human_approvals where approval_type='quote_send' and status='approved' and context_data->>'quote_id'=$1 and context_data->>'sales_digest'=$2 and assigned_to=$3 and requested_by<>assigned_to",
    [q.id, family.digest, q.approved_by],
  );
  if (receipt.rows.length !== 1) pilotError("A matching independent review is required");
  // Keep the live opportunity on the prior issue until this transaction commits.
  if (q.client_id) {
    const ownership = await queryOne<{ active: boolean }>(
      `select (e.owner=d.owner_id and e.client_id=d.client_id and d.owner_id=$2 and d.client_id=$3
        and a.account_owner=d.owner_id and c.account_owner=d.owner_id and c.account_id=d.account_id) active
       from sales_renewal_drafts d join engagements e on e.id=d.engagement_id
       join accounts a on a.id=d.account_id join clients c on c.id=d.client_id
       where d.brief_id=$1 for share of e,a,c`,
      [q.sales_brief_id, q.created_by, q.client_id],
      db,
    );
    if (ownership && !ownership.active)
      pilotError("The renewal owner changed. Review the engagement before issuance.");
  }
  if (q.client_id && q.parent_quote_id) {
    const renewal = await queryOne<{ deal_id: string; quote_id: string }>(
      "select deal_id,quote_id from sales_renewal_drafts where brief_id=$1",
      [q.sales_brief_id],
      db,
    );
    if (renewal) {
      const advanced = await queryOne<{ id: string }>(
        `update deals d set quote_id=q.id,value=q.total_value,updated_at=clock_timestamp()
         from quotes q,quotes prior,sales_renewal_drafts r
         where q.id=$1 and prior.id=$2 and r.brief_id=q.sales_brief_id and prior.sales_brief_id=r.brief_id
           and d.id=r.deal_id and d.id=q.deal_id and d.quote_id=prior.id and d.value=prior.total_value
           and d.status='open' and d.stage='proposal' and d.renewal_engagement_id=r.engagement_id
           and d.owner=r.owner_id and d.owner=q.created_by and d.account_id=q.account_id
           and d.account_id=r.account_id and q.client_id=r.client_id and d.currency=q.currency
         returning d.id`,
        [q.id, family.issued_quote_id ?? renewal.quote_id],
        db,
      );
      if (!advanced) pilotError("The renewal opportunity changed. Reconcile before issuance.");
    }
  }
  await db.query("update sales_briefs set issued_quote_id=$1 where id=$2", [
    q.id,
    q.sales_brief_id,
  ]);
  return family.customer_name;
}
export async function registerAcceptance(db: Queryable, q: GuidedQuote) {
  if (!q.sales_brief_id) return;
  const family = await lockFamily(db, q);
  if (family.issued_quote_id !== q.id)
    pilotError("The quote was superseded. Confirm the current issued version.");
  await db.query("update sales_briefs set accepted_quote_id=$1 where id=$2", [
    q.id,
    q.sales_brief_id,
  ]);
}
export async function assertCopySource(ctx: RequestAuthorization, id: string, db?: Queryable) {
  const row = await queryOne<{ created_by: string | null; sales_brief_id: string | null }>(
    "select created_by,sales_brief_id from quotes where id=$1",
    [id],
    db,
  );
  if (!row || row.sales_brief_id)
    pilotError("Use the sales brief for revisions of a guided quote.");
  requireResolvedCapability(ctx, "quotes.view", {
    resourceType: "quote",
    resourceId: id,
    ownerProfileId: row.created_by ?? undefined,
  });
}
export function authorizePending(
  ctx: RequestAuthorization,
  q: GuidedQuote,
  a: HumanApproval,
  expectedDigest?: string,
  assignedTo?: string | null,
) {
  if (!q.sales_brief_id) return;
  if (
    q.created_by !== ctx.actor.profileId ||
    a.requested_by !== ctx.actor.profileId ||
    !expectedDigest ||
    assignedTo !== a.assigned_to ||
    expectedDigest !== (a.context_data as Record<string, unknown>)?.sales_digest
  )
    pilotError("Reopen the submitted quote to check its status");
  requireResolvedCapability(ctx, "approvals.view", {
    resourceType: "human_approval",
    resourceId: a.id,
    ownerProfileId: a.assigned_to ?? undefined,
  });
}
