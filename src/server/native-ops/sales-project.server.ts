import { z } from "zod";

import { AdminError } from "@/lib/admin/errors";
import { evaluateAuthorization } from "@/lib/admin/policy";
import type { Capability } from "@/lib/admin/types";
import { localDay } from "@/lib/sales-briefing";
import { pageWindow } from "@/lib/pagination";
import type {
  AssignedQuotationReview,
  SalesProjectAction,
  SalesProjectEvent,
  SalesProjectList,
  SalesProjectStage,
  SalesProjectView,
} from "@/lib/sales-project";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import {
  officialEnabled,
  privateReviewer,
  privateReviewers,
  quotationReviewContextCurrent,
  quotationEnabled,
  saved,
} from "@/server/commands/quotation-draft.server";
import { verifiedBriefSql } from "@/server/commands/campaign-brief.server";
import { draftAccess } from "@/server/commands/lead-draft.server";
import { privateQuotationAssignedReviewer } from "@/server/commands/private-quotation-reviewer.server";
import { query, queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { readProjectCommercial } from "./sales-project-commercial.server";

const decisionScope = "sales.quotation.decision";
const fallbackTimeZone = "Asia/Singapore";
export const LIST_PAGE_SIZE = 25;

function unavailable(): never {
  throw new AdminError("FORBIDDEN", "Sales project unavailable");
}

type Access = Awaited<ReturnType<typeof draftAccess>>;

type BriefRecord = {
  id: string;
  draft_id: string;
  receipt_id: string;
  hash: string;
  created_at: string;
  company_name: string;
  brief: unknown;
};

type DraftRecord = {
  id: string;
  brief_id: string;
  review_id: string;
  receipt_id: string;
  offer: unknown;
  reviewer_id: string | null;
  status: "draft" | "pending_manager" | "approved" | "rejected";
  created_at: string;
  submitted_at: string | null;
  decision_at: string | null;
  decision_receipt: string | null;
  notes: string | null;
  submission_receipt: string | null;
  digest: string;
  reviewer_name: string | null;
};

type OfferSummary = {
  company: string;
  title: string;
  currency: string;
  total: number;
  business_unit: string | null;
  reviewer_id: string | null;
  reviewer: string | null;
};

type DraftView = {
  row: DraftRecord;
  offer: OfferSummary;
};

type ReviewRecord = {
  id: string;
  brief_id: string;
  state: "pending" | "cancelled" | "superseded" | "saved";
  sealed: string | null;
  created_at: string;
  expires_at: string;
  has_sealed: boolean;
  expired: boolean;
};

type BriefView = {
  title: string;
  objective: string;
  deliverables: string;
  timeline: string;
  budget: string;
  kpis: string;
  next_step: string;
};

const offerSchema = z
  .object({
    company: z.string().catch("Private quotation"),
    title: z.string().catch("Quotation draft"),
    currency: z.string().regex(/^[A-Z]{3}$/),
    total: z.number().finite().nonnegative(),
    business_unit: z.string().nullable().optional(),
    reviewer_id: z.string().nullable().optional(),
    reviewer: z.string().nullable().optional(),
  })
  .passthrough();

const briefSchema = z
  .object({
    title: z.string().catch("Campaign brief"),
    objective: z.string().catch(""),
    deliverables: z.string().catch(""),
    timeline: z.string().catch(""),
    budget: z.string().catch(""),
    kpis: z.string().catch(""),
    next_step: z.string().catch(""),
  })
  .passthrough();

function parseOffer(value: unknown): OfferSummary | null {
  const parsed = offerSchema.safeParse(value);
  if (!parsed.success) return null;
  return {
    company: parsed.data.company,
    title: parsed.data.title,
    currency: parsed.data.currency,
    total: parsed.data.total,
    business_unit: parsed.data.business_unit ?? null,
    reviewer_id: parsed.data.reviewer_id ?? null,
    reviewer: parsed.data.reviewer ?? null,
  };
}

function parseBrief(value: unknown): BriefView | null {
  const parsed = briefSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

async function snapshot<T>(read: (db: Queryable) => Promise<T>): Promise<T> {
  return transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read, read only");
    return read(db);
  });
}

async function snapshotTime(db: Queryable, timeZone: string | null | undefined) {
  const row = await queryOne<{ at: string }>("select now() at", [], db);
  if (!row) unavailable();
  let timezone = timeZone || fallbackTimeZone;
  let local_date: string;
  try {
    local_date = localDay(row.at, timezone);
  } catch {
    timezone = fallbackTimeZone;
    local_date = localDay(row.at, timezone);
  }
  return { as_of: row.at, local_date, timezone };
}

async function accessForProject(owner: string, db: Queryable): Promise<Access> {
  const a = await draftAccess(owner, db, "none");
  if (!quotationEnabled(a.auth)) unavailable();
  return a;
}

function canReach(
  auth: RequestAuthorization,
  resourceType: string,
  resourceId: string,
  capability: Capability,
) {
  return [capability, "agents.run" as const].every(
    (required) =>
      evaluateAuthorization({
        actor: auth.actor,
        overrides: auth.overrides,
        now: auth.now,
        capability: required,
        target: {
          resourceType,
          resourceId,
          ownerProfileId: auth.actor.profileId,
        },
      }).allowed,
  );
}

function baseParams(a: Access) {
  return [a.c.owner, a.c.client, a.binding, decisionScope, a.savedBindings];
}

async function readBriefs(
  db: Queryable,
  a: Access,
  briefId?: string,
): Promise<Array<BriefRecord & { view: BriefView }>> {
  const params: unknown[] = baseParams(a);
  const filter = briefId ? " and v.id=$6::uuid" : "";
  if (briefId) params.push(briefId);
  const rows = await query<BriefRecord>(
    `with verified as (${verifiedBriefSql})
     select v.id,v.draft_id,v.receipt_id,v.hash,cb.created_at,cb.brief,d.company_name
     from verified v
     join sales_campaign_briefs cb on cb.id=v.id and cb.owner_id=$1
     join sales_lead_drafts d on d.id=v.draft_id and d.owner_id=$1
     /* verifiedBriefSql binds saved lead-consent digests at $5; keep its $4 slot referenced. */
     where cb.owner_id=$1 and $4::text is not null${filter}
     order by cb.created_at desc,cb.id`,
    params,
    db,
  );
  const result: Array<BriefRecord & { view: BriefView }> = [];
  for (const row of rows) {
    if (
      !canReach(a.auth, "sales_lead_draft", row.draft_id, "leads.view") ||
      !canReach(a.auth, "sales_campaign_brief", row.id, "campaigns.view")
    )
      continue;
    const view = parseBrief(row.brief);
    if (view) result.push({ ...row, view });
  }
  return result;
}

async function readDrafts(db: Queryable, a: Access, briefId?: string) {
  const params: unknown[] = baseParams(a);
  const filter = briefId ? " and d.brief_id=$6::uuid" : "";
  if (briefId) params.push(briefId);
  const rows = await query<DraftRecord>(
    `with briefs as (${verifiedBriefSql}), drafts as (${saved})
     select d.*,p.name reviewer_name
     from drafts d
     join briefs b on b.id=d.brief_id
       and b.receipt_id::text=d.offer->>'campaign_receipt'
       and b.hash=d.offer->>'source_hash'
       and b.company_name=d.offer->>'company'
     left join profiles p on p.id=d.reviewer_id
     left join command_receipts dr on d.decision_receipt is not null
       and dr.id=d.decision_receipt and dr.actor_id=d.reviewer_id and dr.scope=$4
       and dr.idempotency_key=d.id::text and dr.result->>'digest'=d.digest
       and dr.result->>'status'=d.status
     where (d.decision_receipt is null or dr.id is not null)${filter}
     order by (d.status<>'rejected') desc,d.created_at desc,d.id`,
    params,
    db,
  );
  const result: DraftView[] = [];
  for (const row of rows) {
    if (
      !canReach(a.auth, "sales_quotation_draft", row.id, "quotes.view") ||
      !canReach(a.auth, "private_quotation", row.id, "approvals.view")
    )
      continue;
    const offer = parseOffer(row.offer);
    if (offer) result.push({ row, offer });
  }
  return result;
}

async function readReview(db: Queryable, a: Access, briefId: string) {
  return queryOne<ReviewRecord>(
    `select id,brief_id,state,sealed,created_at,expires_at,
       (sealed is not null) has_sealed,(expires_at<=clock_timestamp()) expired
     from sales_quotation_reviews
     where owner_id=$1 and brief_id=$2 and client_digest=$3 and consent_digest=$4
     order by created_at desc,id desc limit 1`,
    [a.c.owner, briefId, a.c.client, a.binding],
    db,
  );
}

async function storedDraftBriefs(db: Queryable, owner: string, briefIds: string[]) {
  if (!briefIds.length) return new Set<string>();
  const rows = await query<{ brief_id: string }>(
    "select distinct brief_id from sales_quotation_drafts where owner_id=$1 and brief_id=any($2::uuid[])",
    [owner, briefIds],
    db,
  );
  return new Set(rows.map((row) => row.brief_id));
}

async function readReviews(db: Queryable, a: Access) {
  const rows = await query<ReviewRecord>(
    `select distinct on (brief_id) id,brief_id,state,sealed,created_at,expires_at,
       (sealed is not null) has_sealed,(expires_at<=clock_timestamp()) expired
     from sales_quotation_reviews
     where owner_id=$1 and client_digest=$2 and consent_digest=$3
     order by brief_id,created_at desc,id desc`,
    [a.c.owner, a.c.client, a.binding],
    db,
  );
  return new Map(rows.map((row) => [row.brief_id, row]));
}

async function currentReviewer(db: Queryable, owner: string, draft: DraftView) {
  let scoped = false;
  if (!draft.offer.reviewer_id) {
    if (draft.row.submission_receipt) scoped = true;
    else if (draft.row.status === "draft" && privateQuotationAssignedReviewer(draft.row.id))
      scoped = true;
    else return null;
  }
  const assigned = await privateReviewer(
    db,
    owner,
    draft.row.brief_id,
    draft.row.id,
    false,
    scoped,
  );
  if (!assigned) return null;
  if (draft.offer.reviewer_id && assigned.id !== draft.offer.reviewer_id) return null;
  if (draft.row.reviewer_id && assigned.id !== draft.row.reviewer_id) return null;
  return assigned;
}

function isCurrentReview(review: ReviewRecord | null, currentDraft: DraftView | undefined) {
  return (
    review?.state === "pending" &&
    (!currentDraft ||
      (currentDraft.row.status === "rejected" &&
        Date.parse(review.created_at) > Date.parse(currentDraft.row.created_at)))
  );
}

async function refreshContextCurrent(
  db: Queryable,
  a: Access,
  brief: BriefRecord,
  review: ReviewRecord,
) {
  if (!review.sealed) return false;
  return quotationReviewContextCurrent(db, a.c.owner, brief.id, review.id, review.sealed);
}

function draftTimeline(brief: BriefRecord, drafts: readonly DraftView[]) {
  const events: SalesProjectEvent[] = [
    {
      id: "brief:" + brief.id,
      kind: "brief_saved",
      label: "Campaign brief saved",
      at: brief.created_at,
      receipt: brief.receipt_id,
    },
  ];
  const chronological = [...drafts].sort(
    (a, b) =>
      Date.parse(a.row.created_at) - Date.parse(b.row.created_at) ||
      a.row.id.localeCompare(b.row.id),
  );
  chronological.forEach((draft, index) => {
    const attempt = chronological.length > 1 ? " · draft " + (index + 1) : "";
    events.push({
      id: "draft:" + draft.row.id,
      kind: "draft_saved",
      label: "Quotation draft saved" + attempt,
      at: draft.row.created_at,
      receipt: draft.row.receipt_id,
    });
    if (draft.row.submitted_at) {
      events.push({
        id: draft.row.submission_receipt ?? "submitted:" + draft.row.id,
        kind: "submitted",
        label: "Submitted for manager approval",
        at: draft.row.submitted_at,
        receipt: draft.row.submission_receipt,
        ...(draft.row.submission_receipt
          ? {}
          : { detail: "No separate submission receipt was issued for this older review." }),
      });
    }
    if (draft.row.decision_at && draft.row.decision_receipt) {
      const approved = draft.row.status === "approved";
      events.push({
        id: draft.row.decision_receipt,
        kind: approved ? "approved" : "rejected",
        label: approved ? "Approved by manager" : "Changes requested",
        at: draft.row.decision_at,
        receipt: draft.row.decision_receipt,
        ...(draft.row.notes ? { detail: draft.row.notes } : {}),
      });
    }
  });
  return events;
}

function lastReceipt(events: readonly SalesProjectEvent[]) {
  let last = null;
  for (const event of events) {
    if (event.receipt) last = { label: event.label, receipt: event.receipt, at: event.at };
  }
  return last;
}

type PrivateStage = Exclude<
  SalesProjectStage,
  | "conversion_required"
  | "issuance_required"
  | "acceptance_required"
  | "accounting_review"
  | "ready_for_accounting"
  | "accounting_accepted"
  | "quotation_expired"
  | "reconciliation_required"
>;

function labelForStage(stage: PrivateStage) {
  switch (stage) {
    case "brief_only":
      return "Campaign brief saved";
    case "review_ready":
      return "Quotation review ready";
    case "review_expired":
      return "Quotation review expired";
    case "draft":
      return "Draft saved";
    case "pending_manager":
      return "Submitted for approval";
    case "approved":
      return "Approved by manager";
    case "rejected":
      return "Changes requested";
  }
}

async function projectView(
  db: Queryable,
  a: Access,
  brief: BriefRecord & { view: BriefView },
  drafts: readonly DraftView[],
  review: ReviewRecord | null,
  calendar: { as_of: string; local_date: string; timezone: string },
  unverified = false,
): Promise<SalesProjectView> {
  const currentDraft = drafts.find((draft) => draft.row.status !== "rejected") ?? drafts[0];
  const refreshable = review && isCurrentReview(review, currentDraft) ? review : null;
  const timeline = draftTimeline(brief, drafts);
  let stage: PrivateStage = "brief_only";
  let nextOwner = "You";
  let nextStep = "Ask Sasha to prepare a quotation draft for this campaign brief.";
  let waiting = false;
  let attention = false;
  let primaryAction: SalesProjectAction | null = null;
  let amount: SalesProjectView["amount"] = null;
  let reviewer: string | null = null;
  let managerNotes: string | null = null;

  if (refreshable) {
    if (refreshable.expired) {
      stage = "review_expired";
      attention = true;
      const canRefresh =
        refreshable.has_sealed && (await refreshContextCurrent(db, a, brief, refreshable));
      nextStep = canRefresh
        ? "Prepare a fresh review of the same quotation. Check its current total, scope and reviewer before saving."
        : "The prepared review expired or no longer matches the current brief or reviewer. Ask Sasha to prepare a fresh quotation review.";
      if (canRefresh)
        primaryAction = { kind: "refresh_review", label: "Prepare fresh quotation review" };
    } else {
      stage = "review_ready";
      nextStep =
        "Review the prepared quotation in your signed-in browser before saving the private draft.";
      primaryAction = {
        kind: "open_review",
        label: "Review quotation draft",
        url: a.c.origin + "/api/quotation-review?id=" + refreshable.id,
      };
    }
  } else if (!currentDraft) {
    stage = "brief_only";
    if (unverified) {
      attention = true;
      nextStep =
        "Saved quotation evidence could not be verified. Do not prepare a new quotation until the record is checked.";
    }
  } else {
    const draft = currentDraft;
    amount = { currency: draft.offer.currency, value: draft.offer.total };
    managerNotes = draft.row.notes;
    reviewer = draft.row.reviewer_name ?? draft.offer.reviewer ?? null;
    if (draft.row.status === "draft") {
      const assigned = await currentReviewer(db, a.c.owner, draft);
      stage = "draft";
      reviewer = assigned?.name ?? reviewer;
      if (assigned) {
        nextStep =
          "Review the draft and submit it to " +
          (assigned.name || "the assigned manager") +
          " for approval.";
        primaryAction = {
          kind: "open_review",
          label: "Review and submit for approval",
          url: a.c.origin + "/api/quotation-review?id=" + draft.row.review_id,
        };
      } else {
        attention = true;
        nextStep =
          "A verified manager reviewer is unavailable. Ask an administrator to check the assignment before submitting.";
      }
    } else if (draft.row.status === "pending_manager") {
      const assigned = await currentReviewer(db, a.c.owner, draft);
      stage = "pending_manager";
      waiting = true;
      if (assigned) {
        nextOwner = assigned.name || "Assigned manager";
        reviewer = nextOwner;
        nextStep =
          "Waiting for " +
          nextOwner +
          " to approve in their own signed-in browser. This page checks automatically for the recorded decision.";
      } else {
        attention = true;
        nextOwner = "Administrator";
        nextStep =
          "The assigned manager could not be verified, so no decision can be recorded yet. Ask an administrator to check the reviewer assignment.";
      }
    } else if (draft.row.status === "approved") {
      stage = "approved";
      nextStep =
        "Internal approval is recorded. Continue with the official quotation from the Sales action centre.";
    } else {
      stage = "rejected";
      nextStep = "Review the manager’s notes and ask Sasha to prepare a revised quotation.";
    }
  }

  const projection =
    stage === "approved" &&
    currentDraft &&
    process.env.CLIENTOPS_SALES_PROJECT_HANDOFF === "true" &&
    officialEnabled()
      ? await readProjectCommercial(db, a.auth, {
          draftId: currentDraft.row.id,
          origin: a.c.origin,
        })
      : null;
  const { events, ...commercial } = projection ?? { events: [] };
  timeline.push(...events);
  timeline.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));

  return {
    read_only: true,
    ...calendar,
    project: {
      id: brief.id,
      company: brief.company_name,
      title: brief.view.title,
      created_at: brief.created_at,
    },
    brief: {
      objective: brief.view.objective,
      deliverables: brief.view.deliverables,
      timeline: brief.view.timeline,
      budget: brief.view.budget,
      kpis: brief.view.kpis,
      next_step: brief.view.next_step,
    },
    stage,
    stage_label: labelForStage(stage),
    ...(unverified && !currentDraft ? { stage_label: "Quotation evidence needs review" } : {}),
    next_owner: nextOwner,
    next_step: nextStep,
    waiting,
    attention,
    amount,
    reviewer,
    manager_notes: managerNotes,
    last_receipt: lastReceipt(timeline),
    timeline,
    primary_action: primaryAction,
    ...commercial,
    ...(projection?.stage === "conversion_required" && { amount }),
  };
}

export async function getSalesProject(
  ctx: RequestAuthorization,
  rawId: string,
): Promise<SalesProjectView> {
  const id = z.uuid().parse(rawId);
  if (
    ctx.actor.role !== "sales" ||
    ctx.actor.status !== "active" ||
    ctx.session.profile.id !== ctx.actor.profileId
  )
    unavailable();
  return snapshot(async (db) => {
    const a = await accessForProject(ctx.actor.profileId, db);
    const brief = (await readBriefs(db, a, id))[0];
    if (!brief) unavailable();
    const drafts = await readDrafts(db, a, id);
    const review = await readReview(db, a, id);
    const stored = drafts.length ? false : (await storedDraftBriefs(db, a.c.owner, [id])).has(id);
    return projectView(
      db,
      a,
      brief,
      drafts,
      review,
      await snapshotTime(db, a.auth.session.profile.timezone),
      stored,
    );
  });
}

export async function listSalesProjects(
  ctx: RequestAuthorization,
  requestedPage = 1,
): Promise<SalesProjectList> {
  if (
    ctx.actor.role !== "sales" ||
    ctx.actor.status !== "active" ||
    ctx.session.profile.id !== ctx.actor.profileId
  )
    unavailable();
  return snapshot(async (db) => {
    const a = await accessForProject(ctx.actor.profileId, db);
    const briefs = await readBriefs(db, a);
    const drafts = await readDrafts(db, a);
    const reviews = await readReviews(db, a);
    const calendar = await snapshotTime(db, a.auth.session.profile.timezone);
    const stored = await storedDraftBriefs(
      db,
      a.c.owner,
      briefs.map((brief) => brief.id),
    );
    const draftsByBrief = new Map<string, DraftView[]>();
    for (const draft of drafts) {
      const entries = draftsByBrief.get(draft.row.brief_id) ?? [];
      entries.push(draft);
      draftsByBrief.set(draft.row.brief_id, entries);
    }
    const items = briefs.map((brief) => {
      const briefDrafts = draftsByBrief.get(brief.id) ?? [];
      const unverified = !briefDrafts.length && stored.has(brief.id);
      const current =
        briefDrafts.find((draft) => draft.row.status !== "rejected") ?? briefDrafts[0];
      const review = reviews.get(brief.id) ?? null;
      let stage: PrivateStage = "brief_only";
      if (isCurrentReview(review, current))
        stage = review?.expired ? "review_expired" : "review_ready";
      else if (current) stage = current.row.status;
      const latest = Math.max(
        Date.parse(brief.created_at),
        ...briefDrafts.map((draft) =>
          Date.parse(draft.row.decision_at ?? draft.row.submitted_at ?? draft.row.created_at),
        ),
        review ? Date.parse(review.created_at) : 0,
      );
      return {
        id: brief.id,
        company: brief.company_name,
        title: brief.view.title,
        stage,
        stage_label: unverified ? "Quotation evidence needs review" : labelForStage(stage),
        next_owner: stage === "pending_manager" ? "Assigned manager" : "You",
        updated_at: new Date(latest).toISOString(),
        amount: current ? { currency: current.offer.currency, value: current.offer.total } : null,
      };
    });
    items.sort(
      (a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || a.id.localeCompare(b.id),
    );
    const window = pageWindow(items.length, requestedPage, LIST_PAGE_SIZE);
    return {
      read_only: true,
      ...calendar,
      items: items.slice(window.start, window.end),
      total: items.length,
      page: window.page,
      page_size: LIST_PAGE_SIZE,
      has_more: window.hasMore,
    };
  });
}

export async function listAssignedQuotationReviews(
  owner: string,
  actor: string,
  pilot?: string,
  pages: { pendingPage?: number; decidedPage?: number } = {},
): Promise<{
  read_only: true;
  as_of: string;
  local_date: string;
  timezone: string;
  pending: AssignedQuotationReview[];
  decided: AssignedQuotationReview[];
  pending_total: number;
  decided_total: number;
  pending_page: number;
  pending_page_size: number;
  pending_has_more: boolean;
  decided_page: number;
  decided_page_size: number;
  decided_has_more: boolean;
}> {
  if (actor === owner) unavailable();
  return snapshot(async (db) => {
    const a = await accessForProject(owner, db);
    const profile = await queryOne<{ role: string; status: string; timezone: string | null }>(
      "select role,status,timezone from profiles where id=$1",
      [actor],
      db,
    );
    if (!profile || profile.role !== "manager" || profile.status !== "active") unavailable();
    const rows = await readDrafts(db, a);
    const calendar = await snapshotTime(db, profile.timezone);
    const pending: AssignedQuotationReview[] = [];
    const decided: AssignedQuotationReview[] = [];
    const candidates = rows.filter(
      (draft) => draft.row.reviewer_id === actor && draft.row.status !== "draft",
    );
    const reviewers = await privateReviewers(
      db,
      owner,
      candidates.map((draft) => ({
        id: draft.row.id,
        brief_id: draft.row.brief_id,
        scoped: !draft.offer.reviewer_id && !!draft.row.submission_receipt,
      })),
      pilot,
    );
    for (const draft of candidates) {
      if (reviewers.get(draft.row.id) !== actor) continue;
      if (draft.row.status === "draft") continue;
      const item: AssignedQuotationReview = {
        id: draft.row.id,
        company: draft.offer.company,
        title: draft.offer.title,
        currency: draft.offer.currency,
        total: draft.offer.total,
        business_unit: draft.offer.business_unit,
        status: draft.row.status,
        submitted_at: draft.row.submitted_at,
        submission_receipt: draft.row.submission_receipt,
        decision_at: draft.row.decision_at,
        decision_receipt: draft.row.decision_receipt,
        notes: draft.row.notes,
        review_url: a.c.origin + "/api/quotation-approval?id=" + draft.row.id,
      };
      if (draft.row.status === "pending_manager") pending.push(item);
      else decided.push(item);
    }
    pending.sort(
      (left, right) =>
        Date.parse(left.submitted_at ?? "") - Date.parse(right.submitted_at ?? "") ||
        left.company.localeCompare(right.company) ||
        left.id.localeCompare(right.id),
    );
    decided.sort(
      (left, right) =>
        Date.parse(right.decision_at ?? "") - Date.parse(left.decision_at ?? "") ||
        left.company.localeCompare(right.company) ||
        left.id.localeCompare(right.id),
    );
    const pendingWindow = pageWindow(pending.length, pages.pendingPage, LIST_PAGE_SIZE);
    const decidedWindow = pageWindow(decided.length, pages.decidedPage, LIST_PAGE_SIZE);
    return {
      read_only: true,
      ...calendar,
      pending: pending.slice(pendingWindow.start, pendingWindow.end),
      decided: decided.slice(decidedWindow.start, decidedWindow.end),
      pending_total: pending.length,
      decided_total: decided.length,
      pending_page: pendingWindow.page,
      pending_page_size: LIST_PAGE_SIZE,
      pending_has_more: pendingWindow.hasMore,
      decided_page: decidedWindow.page,
      decided_page_size: LIST_PAGE_SIZE,
      decided_has_more: decidedWindow.hasMore,
    };
  });
}
