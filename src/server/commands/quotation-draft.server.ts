import { randomUUID } from "node:crypto";
import {
  reviewPreparation,
  checkPendingReview,
  cleanExpiredReviews,
  reviewLink,
} from "./review-guard.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import { z } from "zod";
import { money, calculateSalesOffer, type Scope } from "@/lib/sales-scope";
import type { Profile } from "@/lib/types";
import { transaction, query, queryOne, type Queryable } from "@/server/db/neon.server";
import {
  loadAuthorizationForProfile,
  loadProfileAuthorizations,
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { draftAccess, reviewText } from "./lead-draft.server";
import {
  campaignBriefAllowed,
  quotationSource,
  privatePreparationStep,
} from "./campaign-brief.server";
import { salesCatalog } from "./sales-quote.server";
import { denied } from "./sales-brief.server";
import { previewKey, openPreview, sealPreview } from "./draft-preview.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { leadConfig } from "@/server/mcp/lead-draft-access.server";
import { privateQuotationAssignedReviewer } from "./private-quotation-reviewer.server";

const draftScope = "sales.quotation.draft",
  decisionScope = "sales.quotation.decision",
  submissionScope = "sales.quotation.submission";
export const privateSubmissionWindow = 60 * 60 * 1000;
const line = z.strictObject({
  service: reviewText(150),
  description: reviewText(500),
  quantity: z.int().min(1).max(10000),
  rate_id: z.uuid().optional(),
  unit_price: money,
  discount: z.number().min(0).max(100).multipleOf(0.01),
  reason: z.string().trim().max(500),
});
export const quotationInput = z.strictObject({
  campaign_receipt: z.uuid(),
  business_unit: reviewText(80),
  currency: z.string().regex(/^[A-Z]{3}$/),
  valid_days: z.int().min(1).max(365),
  payment_terms: reviewText(500),
  rights: reviewText(200),
  exclusions: reviewText(800),
  lines: z.array(line).min(1).max(20),
});
type Proposal = z.infer<typeof quotationInput>;
export function quotationEnabled(auth: RequestAuthorization) {
  if (process.env.CLIENTOPS_QUOTATION_DRAFTS !== "true" || !campaignBriefAllowed(auth))
    return false;
  try {
    for (const cap of ["quotes.view", "quotes.create", "quotes.request_approval"] as const)
      requireResolvedCapability(auth, cap, { ownerProfileId: auth.actor.profileId });
    return true;
  } catch {
    return false;
  }
}
async function access(db: Queryable, owner: string, lock = true) {
  const a = await draftAccess(owner, db, lock ? "update" : "none");
  if (!quotationEnabled(a.auth)) return denied();
  return a;
}
type Access = Awaited<ReturnType<typeof access>>;
export function quotationPreviewKey(
  keyHex: string,
  owner: string,
  client: string,
  binding: string,
  id: string,
  brief: string,
) {
  return previewKey(keyHex, ["quotation-preview-v1", owner, client, binding, id, brief]);
}
function key(a: Access, id: string, brief: string) {
  return quotationPreviewKey(a.c.key, a.c.owner, a.c.client, a.binding, id, brief);
}
// The pilot assignment grants access to a private review, never its underlying CRM records.
async function reviewer(
  db: Queryable,
  a: Access,
  brief: string,
  approvalId?: string,
  scoped = false,
  lock = true,
) {
  return privateReviewer(db, a.c.owner, brief, approvalId, lock, scoped);
}
export async function privateReviewer(
  db: Queryable,
  owner: string,
  brief: string,
  approvalId?: string,
  lock = false,
  scoped = false,
  pilotBrief?: string,
) {
  const id = scoped
    ? privateQuotationAssignedReviewer(approvalId)
    : privateManagerId(owner, brief, await privateManagerAssignment(db, owner), pilotBrief);
  if (!id || id === owner) return null;
  const m = await queryOne<Profile>(
    `select * from profiles where id=$1 and role='manager' and status='active' ${lock ? "for share" : ""}`,
    [id],
    db,
  );
  if (!m) return null;
  const auth = await loadAuthorizationForProfile(m, db);
  return canReviewPrivateQuotation(auth, id, approvalId) ? { id: m.id, name: m.name } : null;
}

async function privateManagerAssignment(db: Queryable, owner: string) {
  return (
    await queryOne<{ manager_profile_id: string | null }>(
      "select manager_profile_id from profiles where id=$1",
      [owner],
      db,
    )
  )?.manager_profile_id;
}

function privateManagerId(
  owner: string,
  brief: string,
  assigned: string | null | undefined,
  pilotBrief?: string,
) {
  const pilot =
    process.env.CLIENTOPS_QUOTATION_PILOT_BRIEF === brief && (!pilotBrief || pilotBrief === brief);
  const id = assigned || (pilot ? process.env.CLIENTOPS_QUOTATION_REVIEWER : null);
  return id && id !== owner ? id : null;
}

function canReviewPrivateQuotation(auth: RequestAuthorization, id: string, approvalId?: string) {
  try {
    for (const cap of [
      "quotes.view",
      "quotes.approve",
      "approvals.view",
      "approvals.decide",
    ] as const)
      requireResolvedCapability(auth, cap, {
        resourceType: "private_quotation",
        resourceId: approvalId,
        ownerProfileId: id,
      });
  } catch {
    return false;
  }
  return true;
}

export async function privateReviewers(
  db: Queryable,
  owner: string,
  drafts: readonly { id: string; brief_id: string; scoped?: boolean }[],
  pilotBrief?: string,
) {
  const reviewers = new Map<string, string>();
  if (!drafts.length) return reviewers;
  const assigned = await privateManagerAssignment(db, owner);
  const candidates = drafts.flatMap((draft) => {
    const id = draft.scoped
      ? privateQuotationAssignedReviewer(draft.id)
      : privateManagerId(owner, draft.brief_id, assigned, pilotBrief);
    return id && id !== owner ? [{ approvalId: draft.id, id }] : [];
  });
  const authorizations = await loadProfileAuthorizations(
    db,
    candidates.map(({ id }) => id),
  );
  for (const { approvalId, id } of candidates) {
    const auth = authorizations.get(id);
    if (
      auth?.actor.role === "manager" &&
      auth.actor.status === "active" &&
      canReviewPrivateQuotation(auth, id, approvalId)
    )
      reviewers.set(approvalId, id);
  }
  return reviewers;
}

async function price(db: Queryable, a: Access, p: Proposal, guarded = false, lock = true) {
  const src = await quotationSource(db, a, p.campaign_receipt, guarded, lock);
  const f = src.fields;
  const { rates, templates } = await salesCatalog(a.auth, db);
  const template = templates.find((t) => t.business_unit === p.business_unit);
  if (!template) return denied();
  const scope: Scope = {
    title: f.title,
    objective: f.objective,
    audience: f.audience,
    kpi: f.kpis,
    timeline: f.timeline,
    dependencies: f.open_questions,
    exclusions: p.exclusions,
    currency: p.currency,
    budget: null,
    deliverables: p.lines.map((l) => ({
      service: l.service,
      quantity: l.quantity,
      description: l.description,
      kind: "priced",
      rights: p.rights,
    })),
  };
  const prices = p.lines.map((l) => {
    const standard = l.rate_id ? rates.find((r) => r.id === l.rate_id) : null;
    if (
      l.rate_id &&
      (!standard || standard.unit_price == null || Number(standard.unit_price) !== l.unit_price)
    )
      return denied();
    return {
      rateId: l.rate_id ?? null,
      expectedRate: standard ? Number(standard.unit_price) : null,
      unitPrice: l.unit_price,
      discount: l.discount,
      reason: l.reason,
    };
  });
  const computed = calculateSalesOffer(scope, prices, rates);
  if (computed.total <= 0) return denied();
  const manager = await reviewer(db, a, src.id, undefined, false, lock);
  return {
    campaign_receipt: p.campaign_receipt,
    source_hash: src.hash,
    brief_id: src.id,
    company: f.company,
    title: f.title,
    budget: f.budget,
    timeline: f.timeline,
    deliverables: f.deliverables,
    open_questions: f.open_questions,
    objective: f.objective,
    valid_days: p.valid_days,
    payment_terms: p.payment_terms,
    rights: p.rights,
    exclusions: p.exclusions,
    currency: p.currency,
    business_unit: template.business_unit,
    template_id: template.id,
    lines: computed.lines,
    total: computed.total,
    reviewer: manager?.name ?? null,
    reviewer_id: manager?.id ?? null,
  };
}
type Offer = Awaited<ReturnType<typeof price>>;
async function noCurrent(db: Queryable, owner: string, brief: string) {
  if (
    await queryOne(
      "select id from sales_quotation_drafts where owner_id=$1 and brief_id=$2 and status<>'rejected'",
      [owner, brief],
      db,
    )
  )
    return denied();
}
async function quotationPreparationStep(db: Queryable, a: Access, offer: Offer) {
  // Revisions are focused on the latest rejected private quotation instead
  // of the original brief. That reference changes after a second rejection.
  const rejected = await queryOne<{ id: string }>(
    "select id from sales_quotation_drafts where owner_id=$1 and brief_id=$2 and status='rejected' order by decision_at desc,id limit 1",
    [a.c.owner, offer.brief_id],
    db,
  );
  if (rejected) {
    // The rejected quotation is the focus of a revision. Its two resource
    // scopes can be revoked independently of the source campaign brief.
    for (const [resourceType, capability] of [
      ["sales_quotation_draft", "quotes.view"],
      ["private_quotation", "approvals.view"],
    ] as const) {
      const target = { resourceType, resourceId: rejected.id, ownerProfileId: a.c.owner };
      requireResolvedCapability(a.auth, capability, target);
      requireResolvedCapability(a.auth, "agents.run", target);
    }
  }
  const subject = rejected ? "quotation:private:" + rejected.id : "brief:" + offer.brief_id;
  return privatePreparationStep(
    a.c.owner,
    refFor(a.c.owner, "client-session:" + subject),
    "quotation",
    offer.campaign_receipt,
  );
}

export const prepareQuotation = reviewPreparation(async (owner: string, raw: Proposal, request) => {
  const input = quotationInput.parse(raw);
  return transaction(async (db) => {
    const a = await access(db, owner);
    const offer = await price(db, a, input, !!request);
    const brief = offer.brief_id;
    const response = (id: string, expires: Date) => ({
      ...reviewLink(a.c.origin, "/api/quotation-review", id, expires),
      company: offer.company,
      title: offer.title,
      currency: offer.currency,
      total: offer.total,
      reviewer: offer.reviewer,
      message:
        "Show the exact review_url as Review quotation. The signed-in salesperson can save a private draft or request manager review. Never open the link or approve. This is UAT only. No issue, send, acceptance or job.",
    });
    const pending =
      request &&
      (await checkPendingReview(
        db,
        a,
        request,
        {
          parentKind: "campaign_brief",
          parentId: brief,
          step: await quotationPreparationStep(db, a, offer),
        },
        (id) => key(a, id, brief),
        () => ({ input, offer }),
      ));
    if (pending && !("id" in pending)) return pending;
    await noCurrent(db, owner, brief);
    if (pending?.status === "reuse") return response(pending.id, pending.expires_at);
    const id = pending?.id ?? randomUUID();
    await cleanExpiredReviews(db, "campaign_brief", owner, brief);
    await db.query(
      "update sales_quotation_reviews set state='superseded',sealed=null where owner_id=$1 and brief_id=$2 and state='pending'",
      [owner, brief],
    );
    const row = await queryOne<{ expires_at: Date }>(
      `insert into sales_quotation_reviews(id,owner_id,brief_id,client_digest,consent_digest,sealed,expires_at,created_at)
    values($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '60 minutes',$7) returning expires_at`,
      [
        id,
        owner,
        brief,
        a.c.client,
        a.binding,
        sealPreview(key(a, id, brief), { input, offer }),
        new Date(),
      ],
      db,
    );
    if (!row) return denied();
    return response(id, row.expires_at);
  });
});

export function officialEnabled() {
  return (
    process.env.CLIENTOPS_OFFICIAL_QUOTATIONS === "true" &&
    process.env.CLIENTOPS_QUOTATION_DRAFTS === "true" &&
    !!leadConfig()
  );
}
// Reuse the live owner, current campaign, version digest and manager receipt checks.
export async function conversionSource(
  db: Queryable,
  owner: string,
  id: string,
  byReceipt = false,
) {
  return resolveConversionSource(db, owner, id, byReceipt, true);
}

export async function readConversionSource(db: Queryable, owner: string, id: string) {
  return resolveConversionSource(db, owner, id, false, false);
}

async function resolveConversionSource(
  db: Queryable,
  owner: string,
  id: string,
  byReceipt: boolean,
  lock: boolean,
) {
  if (!officialEnabled()) return denied();
  const a = await access(db, owner, lock);
  const draftId = byReceipt
    ? (
        await queryOne<{ id: string }>(
          "select id from sales_quotation_drafts where receipt_id=$1 and owner_id=$2",
          [id, owner],
          db,
        )
      )?.id
    : id;
  if (!draftId) return denied();
  const q = await getDraft(db, a, draftId, false, lock);
  if (
    q.status === "approved" &&
    (!q.decision_receipt ||
      !q.reviewer_id ||
      q.reviewer_id === owner ||
      (
        await reviewer(
          db,
          a,
          q.brief_id,
          q.id,
          !q.offer.reviewer_id && !!q.submission_receipt,
          lock,
        )
      )?.id !== q.reviewer_id)
  )
    return denied();
  return { q, auth: a.auth, origin: a.c.origin };
}
type Status = "draft" | "pending_manager" | "approved" | "rejected";
type Draft = {
  id: string;
  review_id: string;
  brief_id: string;
  offer: Offer;
  digest: string;
  status: Status;
  reviewer_id: string | null;
  receipt_id: string;
  submission_receipt: string | null;
  decision_receipt: string | null;
  notes: string | null;
};
export const saved = `select q.*,s.id as submission_receipt,encode(sha256(convert_to(q.offer::text,'UTF8')),'hex') as digest
 from sales_quotation_drafts q join sales_quotation_reviews r on r.id=q.review_id and r.owner_id=q.owner_id and r.brief_id=q.brief_id
 join command_receipts c on c.id=q.receipt_id and c.actor_id=q.owner_id and c.scope='sales.quotation.draft'
 and c.idempotency_key=r.id::text and c.result->>'id'=q.id::text and c.result->>'digest'=encode(sha256(convert_to(q.offer::text,'UTF8')),'hex')
 left join command_receipts s on s.scope='${submissionScope}' and s.actor_id=q.owner_id
 and s.idempotency_key=q.id::text and s.result=jsonb_build_object('id',q.id,'digest',c.result->>'digest','reviewerId',q.reviewer_id)
 where q.owner_id=$1 and r.state='saved' and r.client_digest=$2 and r.consent_digest=$3
 and q.offer->>'brief_id'=q.brief_id::text
 and ((q.offer->>'reviewer_id') is not distinct from q.reviewer_id or
      (q.offer->>'reviewer_id' is null and s.id is not null and q.status<>'draft'))`;
async function getDraft(db: Queryable, a: Access, id: string, byReview = false, lock = true) {
  const q = await queryOne<Draft>(
    saved + (byReview ? " and q.review_id=$4" : " and q.id=$4") + (lock ? " for update of q" : ""),
    [a.c.owner, a.c.client, a.binding, id],
    db,
  );
  if (!q) return denied();
  const src = await quotationSource(db, a, q.offer.campaign_receipt, false, lock);
  if (src.id !== q.brief_id || src.hash !== q.offer.source_hash) return denied();
  if (
    q.decision_receipt &&
    !(await queryOne(
      `select id from command_receipts where id=$1 and actor_id=$2 and scope=$3 and idempotency_key=$4 and result->>'digest'=$5 and result->>'status'=$6`,
      [q.decision_receipt, q.reviewer_id, decisionScope, q.id, q.digest, q.status],
      db,
    ))
  )
    return denied();
  return q;
}
async function recordSubmission(db: Queryable, owner: string, q: Draft) {
  if (!q.reviewer_id) return denied();
  const payload = { id: q.id, digest: q.digest, reviewerId: q.reviewer_id };
  const ticket = await claimCommandReceipt(db, {
    actorId: owner,
    scope: submissionScope,
    idempotencyKey: q.id,
    payload,
  });
  if (ticket.kind === "replay") return;
  if (ticket.kind !== "new") return denied();
  await completeCommandReceipt(db, ticket.id, payload);
}
function summary(q: Draft, assignedReviewer?: { id: string; name: string | null } | null) {
  return {
    offer: assignedReviewer
      ? { ...q.offer, reviewer: assignedReviewer.name, reviewer_id: assignedReviewer.id }
      : q.offer,
    status: q.status,
    receipt: q.receipt_id,
    quotationId: q.id,
    briefId: q.brief_id,
    decisionReceipt: q.decision_receipt,
    submissionReceipt: q.submission_receipt,
    notes: q.notes,
  };
}
type Result = {
  offer?: Offer;
  status?: Status | "preview";
  receipt?: string;
  quotationId?: string;
  briefId?: string;
  expires?: number;
  cancelled?: boolean;
  decisionReceipt?: string | null;
  submissionReceipt?: string | null;
  assignedSubmission?: { digest: string; reviewerId: string };
  notes?: string | null;
};
type AssignedSubmission = NonNullable<Result["assignedSubmission"]> & { expires: number };
type Choice = "save" | "submit" | "submit-assigned" | "cancel" | "receipt";

// Reissue only an expired, unsaved preparation whose sealed offer still matches
// the current source, catalogue, reviewer and permissions. A changed record
// requires a fresh preparation from its current evidence instead of silently
// reusing the old context.
export async function reissueExpiredQuotationReview(owner: string, brief: string) {
  return transaction(async (db) => {
    const a = await access(db, owner);
    const parent = await queryOne<{ draft_id: string }>(
      "select draft_id from sales_campaign_briefs where id=$1 and owner_id=$2 for update",
      [brief, owner],
      db,
    );
    if (!parent) return denied();
    if (
      await queryOne(
        "select id from sales_quotation_drafts where owner_id=$1 and brief_id=$2 and status<>'rejected'",
        [owner, brief],
        db,
      )
    )
      return denied();
    const r = await queryOne<{ id: string; sealed: string | null }>(
      `select id,sealed from sales_quotation_reviews
       where owner_id=$1 and brief_id=$2 and client_digest=$3 and consent_digest=$4
         and state='pending' and sealed is not null and expires_at<=clock_timestamp()
       order by created_at desc,id desc limit 1 for update`,
      [owner, brief, a.c.client, a.binding],
      db,
    );
    if (!r?.sealed) return denied();
    let original: { input: unknown; offer: Offer };
    try {
      original = openPreview(key(a, r.id, brief), r.sealed) as {
        input: unknown;
        offer: Offer;
      };
    } catch {
      return denied();
    }
    if (!original || typeof original !== "object") return denied();
    const input = quotationInput.parse(original.input);
    const offer = await price(db, a, input);
    if (offer.brief_id !== brief || JSON.stringify(offer) !== JSON.stringify(original.offer))
      return denied();
    const src = await quotationSource(db, a, offer.campaign_receipt);
    if (src.id !== brief || src.hash !== offer.source_hash) return denied();
    for (const [resourceType, resourceId, capability] of [
      ["sales_lead_draft", parent.draft_id, "leads.view"],
      ["sales_campaign_brief", brief, "campaigns.view"],
    ] as const) {
      const target = { resourceType, resourceId, ownerProfileId: owner };
      requireResolvedCapability(a.auth, capability, target);
      requireResolvedCapability(a.auth, "agents.run", target);
    }
    const id = randomUUID();
    await db.query(
      "update sales_quotation_reviews set state='superseded',sealed=null where id=$1 and state='pending'",
      [r.id],
    );
    const row = await queryOne<{ expires_at: string }>(
      `insert into sales_quotation_reviews
       (id,owner_id,brief_id,client_digest,consent_digest,sealed,expires_at,created_at)
       values($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '60 minutes',clock_timestamp())
       returning expires_at`,
      [id, owner, brief, a.c.client, a.binding, sealPreview(key(a, id, brief), { input, offer })],
      db,
    );
    if (!row) return denied();
    return {
      reviewId: id,
      reviewUrl: a.c.origin + "/api/quotation-review?id=" + id,
      expiresAt: row.expires_at,
    };
  });
}

// Read-only counterpart of reissue: the project page may offer a refresh only when
// repricing the sealed offer would still match. A read-only snapshot cannot take
// the reviewer row lock that a write uses.
export async function quotationReviewContextCurrent(
  db: Queryable,
  owner: string,
  brief: string,
  reviewId: string,
  sealed: string,
) {
  try {
    const a = await draftAccess(owner, db, "none");
    if (!quotationEnabled(a.auth)) return false;
    const original = openPreview(key(a, reviewId, brief), sealed) as {
      input: unknown;
      offer: Offer;
    };
    if (!original || typeof original !== "object") return false;
    const input = quotationInput.parse(original.input);
    const offer = await price(db, a, input, false, false);
    return offer.brief_id === brief && JSON.stringify(offer) === JSON.stringify(original.offer);
  } catch {
    return false;
  }
}

export async function reviewQuotation(
  owner: string,
  id: string,
  action?: Choice,
  confirmation?: AssignedSubmission,
): Promise<Result> {
  return transaction(async (db) => {
    const a = await access(db, owner);
    const r = await queryOne<{
      brief_id: string;
      sealed: string | null;
      state: string;
      expires_at: string;
    }>(
      `select brief_id,sealed,state,expires_at from sales_quotation_reviews
    where id=$1 and owner_id=$2 and client_digest=$3 and consent_digest=$4 and
    (state='saved' or (state='pending' and expires_at>clock_timestamp())) for update`,
      [id, owner, a.c.client, a.binding],
      db,
    );
    if (!r) return denied();
    if (r.state === "saved") {
      const q = await getDraft(db, a, id, true);
      const scoped = !q.offer.reviewer_id && privateQuotationAssignedReviewer(q.id);
      if (scoped && (q.status === "draft" || q.submission_receipt)) {
        const assigned = await reviewer(db, a, q.brief_id, q.id, true);
        if (assigned) {
          const target = { resourceId: q.id, ownerProfileId: owner };
          requireResolvedCapability(a.auth, "quotes.view", {
            ...target,
            resourceType: "sales_quotation_draft",
          });
          requireResolvedCapability(a.auth, "quotes.request_approval", {
            ...target,
            resourceType: "private_quotation",
          });
          requireResolvedCapability(a.auth, "approvals.view", {
            ...target,
            resourceType: "private_quotation",
          });
          const assignedSubmission = { digest: q.digest, reviewerId: assigned.id };
          if (action === "submit-assigned") {
            if (
              !confirmation ||
              confirmation.reviewerId !== assigned.id ||
              confirmation.digest !== q.digest
            )
              return denied();
            if (q.submission_receipt && q.reviewer_id === assigned.id)
              return { ...summary(q, assigned), assignedSubmission };
            if (
              q.status !== "draft" ||
              !Number.isSafeInteger(confirmation.expires) ||
              confirmation.expires <= Date.now() ||
              confirmation.expires > Date.now() + privateSubmissionWindow
            )
              return denied();
            const payload = { id: q.id, ...assignedSubmission };
            const ticket = await claimCommandReceipt(db, {
              actorId: owner,
              scope: submissionScope,
              idempotencyKey: q.id,
              payload,
            });
            if (ticket.kind !== "new") return denied();
            const updated = await queryOne(
              `update sales_quotation_drafts
              set reviewer_id=$2,status='pending_manager',submitted_at=clock_timestamp()
              where id=$1 and status='draft' and reviewer_id is null
              and clock_timestamp()<to_timestamp($3::double precision/1000) returning id`,
              [q.id, assigned.id, confirmation.expires],
              db,
            );
            if (!updated) return denied();
            await completeCommandReceipt(db, ticket.id, payload);
            return summary(await getDraft(db, a, q.id), assigned);
          }
          if (!action || action === "receipt")
            return { ...summary(q, assigned), assignedSubmission };
        }
      }
      if (action === "submit-assigned") return denied();
      if (action === "submit" && q.status === "draft") {
        if (!q.reviewer_id || (await reviewer(db, a, q.brief_id, q.id))?.id !== q.reviewer_id)
          return denied();
        const ok = await queryOne(
          `update sales_quotation_drafts set status='pending_manager',submitted_at=clock_timestamp()
      where id=$1 and status='draft' returning id`,
          [q.id],
          db,
        );
        if (!ok) return denied();
        const submitted = await getDraft(db, a, id, true);
        await recordSubmission(db, owner, submitted);
        return summary(await getDraft(db, a, id, true));
      }
      return { ...summary(q), expires: new Date(r.expires_at).getTime() };
    }
    if (action === "submit-assigned") return denied();
    if (!r.sealed || action === "receipt") return denied();
    const original = openPreview(key(a, id, r.brief_id), r.sealed) as {
      input: unknown;
      offer: Offer;
    };
    if (action === "cancel") {
      await db.query(
        "update sales_quotation_reviews set state='cancelled',sealed=null where id=$1 and state='pending'",
        [id],
      );
      return { cancelled: true };
    }
    const offer = await price(db, a, quotationInput.parse(original.input));
    if (offer.brief_id !== r.brief_id || JSON.stringify(offer) !== JSON.stringify(original.offer))
      return denied();
    await noCurrent(db, owner, r.brief_id);
    if (!action) return { offer, status: "preview", expires: new Date(r.expires_at).getTime() };
    if (action !== "save" && action !== "submit") return denied();
    const submit = action === "submit";
    if (submit && !offer.reviewer_id) return denied();
    const ticket = await claimCommandReceipt(db, {
      actorId: owner,
      scope: draftScope,
      idempotencyKey: id,
      payload: { offer, action },
    });
    if (ticket.kind !== "new") return denied();
    const quoteId = randomUUID();
    if (submit && (await reviewer(db, a, r.brief_id, quoteId))?.id !== offer.reviewer_id)
      return denied();
    const row = await queryOne<{ id: string; digest: string }>(
      `insert into sales_quotation_drafts(id,owner_id,brief_id,review_id,receipt_id,offer,reviewer_id,status,submitted_at)
   values($1,$2,$3,$4,$5,$6::jsonb,$7,$8,case when $9::boolean then clock_timestamp() end)
   returning id,encode(sha256(convert_to(offer::text,'UTF8')),'hex') as digest`,
      [
        quoteId,
        owner,
        r.brief_id,
        id,
        ticket.id,
        JSON.stringify(offer),
        offer.reviewer_id,
        submit ? "pending_manager" : "draft",
        submit,
      ],
      db,
    );
    if (!row) return denied();
    await completeCommandReceipt(db, ticket.id, row);
    if (
      !(await queryOne(
        "update sales_quotation_reviews set state='saved',sealed=null where id=$1 and state='pending' and expires_at>clock_timestamp() returning id",
        [id],
        db,
      ))
    )
      return denied();
    const savedDraft = await getDraft(db, a, id, true);
    if (submit) await recordSubmission(db, owner, savedDraft);
    return summary(await getDraft(db, a, id, true));
  });
}
type Decision = { action: "approve" | "reject"; digest: string; notes: string };
export async function managerQuotation(
  actor: string,
  id: string,
  decision?: Decision,
  pilot?: string,
) {
  const config = leadConfig();
  if (!config || config.owner === actor) return denied();
  return transaction(async (db) => {
    const a = await access(db, config.owner);
    const q = await getDraft(db, a, id);
    const assigned = await reviewer(
      db,
      a,
      q.brief_id,
      id,
      !q.offer.reviewer_id && !!q.submission_receipt,
    );
    const lineManager = (await privateManagerAssignment(db, config.owner)) === actor;
    if (
      (pilot &&
        q.brief_id !== pilot &&
        !lineManager &&
        !(q.submission_receipt && privateQuotationAssignedReviewer(q.id) === actor)) ||
      q.status === "draft" ||
      q.reviewer_id !== actor ||
      assigned?.id !== actor
    )
      return denied();
    if (!decision)
      return { ...summary(q, q.submission_receipt ? assigned : null), digest: q.digest };
    const input = z
      .strictObject({
        action: z.enum(["approve", "reject"]),
        digest: z.string().length(64),
        notes: z.string().trim().max(800),
      })
      .parse(decision);
    if (input.digest !== q.digest || (input.action === "reject" && !input.notes)) return denied();
    const status = input.action === "approve" ? "approved" : "rejected";
    if (q.status !== "pending_manager") {
      if (q.status !== status || q.notes !== input.notes || !q.decision_receipt) return denied();
      return { ...summary(q, q.submission_receipt ? assigned : null), digest: q.digest };
    }
    const receipt = await claimCommandReceipt(db, {
      actorId: actor,
      scope: decisionScope,
      idempotencyKey: id,
      payload: input,
    });
    if (receipt.kind !== "new") return denied();
    const updated = await queryOne(
      `update sales_quotation_drafts set status=$2,notes=$3,decision_receipt=$4,decision_at=clock_timestamp()
   where id=$1 and reviewer_id=$5 and status='pending_manager' returning id`,
      [id, status, input.notes, receipt.id, actor],
      db,
    );
    if (!updated) return denied();
    await completeCommandReceipt(db, receipt.id, { status, digest: q.digest });
    const result = await getDraft(db, a, id);
    return { ...summary(result, q.submission_receipt ? assigned : null), digest: q.digest };
  });
}
export async function listQuotationDrafts(owner: string, company?: string) {
  return transaction(async (db) => {
    const a = await access(db, owner);
    const rows = await query<Draft>(
      saved +
        " and ($4::text is null or strpos(lower(q.offer->>'company'),lower($4))>0) order by q.created_at desc,q.id limit 5",
      [owner, a.c.client, a.binding, company ?? null],
      db,
    );
    const items = [];
    for (const row of rows) {
      const q = await getDraft(db, a, row.id);
      const assigned =
        !q.offer.reviewer_id && privateQuotationAssignedReviewer(q.id)
          ? await privateReviewer(db, owner, q.brief_id, q.id, false, true)
          : null;
      const {
        company,
        title,
        currency,
        lines,
        total,
        reviewer,
        budget,
        payment_terms,
        valid_days,
        exclusions,
        rights,
        campaign_receipt,
        business_unit,
      } = q.offer;
      items.push({
        company,
        title,
        campaign_receipt,
        business_unit,
        currency,
        total,
        reviewer: assigned?.name ?? reviewer,
        budget,
        payment_terms,
        valid_days,
        exclusions,
        rights,
        lines: lines.map(
          ({
            service,
            description,
            quantity,
            standard,
            gross,
            net,
            total,
            discount,
            reason,
            exception,
          }) => ({
            service,
            description,
            quantity,
            standard,
            gross,
            net,
            total,
            discount,
            reason,
            exception,
          }),
        ),
        receipt: q.receipt_id,
        ...(q.submission_receipt && { submission_receipt: q.submission_receipt }),
        status: q.status,
        notes: q.notes,
        decision_receipt: q.decision_receipt,
        review_url: a.c.origin + "/api/quotation-review?id=" + q.review_id,
        ...(q.status === "pending_manager"
          ? { manager_url: a.c.origin + "/api/quotation-approval?id=" + q.id }
          : {}),
      });
    }
    return { items };
  });
}
