import { handoffPlan, passedHandoffCheck } from "./handoff.server";
import { evaluateAuthorization } from "@/lib/admin/policy";
import type { Capability } from "@/lib/admin/types";
import { z } from "zod";
import type { ClientSessionStep, ClientSessionWork } from "@/lib/client-sessions";
import type { BriefingDay } from "@/lib/sales-briefing";
import { matchingRate } from "@/lib/sales-scope";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { query, type Queryable } from "@/server/db/neon.server";
import {
  campaignBriefAllowed,
  briefFields,
  verifiedBriefSql,
} from "@/server/commands/campaign-brief.server";
import { openPreview, previewKey } from "@/server/commands/draft-preview.server";
import { savedLeadBindings } from "@/server/commands/lead-draft.server";
import {
  officialEnabled,
  privateReviewers,
  quotationEnabled,
  quotationInput,
  saved,
} from "@/server/commands/quotation-draft.server";
import { salesCatalog } from "@/server/commands/sales-quote.server";
import { privateQuotationAssignedReviewer } from "@/server/commands/private-quotation-reviewer.server";
import { leadConfig, leadConsent, leadPermission } from "@/server/mcp/lead-draft-access.server";
import { can } from "./access.server";
import { clientSessionStepKey } from "./client-session-continuation.server";
import {
  loadClientSessionCatalog,
  type ClientSessionCatalog,
  type ClientSessionDirectoryNode as Node,
} from "./client-session-directory.server";
import type {
  ClientSessionCheck,
  ClientSessionEvidence,
  ClientSessionExpectation,
} from "./client-session-evidence.types";

type Config = NonNullable<ReturnType<typeof leadConfig>>;
type Draft = {
  verified: boolean;
  id: string;
  review_id: string;
  receipt_id: string;
  brief_id: string;
  status: "draft" | "pending_manager" | "approved" | "rejected";
  reviewer_id: string | null;
  offer_reviewer_id: string | null;
  submitted_at: string | null;
  submission_receipt: string | null;
  decision_receipt: string | null;
  expires_at: string;
  currency: string;
  total: number;
  position: number;
  unique_position: boolean;
  ready: boolean;
  quote_id: string | null;
  conversion_receipt: string | null;
};
type Review = {
  id: string;
  parent: string;
  kind: "brief" | "quotation";
  sealed: string;
  expires_at: string;
  hash: string | null;
  company: string;
  enquiry: string;
  next_step: string;
};
type Offer = Omit<ClientSessionStep, "key" | "call" | "link"> &
  (
    | { call: NonNullable<ClientSessionStep["call"]>; link?: never }
    | { link?: ClientSessionStep["link"]; call?: never }
  );
const question = (label: string, reason: string): Offer => ({
  action: "read_only",
  label,
  reason,
  due: null,
  owner: "You",
});
function invitation(kind: "brief" | "quotation", receipt: string): Offer {
  if (!z.uuid().safeParse(receipt).success)
    return question("Confirm the saved source", "Which saved record should I use?");
  const brief = kind === "brief";
  const name = brief ? "prepare_campaign_brief" : "prepare_quotation_draft";
  return {
    action: name,
    owner: "You",
    due: null,
    label: brief ? "Prepare a campaign brief" : "Prepare a quotation",
    reason: brief
      ? "What is the campaign objective?"
      : "Which business unit should price this brief?",
    call: { name, arguments: brief ? { lead_receipt: receipt } : { campaign_receipt: receipt } },
  };
}

function quotationInvitation(receipt: string, eligible: boolean): Offer {
  return eligible
    ? invitation("quotation", receipt)
    : question("Check quotation setup", "No active business-unit quotation template is available.");
}

// The directory already proved the immutable joins (including offer, decision and
// conversion digests). Read the mutable stage facts on that same connection.
// noCurrent and the unique active-draft index serialize each brief's quotations.
// The active one comes first, then rejections in reverse decision order. Include
// hidden siblings in that order and never break decision-time ties with a UUID.
async function draftFacts(db: Queryable, config: Config, binding: string, briefs: string[]) {
  return query<Draft>(
    `
    with verified as (${saved})
    select v.id is not null as verified,q.id,q.review_id,q.receipt_id,q.brief_id,q.status,q.reviewer_id,q.submitted_at,
      q.decision_receipt,v.submission_receipt,r.expires_at,q.offer->>'currency' currency,q.offer->'total' total,
      q.offer->>'reviewer_id' offer_reviewer_id,
      m.quote_id,m.conversion_receipt,
      (rank() over (partition by q.brief_id order by (q.status<>'rejected') desc,q.decision_at desc))::int as position,
      count(*) over (partition by q.brief_id,(q.status<>'rejected'),q.decision_at)=1 as unique_position,
      (q.status='approved' and m.draft_id is null and
       exists(select 1 from quote_templates t where t.id::text=q.offer->>'template_id'
         and t.business_unit=q.offer->>'business_unit' and t.active)
       and not exists(select 1 from (select company_name from leads union all select company_name from clients) t
         where lower(regexp_replace(trim(t.company_name),'[[:space:]]+',' ','g'))=
           lower(regexp_replace(trim(q.offer->>'company'),'[[:space:]]+',' ','g')))) ready
    from sales_quotation_drafts q join sales_quotation_reviews r on r.id=q.review_id
    left join verified v on v.id=q.id
    left join official_quotation_conversions m on m.draft_id=q.id
    where q.owner_id=$1 and q.brief_id=any($4::uuid[])`,
    [config.owner, config.client, binding, briefs],
    db,
  );
}

async function pendingReviews(
  db: Queryable,
  config: Config,
  binding: string,
  leads: string[],
  briefs: string[],
) {
  return query<Review>(
    `with verified as (${verifiedBriefSql})
    select r.id,r.draft_id parent,'brief' kind,r.sealed,r.expires_at,null as hash,
      d.company_name company,d.enquiry_text enquiry,d.next_step
    from sales_campaign_brief_reviews r join sales_lead_drafts d on d.id=r.draft_id and d.owner_id=r.owner_id
    where r.owner_id=$1 and r.client_digest=$2 and r.consent_digest=$3 and r.draft_id=any($4::uuid[])
      and r.state='pending' and r.expires_at>clock_timestamp()
    union all
    select r.id,r.brief_id,'quotation',r.sealed,r.expires_at,b.hash,b.company_name,null,null
    from sales_quotation_reviews r join verified b on b.id=r.brief_id
    where r.owner_id=$1 and r.client_digest=$2 and r.consent_digest=$3 and r.brief_id=any($6::uuid[])
      and r.state='pending' and r.expires_at>clock_timestamp()`,
    [config.owner, config.client, binding, leads, savedLeadBindings(binding), briefs],
    db,
  );
}

// Opening a preview is read-only. Never call the browser commands here: they
// acquire row locks even for GET. Only a still-current sealed preview wins.
function reviewOffer(
  r: Review,
  receipt: string,
  config: Config,
  binding: string,
  catalog: Awaited<ReturnType<typeof salesCatalog>> | null,
  manager: string | undefined,
  reviewerNames: ReadonlyMap<string, string>,
): Offer | null {
  const brief = r.kind === "brief";
  const key = previewKey(config.key, [
    brief ? "campaign-brief-v1" : "quotation-preview-v1",
    config.owner,
    config.client,
    binding,
    r.id,
    r.parent,
  ]);
  let preview: unknown;
  try {
    preview = openPreview(key, r.sealed);
  } catch {
    return null;
  }
  if (brief) {
    const fields = briefFields
      .extend({ company: z.string(), enquiry: z.string(), next_step: z.string() })
      .safeParse(preview);
    if (
      !fields.success ||
      fields.data.lead_receipt !== receipt ||
      fields.data.company !== r.company ||
      fields.data.enquiry !== r.enquiry ||
      fields.data.next_step !== r.next_step
    )
      return null;
  } else {
    const parsed = z
      .object({
        input: quotationInput,
        offer: z.object({
          source_hash: z.string(),
          brief_id: z.string(),
          campaign_receipt: z.string(),
          reviewer_id: z.string().nullable(),
          reviewer: z.string().nullable(),
          template_id: z.string(),
        }),
      })
      .safeParse(preview);
    if (!parsed.success || !catalog) return null;
    const { input, offer } = parsed.data;
    if (
      input.campaign_receipt !== receipt ||
      offer.campaign_receipt !== receipt ||
      offer.brief_id !== r.parent ||
      offer.source_hash !== r.hash ||
      offer.reviewer_id !== (manager ?? null) ||
      offer.reviewer !== (manager ? reviewerNames.get(manager) : null) ||
      !catalog.templates.some(
        (t) => t.id === offer.template_id && t.business_unit === input.business_unit,
      ) ||
      input.lines.some((l) => {
        if (!l.rate_id) return false;
        const price = matchingRate(catalog.rates, l.rate_id, l.service, input.currency)?.unit_price;
        return price == null || Number(price) !== l.unit_price;
      })
    )
      return null;
  }
  const label = brief ? "Review campaign brief" : "Review quotation draft";
  return {
    action: brief ? "campaign_brief" : "prepare_quotation_draft",
    label,
    reason: "Waiting for your browser confirmation.",
    owner: "You",
    due: r.expires_at,
    expectation: { review_id: r.id },
    link: {
      label,
      url:
        config.origin +
        (brief ? "/api/campaign-brief-review?id=" : "/api/quotation-review?id=") +
        r.id,
      audience: "you",
      expires_at: r.expires_at,
    },
  };
}

async function officialStage(ctx: RequestAuthorization, db: Queryable, node: Node) {
  if (node.stage === "approved") return "converted";
  if (node.stage === "expired") return "expired";
  const plan = await handoffPlan(ctx, node.locator.id, db);
  if (!passedHandoffCheck(plan, "issued")) return null;
  if (plan.quoteStatus === "accepted")
    return passedHandoffCheck(plan, "acceptance") ? "accepted" : null;
  return plan.quoteStatus === "sent" || plan.quoteStatus === "viewed" ? "issued" : null;
}

function officialOffer(stage: string): Offer {
  if (stage === "converted")
    return {
      action: "waiting",
      owner: "Authorized issuer",
      due: null,
      label: "Wait for official issuance",
      reason: "The official quotation is approved and has not been issued.",
    };
  if (stage === "expired")
    return question(
      "Review the expired quotation",
      "Check the official quotation before proceeding.",
    );
  return {
    action: "waiting",
    owner: "Accounting",
    due: null,
    label: stage === "issued" ? "Check client acceptance" : "Check the job sheet",
    reason:
      stage === "issued"
        ? "Accounting must verify client acceptance."
        : "Check the official handoff for Accounting progress.",
  };
}

function draftOffer(
  q: Draft,
  assigned: boolean,
  origin: string,
  now: string,
  receipt: string,
  blocked: boolean,
  eligible: boolean,
): Offer {
  const amount = { currency: q.currency, value: q.total };
  const expectation = { review_id: q.review_id };
  if (q.position !== 1 || !q.unique_position)
    return question("Saved quotation history", "Check the current quotation for this brief.");
  if (q.status === "rejected")
    return blocked
      ? question("Check the current review", "A quotation review is already open.")
      : quotationInvitation(receipt, eligible);
  if (!assigned)
    return question("Check the reviewer", "Ask an administrator to check the assigned manager.");
  if (q.status === "pending_manager")
    return {
      action: "waiting",
      label: "Wait for manager approval",
      reason: "The assigned manager must decide in their own browser.",
      owner: "Manager",
      due: null,
      amount,
      expectation,
    };
  const draft = q.status === "draft";
  const freshSubmission = draft && q.reviewer_id === null;
  if (draft && !freshSubmission && Date.parse(q.expires_at) <= Date.parse(now))
    return question("Check the saved draft", "The submission review has expired.");
  if (!draft && (!officialEnabled() || !q.ready))
    return question(
      "Check conversion eligibility",
      "Internal approval is recorded. Official conversion is unavailable.",
    );
  const label = freshSubmission
    ? "Review and submit for approval"
    : draft
      ? "Request manager approval"
      : "Review official conversion";
  return {
    action: draft ? "quotation_submission" : "quotation_pdf",
    label,
    owner: "You",
    amount,
    expectation,
    reason: draft
      ? "Only the private draft is saved."
      : "Confirm creation of the official quotation and lead in your browser.",
    due: draft && !freshSubmission ? q.expires_at : null,
    link: {
      label,
      audience: "you",
      url:
        origin +
        (draft
          ? "/api/quotation-review?id=" + q.review_id
          : "/api/quotation-conversion?id=" + q.id),
      ...(draft && !freshSubmission && { expires_at: q.expires_at }),
    },
  };
}

type Projection = { item: ClientSessionEvidence; draft?: Draft; assigned?: boolean };
function allowed(
  ctx: RequestAuthorization,
  resourceType: string,
  resourceId: string,
  cap: Capability,
) {
  return ([cap, "agents.run"] as const).every(
    (capability) =>
      evaluateAuthorization({
        actor: ctx.actor,
        overrides: ctx.overrides,
        now: ctx.now,
        capability,
        target: { resourceType, resourceId, ownerProfileId: ctx.actor.profileId },
      }).allowed,
  );
}

// Revalidate the parent chain before using a cached selector after a grant change.
async function authorizedParents(
  ctx: RequestAuthorization,
  db: Queryable,
  config: Config,
  binding: string,
  nodes: Node[],
  campaigns: boolean,
) {
  const ids = nodes.flatMap(({ locator: l }) => (l.source === "lead_draft" ? [l.id] : []));
  const parents = new Map<string, Node>();
  if (!ids.length) return parents;
  const records = await query<{
    id: string;
    review_id: string;
    receipt_id: string;
    draft_id: string | null;
  }>(
    `
    with verified as (${verifiedBriefSql})
    select d.id,d.review_id,d.receipt_id,null::uuid draft_id
    from sales_lead_drafts d join sales_lead_reviews r on r.id=d.review_id and r.owner_id=d.owner_id
    join command_receipts c on c.id=d.receipt_id and c.actor_id=d.owner_id and c.scope='sales.lead.draft'
      and c.idempotency_key=r.id::text and c.result->>'id'=d.id::text
    where d.owner_id=$1 and r.client_digest=$2 and r.consent_digest=any($5::text[])
      and r.state='saved' and d.id=any($4::uuid[])
    union all
    select b.id,b.review_id,b.receipt_id,b.draft_id from verified v join sales_campaign_briefs b on b.id=v.id
    where $6 and b.draft_id=any($4::uuid[])`,
    [config.owner, config.client, binding, ids, savedLeadBindings(binding), campaigns],
    db,
  );
  const verified = new Map(records.map((r) => [r.id, r]));
  for (const kind of ["lead_draft", "brief"] as const) {
    for (const node of nodes) {
      const l = node.locator;
      if (l.source !== kind) continue;
      const record = verified.get(l.id);
      if (
        !record ||
        record.review_id !== l.reviewId ||
        (l.receiptId && record.receipt_id !== l.receiptId)
      )
        continue;
      if (l.source === "lead_draft") {
        if (!allowed(ctx, "sales_lead_draft", l.id, "leads.view")) continue;
      } else if (
        !allowed(ctx, "sales_campaign_brief", l.id, "campaigns.view") ||
        record.draft_id !== l.draftId ||
        parents.get(l.draftId)?.reference !== node.parentReference
      )
        continue;
      parents.set(l.id, node);
    }
  }
  return parents;
}

async function project(
  ctx: RequestAuthorization,
  db: Queryable,
  day: BriefingDay,
  catalog: ClientSessionCatalog,
) {
  if (!catalog.complete) throw Error("Client session sources incomplete");
  const config = leadConfig();
  const owner = ctx.actor.profileId;
  const rows = new Map<string, Projection>();
  if (
    !config ||
    config.owner !== owner ||
    !can(ctx, "agents.run") ||
    ctx.actor.role !== "sales" ||
    !can(ctx, "leads.view") ||
    !can(ctx, "leads.create")
  )
    return rows;
  leadPermission(ctx);
  const binding = await leadConsent(owner, db, false);
  const campaigns = campaignBriefAllowed(ctx);
  const quotes = quotationEnabled(ctx) && can(ctx, "approvals.view");
  const nodes = [...catalog.nodes.values()];
  const parents = await authorizedParents(ctx, db, config, binding, nodes, campaigns);
  if (!parents.size) return rows;
  const leads = [...parents.values()]
    .filter((n) => n.locator.source === "lead_draft")
    .map((n) => n.locator.id);
  const briefs = [...parents.values()]
    .filter((n) => n.locator.source === "brief")
    .map((n) => n.locator.id);
  const reviews = campaigns
    ? await pendingReviews(db, config, binding, leads, quotes ? briefs : [])
    : [];
  const drafts = quotes && briefs.length ? await draftFacts(db, config, binding, briefs) : [];
  const pendingQuotes = reviews.filter((r) => r.kind === "quotation");
  const active = new Set(drafts.filter((q) => q.status !== "rejected").map((q) => q.brief_id));
  const prices =
    quotes && briefs.some((id) => !active.has(id)) ? await salesCatalog(ctx, db) : null;
  const hasTemplate = !!prices?.templates.some(
    (t) => quotationInput.shape.business_unit.safeParse(t.business_unit).success,
  );
  const managers = await privateReviewers(db, owner, [
    ...drafts.map((q) => ({
      ...q,
      scoped: q.reviewer_id === null || (!q.offer_reviewer_id && !!q.submission_receipt),
    })),
    ...pendingQuotes.map((r) => ({ id: r.id, brief_id: r.parent })),
  ]);
  // The browser recomputes the whole offer, including the displayed reviewer.
  const pendingManagers = new Set(pendingQuotes.flatMap((r) => managers.get(r.id) ?? []));
  const reviewerNames = new Map<string, string>();
  if (pendingManagers.size) {
    const profiles = await query<{ id: string; name: string }>(
      "select id,name from profiles where id=any($1::text[])",
      [[...pendingManagers]],
      db,
    );
    for (const profile of profiles) reviewerNames.set(profile.id, profile.name);
  }
  const byId = new Map(drafts.map((q) => [q.id, q]));
  const quoted = new Set(drafts.map((q) => q.brief_id));
  const pending = new Map<string, Review | null>();
  for (const r of reviews) {
    if (Date.parse(r.expires_at) > Date.parse(day.now))
      pending.set(r.parent, pending.has(r.parent) ? null : r);
  }

  function add(node: Node, stage: string, offer: Offer | null, draft?: Draft, assigned?: boolean) {
    const { reference, kind, title, date, locator, parentReference } = node;
    const work = { reference, kind, title, date, stage, next_owner: offer?.owner ?? "You" };
    const step = offer ? { ...offer, key: clientSessionStepKey(owner, reference, offer) } : null;
    rows.set(reference, {
      item: { work, locator, parentReference, actionReferences: [], step },
      draft,
      assigned,
    });
  }
  for (const node of nodes) {
    const loc = node.locator;
    if (loc.source === "lead_draft" || loc.source === "brief") {
      const lead = loc.source === "lead_draft";
      if (!parents.has(loc.id)) continue;
      const enabled = lead ? campaigns : quotes;
      if (!loc.receiptId) {
        add(
          node,
          "saved",
          question("Confirm the saved source", "Which saved record should I use?"),
        );
        continue;
      }
      if (
        !enabled ||
        (!lead && (active.has(loc.id) || (quoted.has(loc.id) && !pending.has(loc.id))))
      ) {
        add(
          node,
          "saved",
          question(
            "Saved " + (lead ? "private enquiry" : "campaign brief"),
            "Preparation is unavailable.",
          ),
        );
      } else if (pending.has(loc.id)) {
        const review = pending.get(loc.id);
        const step =
          review &&
          reviewOffer(
            review,
            loc.receiptId,
            config,
            binding,
            prices,
            managers.get(review.id),
            reviewerNames,
          );
        add(node, step ? "awaiting_browser" : "unavailable", step ?? null);
      } else {
        add(
          node,
          "saved",
          lead
            ? invitation("brief", loc.receiptId)
            : quotationInvitation(loc.receiptId, hasTemplate),
        );
      }
      continue;
    }
    const id =
      loc.source === "private_quotation"
        ? loc.id
        : loc.source === "quote"
          ? loc.privateQuoteId
          : null;
    if (!id || !node.parentReference) continue;
    const parent = catalog.nodes.get(node.parentReference)?.locator;
    const q = byId.get(id);
    if (
      !q?.verified ||
      !allowed(ctx, "sales_quotation_draft", id, "quotes.view") ||
      !allowed(ctx, "private_quotation", id, "approvals.view") ||
      parent?.source !== "brief" ||
      !parent.receiptId ||
      parent.id !== q.brief_id ||
      !Number.isFinite(q.total) ||
      q.total <= 0 ||
      !/^[A-Z]{3}$/.test(q.currency)
    )
      continue;
    const currentReviewer = managers.get(q.id);
    const assigned =
      !!currentReviewer &&
      (q.reviewer_id === currentReviewer ||
        (q.status === "draft" &&
          q.reviewer_id === null &&
          privateQuotationAssignedReviewer(q.id) === currentReviewer &&
          allowed(ctx, "private_quotation", id, "quotes.request_approval")));
    if (q.status !== "draft" && (!q.submitted_at || !q.reviewer_id)) continue;
    if (loc.source === "quote") {
      if (
        !officialEnabled() ||
        !loc.leadId ||
        !allowed(ctx, "lead", loc.leadId, "leads.view") ||
        !allowed(ctx, "quote", loc.id, "quotes.view") ||
        !assigned ||
        q.quote_id !== loc.id ||
        !q.conversion_receipt ||
        q.status !== "approved"
      )
        continue;
      const stage = await officialStage(ctx, db, node);
      if (stage) add(node, stage, officialOffer(stage), q, assigned);
    } else if (
      loc.source === "private_quotation" &&
      !q.quote_id &&
      q.review_id === loc.reviewId &&
      q.receipt_id === loc.receiptId
    ) {
      const stage =
        q.status === "approved"
          ? "approved_internally"
          : q.status === "rejected"
            ? "changes_requested"
            : q.status;
      const blocked = pending.has(parent.id) || active.has(parent.id);
      add(
        node,
        stage,
        draftOffer(q, assigned, config.origin, day.now, parent.receiptId, blocked, hasTemplate),
        q,
        assigned,
      );
    }
  }
  // A brief may have several rejected quotations. Only the verified,
  // unique head of its history can be an automatic continuation.
  for (const { item, draft } of rows.values()) {
    if (!draft?.unique_position || draft.position !== 1 || !item.parentReference) continue;
    const parent = rows.get(item.parentReference)?.item;
    if (
      parent?.locator.source !== "brief" ||
      parent.locator.id !== draft.brief_id ||
      parent.step?.call
    )
      continue;
    if (parent.step?.link) {
      // A revision review occupies the brief's pending slot. Only its
      // unique immediate predecessor may follow the validated preview.
      if (
        draft.status !== "rejected" ||
        parent.step.action !== "prepare_quotation_draft" ||
        !parent.step.expectation?.review_id
      )
        continue;
      item.step = parent.step;
      item.work.stage = "awaiting_browser";
      item.work.next_owner = parent.step.owner;
    }
    parent.currentQuotation = item.work.reference;
  }
  return rows;
}

export async function readPrivateSalesEvidence(
  ctx: RequestAuthorization,
  db: Queryable,
  day: BriefingDay,
  catalog: ClientSessionCatalog,
): Promise<ClientSessionEvidence[]> {
  return [...(await project(ctx, db, day, catalog)).values()].map((row) => row.item);
}

const unavailable: ClientSessionCheck = {
  outcome: "unavailable",
  notice: "This work is unavailable. Check your current access.",
};
const unverified: ClientSessionCheck = {
  outcome: "unverified",
  notice: "The requested save could not be verified.",
};

export async function verifyPrivateSalesStep(
  ctx: RequestAuthorization,
  db: Queryable,
  day: BriefingDay,
  work: ClientSessionWork,
  previousStep: ClientSessionStep,
  expected: ClientSessionExpectation,
  receipt?: string,
): Promise<ClientSessionCheck> {
  const review = expected.review_id;
  const pinned = previousStep.expectation;
  if (
    !review ||
    expected.version !== undefined ||
    pinned?.version !== undefined ||
    (pinned?.review_id && pinned.review_id !== review)
  )
    return unverified;
  const catalog = await loadClientSessionCatalog(ctx, db, day);
  const rows = await project(ctx, db, day, catalog);
  // A verified conversion retires the private node. Only the directory's
  // exact source alias may follow it to the new official reference.
  const candidates = [...rows.values()].filter(
    ({ item }) =>
      item.work.kind === work.kind &&
      (item.work.reference === work.reference ||
        (item.locator.source === "quote" &&
          catalog.nodes.get(item.work.reference)?.aliases.includes(work.reference))),
  );
  if (candidates.length !== 1) return unavailable;
  const source = candidates[0];
  const loc = source.item.locator;
  function proof(
    label: string,
    actual: string | null,
    resulting_stage: string,
    savedReference = source.item.work.reference,
  ): ClientSessionCheck {
    if (!actual || (receipt !== undefined && receipt !== actual)) return unverified;
    return {
      outcome: "verified",
      evidence: { label, receipt: actual, resulting_stage },
      ...(savedReference !== work.reference && { savedReference }),
    };
  }
  const action = previousStep.action;
  if (action === "lead_draft" || action === "prepare_lead_draft") {
    return loc.source === "lead_draft" && loc.reviewId === review
      ? proof("Private lead draft saved", loc.receiptId, "saved")
      : unverified;
  }
  const brief = action === "campaign_brief" || action === "prepare_campaign_brief";
  if (brief || action === "prepare_quotation_draft") {
    // A revision starts on the rejected quotation, with the original brief as parent.
    const revision =
      !brief && loc.source === "private_quotation" && source.draft?.status === "rejected"
        ? source.draft
        : null;
    const parent = revision ? rows.get(source.item.parentReference!)?.item : source.item;
    if (!parent) return unavailable;
    const selector = parent.locator;
    const target = brief ? "brief" : "private_quotation";
    const direct = selector.source === target;
    if (!direct) {
      if (selector.source !== (brief ? "lead_draft" : "brief")) return unverified;
      const call = previousStep.call;
      if (
        call &&
        (call.name !== (brief ? "prepare_campaign_brief" : "prepare_quotation_draft") ||
          call.arguments[brief ? "lead_receipt" : "campaign_receipt"] !== selector.receiptId)
      )
        return unverified;
    }
    const matches = [...rows.values()].filter(
      ({ item, draft }) =>
        (direct
          ? item.work.reference === parent.work.reference
          : item.parentReference === parent.work.reference) &&
        (brief
          ? item.locator.source === "brief" && item.locator.reviewId === review
          : draft?.review_id === review),
    );
    if (matches.length > 1) return unavailable;
    const match = matches[0];
    if (!match) return unverified;
    // A shared brief alone cannot bind a revision. The exact saved review
    // must immediately follow this rejection in the complete private history.
    if (
      revision &&
      (!revision.unique_position ||
        !match.draft?.unique_position ||
        match.draft.position + 1 !== revision.position)
    )
      return unverified;
    const saved = match.item.locator;
    if (brief && saved.source === "brief")
      return proof("Campaign brief saved", saved.receiptId, "saved", match.item.work.reference);
    if (!match.draft || (match.draft.status !== "draft" && !match.assigned)) return unavailable;
    return proof(
      "Private quotation saved",
      match.draft.receipt_id,
      match.item.work.stage,
      match.item.work.reference,
    );
  }
  const q = source.draft;
  if (!q || q.review_id !== review || !pinned?.review_id) return unverified;
  if (action === "quotation_submission" && work.stage === "draft") {
    if (q.status === "draft" || !q.submitted_at || !q.reviewer_id || !source.assigned)
      return unverified;
    return proof(
      "Submitted for manager review",
      q.submission_receipt ?? q.receipt_id,
      source.item.work.stage,
    );
  }
  if (action === "quotation_pdf" && work.stage === "approved_internally") {
    if (loc.source !== "quote" || !q.conversion_receipt || q.quote_id !== loc.id)
      return unavailable;
    return proof(
      "Converted to an official quotation",
      q.conversion_receipt,
      source.item.work.stage,
    );
  }
  if (
    (action === "waiting" || action === "quotation_decision") &&
    work.stage === "pending_manager" &&
    source.assigned &&
    q.decision_receipt
  )
    return proof("Manager decision recorded", q.decision_receipt, source.item.work.stage);
  return unverified;
}
