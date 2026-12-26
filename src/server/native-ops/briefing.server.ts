import { AdminError } from "@/lib/admin/errors";
import { nativeCutover } from "@/lib/native-cutover";
import {
  briefingDay,
  briefingInput,
  rankBriefing,
  salesActionBriefingInput,
  type SalesActionBriefingRequest,
  salesGuideInput,
  type SalesGuideRequest,
  type BriefingDay,
  serializeBriefingSignal,
  type Signal,
} from "@/lib/sales-briefing";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { guard } from "./repository.server";
import {
  tasks,
  actionTasks,
  leads,
  consultations,
  replies,
  expiringQuotes,
} from "./briefing-inbox.server";
import {
  actionRenewals,
  commercial,
  commercialWithGuidedApproval,
  renewals,
} from "./briefing-sales.server";
import { proposalChoices } from "./briefing-proposals.server";
import { refFor, type Reader } from "./briefing-access.server";
import {
  draftSignals,
  dealFollowUp,
  guidedDecisions,
  guidedRevisions,
  briefingQuotes,
} from "./briefing-deals.server";
import {
  projectAndRankSalesActions,
  type ActionCandidate,
  type SalesAction,
  type SalesActionPage,
} from "@/lib/sales-actions";
import { can, canPreview } from "./access.server";
import { campaignPilotEnabled, pilotCampaignJoins } from "@/server/repositories/campaign-sessions";
import { leadConfig, leadConsent, leadPermission } from "@/server/mcp/lead-draft-access.server";
import {
  selectGuideTurn,
  type GuideRow,
  type GuideState,
  type GuideTurn,
} from "./sales-guide.server";
import { openGuide, sealGuide, type GuideBinding } from "./sales-guide-continuation.server";
import { catalogActionCandidates } from "./sales-action-catalog.server";
import { salesFollowUps } from "./sales-followups.server";
import { salesCallLogEnabled } from "@/lib/sales-call-log";
import {
  attachGuidedApprovalDecisionEvidence,
  attachGuidedRevisionEvidence,
  briefingApprovalLoader,
} from "./guided-approval-signals.server";
const readers = {
  tasks,
  commercial,
  drafts: draftSignals,
  guidedDecisions,
  guidedRevisions,
  consultations,
  replies,
  leads,
  expiringQuotes,
  renewals,
};
type BriefingReaders = Partial<Record<keyof typeof readers, Reader>>;
const quoteReferenceStages = ["routing", "review", "revision", "decision", "handoff"] as const;
function matchesBriefingReference(owner: string, key: string, reference: string) {
  if (refFor(owner, key) === reference) return true;
  const match = /^quote:(.+):(routing|review|revision|decision|handoff)$/.exec(key);
  if (!match) return false;
  return quoteReferenceStages.some(
    (stage) => refFor(owner, "quote:" + match[1] + ":" + stage) === reference,
  );
}
function rowsForReference(rows: Signal[], owner: string, reference: string | undefined) {
  if (!reference) return rows;
  const exact = rows.filter((row) => refFor(owner, row.key) === reference);
  if (exact.length) return exact;
  const family = rows.filter((row) => matchesBriefingReference(owner, row.key, reference));
  return family.length ? [family[0]] : [];
}

/** One approval loader per request, shared across the quotation readers. */
export function guidedBriefingReaders(): BriefingReaders {
  const approvals = briefingApprovalLoader();
  return {
    commercial: commercialWithGuidedApproval(approvals),
    guidedDecisions: async (auth, day, db, snapshot) =>
      attachGuidedApprovalDecisionEvidence(
        db,
        auth.actor.profileId,
        await guidedDecisions(auth, day, db, snapshot),
        approvals,
      ),
    guidedRevisions: async (auth, day, db, snapshot) =>
      attachGuidedRevisionEvidence(
        db,
        auth.actor.profileId,
        await guidedRevisions(auth, day, db, snapshot),
        approvals,
      ),
  };
}

export function salesActionCentreEnabled(): boolean {
  return nativeCutover() && process.env.CLIENTOPS_SALES_ACTIONS === "true";
}

export function canUseSalesActionCentre(ctx: RequestAuthorization): boolean {
  return (
    salesActionCentreEnabled() &&
    ctx.actor.role === "sales" &&
    ctx.actor.status === "active" &&
    ctx.actor.profileId === ctx.session.profile.id &&
    can(ctx, "agents.view") &&
    can(ctx, "agents.run")
  );
}

function withBriefingSnapshot<T>(
  ctx: RequestAuthorization,
  read: (day: BriefingDay, db: Queryable) => Promise<T>,
): Promise<T> {
  guard(ctx, "agents.run");
  const actor = ctx.actor.profileId;
  if (actor !== ctx.session.profile.id) throw new AdminError("FORBIDDEN", "Briefing unavailable");
  return transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read, read only");
    const profile = await queryOne<{ timezone: string | null; at: string }>(
      "select timezone,now() as at from profiles where id=$1 and status='active' and role=$2",
      [actor, ctx.actor.role],
      db,
    );
    if (!profile) throw new AdminError("FORBIDDEN", "Briefing unavailable");
    const now = new Date(profile.at).toISOString();
    return read({ now, ...briefingDay(now, profile.timezone) }, db);
  });
}

function referenceNotice(reference: string | undefined, total: number, unavailable: string[]) {
  if (!reference || total) return {};
  return {
    notice: unavailable.length
      ? "Could not verify this item. Refresh your briefing."
      : "This item is no longer available. Refresh your briefing.",
  };
}

export async function getBriefing(
  ctx: RequestAuthorization,
  raw: unknown,
  overrides: BriefingReaders = {},
) {
  const input = briefingInput.parse(raw);
  if (!nativeCutover() || (input.view && !dealFollowUp()))
    throw new AdminError("FORBIDDEN", "Briefing unavailable");
  const actor = ctx.actor.profileId;
  return withBriefingSnapshot(ctx, async (day, db) => {
    const { candidates, unavailable } = await readCurrentSignals(
      ctx,
      day,
      db,
      overrides,
      input.view,
    );
    const all = rankBriefing(candidates);
    const rows = rowsForReference(all, actor, input.reference);
    const start = (input.page - 1) * 5;
    return {
      read_only: true as const,
      as_of: day.now,
      local_date: day.date,
      timezone: day.zone,
      partial: unavailable.length > 0,
      unavailable_sources: unavailable,
      total: rows.length,
      page: input.page,
      next_page: start + 5 < rows.length ? input.page + 1 : null,
      items: rows
        .slice(start, start + 5)
        .map((row) => serializeBriefingSignal(row, refFor(actor, row.key))),
      ...referenceNotice(input.reference, rows.length, unavailable),
    };
  });
}

export async function readRankedSalesActions(
  ctx: RequestAuthorization,
  day: BriefingDay,
  db: Queryable,
) {
  const owner = ctx.actor.profileId;
  const callPilot = salesCallLogEnabled() && leadConfig()?.owner === owner;
  const { candidates, unavailable, snapshot } = await readCurrentSignals(
    ctx,
    day,
    db,
    {
      ...guidedBriefingReaders(),
      tasks: actionTasks,
      proposalChoices,
      ...(callPilot ? { leads: async () => [], renewals: actionRenewals, salesFollowUps } : {}),
    },
    undefined,
    true,
  );
  const sources = new Map<ActionCandidate, Signal>();
  const actions = catalogActionCandidates(ctx, day, candidates, refFor, sources);
  const familyKeys = new Map<string, string>();
  for (const action of actions) {
    // Proposals share the draft family for ranking but use the opportunity for lookup.
    if (!action.family || action.kind === "proposal") continue;
    // Reuse the existing owner-scoped quotation routing reference across stages.
    const key = "quote:" + action.family + ":routing";
    action.reference = refFor(owner, key);
    familyKeys.set(action.reference, key);
  }
  // Family references are shared across versions. Preserve the winning source
  // by object identity, separately from every public action projection.
  const winners = new Map<string, Signal>();
  const ranked = projectAndRankSalesActions(
    actions,
    { as_of: day.now, timezone: day.zone },
    (candidate) => winners.set(candidate.reference, sources.get(candidate)!),
  );
  return { ranked, familyKeys, unavailable, winners, snapshot };
}

export async function getSalesActionCentre(
  ctx: RequestAuthorization,
  raw: SalesActionBriefingRequest,
): Promise<SalesActionPage> {
  const input = salesActionBriefingInput.parse(raw);
  if (!canUseSalesActionCentre(ctx)) throw new AdminError("FORBIDDEN", "Sales actions unavailable");
  const owner = ctx.actor.profileId;

  return withBriefingSnapshot(ctx, async (day, db) => {
    const { ranked, familyKeys, unavailable } = await readRankedSalesActions(ctx, day, db);
    const reference = input.reference;
    const rows = reference
      ? ranked.filter((item) => {
          if (item.reference === reference) return true;
          const family = familyKeys.get(item.reference);
          return family !== undefined && matchesBriefingReference(owner, family, reference);
        })
      : ranked;
    const page = reference ? 1 : input.page;
    const start = (page - 1) * 5;
    return {
      read_only: true,
      as_of: day.now,
      local_date: day.date,
      timezone: day.zone,
      partial: unavailable.length > 0,
      unavailable_sources: unavailable,
      total: rows.length,
      page,
      next_page: start + 5 < rows.length ? page + 1 : null,
      items: rows.slice(start, start + 5),
      ...(salesCallLogEnabled() && leadConfig()?.owner === owner && can(ctx, "tasks.create")
        ? { call_logging: true }
        : {}),
      ...referenceNotice(reference, rows.length, unavailable),
    };
  });
}

export type SalesGuidePage = Pick<
  SalesActionPage,
  "read_only" | "as_of" | "local_date" | "timezone" | "unavailable_sources"
> &
  (
    | (GuideTurn & { status: "ok"; partial: false; continuation: string })
    | ({ items: []; focus: null; notice: string } & (
        | { status: "incomplete"; partial: true; moves: ["retry"] }
        | { status: "restart"; partial: false; moves: ["start"] }
      ))
  );

function guideRow(owner: string, action: SalesAction): GuideRow {
  // Only changes to the public step reset progress. Age and the check time are display data.
  const {
    kind,
    title,
    group,
    owner: ownerLabel,
    reason,
    next,
    due,
    amount,
    link,
    call_log_target,
  } = action;
  const step = refFor(
    owner,
    JSON.stringify([
      kind,
      title,
      group,
      ownerLabel,
      reason,
      next,
      due,
      amount ?? null,
      link ?? null,
      ...(call_log_target ? [call_log_target] : []),
    ]),
  );
  return { action, step };
}

async function expiredConsultations(
  ctx: RequestAuthorization,
  db: Queryable,
  previous: GuideState | null,
  ranked: SalesAction[],
) {
  const expired = new Set<string>();
  if (
    !previous ||
    !campaignPilotEnabled() ||
    !can(ctx, "campaigns.view") ||
    !can(ctx, "tasks.create")
  )
    return expired;
  const missing = new Set(previous.seen.map(([ref]) => ref));
  for (const row of ranked) missing.delete(row.reference);
  if (!missing.size) return expired;

  // Never infer expiry from disappearance. Match only still-visible owned campaigns.
  const owner = ctx.actor.profileId;
  const result = await readBriefingSource(db, () =>
    db.query<{ id: string }>(
      `select c.id from campaigns c ${pilotCampaignJoins}
     where c.owner=$1 and c.type='webinar' and grant_row.can_reconcile and grant_row.expires_at<=now()`,
      [owner],
    ),
  );
  if (!result) return undefined;
  for (const { id } of result.rows) {
    const ref = refFor(owner, "consultation:" + id);
    if (missing.has(ref) && canPreview(ctx, "campaign", id)) expired.add(ref);
  }
  return expired;
}

export async function getSalesGuide(
  ctx: RequestAuthorization,
  raw: SalesGuideRequest,
): Promise<SalesGuidePage> {
  const input = salesGuideInput.parse(raw);
  const owner = ctx.actor.profileId;
  const config = leadConfig();
  if (!canUseSalesActionCentre(ctx) || !config || config.owner !== owner)
    throw new AdminError("FORBIDDEN", "Sales guide unavailable");
  leadPermission(ctx);

  return withBriefingSnapshot<SalesGuidePage>(ctx, async (day, db) => {
    const calendar = {
      read_only: true as const,
      as_of: day.now,
      local_date: day.date,
      timezone: day.zone,
    };
    const restart: SalesGuidePage = {
      ...calendar,
      status: "restart",
      partial: false,
      unavailable_sources: [],
      items: [],
      focus: null,
      moves: ["start"],
      notice: "Start a fresh guide and choose again. Discard the previous selection and answers.",
    };
    const incomplete = (unavailable_sources: string[]): SalesGuidePage => ({
      ...calendar,
      status: "incomplete",
      partial: true,
      unavailable_sources,
      items: [],
      focus: null,
      moves: ["retry"],
      notice:
        "The guide is incomplete. Pause and retry the same request with the last good continuation.",
    });

    const consent = await readBriefingSource(db, async () => {
      try {
        return await leadConsent(owner, db, false);
      } catch (error) {
        if (
          error instanceof AdminError &&
          (error.code === "FORBIDDEN" || error.code === "OUTSIDE_SCOPE")
        )
          return null;
        throw error;
      }
    });
    if (consent === undefined) return incomplete(["consent"]);
    if (!consent) return restart;
    const { ranked, unavailable } = await readRankedSalesActions(ctx, day, db);
    if (unavailable.length) return incomplete(unavailable);

    const binding: GuideBinding = {
      owner,
      client: config.client,
      key: config.key,
      consent,
      date: day.date,
      zone: day.zone,
    };
    const previous = input.continuation ? openGuide(binding, input.continuation) : null;
    if (input.move !== "start" && !previous) return restart;
    const expired = await expiredConsultations(ctx, db, previous, ranked);
    if (!expired) return incomplete(["consultations"]);
    const { turn, state } = selectGuideTurn(
      ranked.map((action) => guideRow(owner, action)),
      previous,
      { move: input.move, position: input.position },
      expired,
    );
    const continuation = sealGuide(binding, state);
    if (!continuation) return restart;
    return {
      ...calendar,
      status: "ok",
      partial: false,
      unavailable_sources: [],
      ...turn,
      continuation,
    };
  });
}

async function readBriefingSource<T>(
  db: Queryable,
  read: () => Promise<T>,
): Promise<T | undefined> {
  // COMMIT releases this bounded set of savepoints. Reusing the name makes
  // a rollback target only the latest reader, without a RELEASE round trip per source.
  await db.query("savepoint briefing_source");
  try {
    return await read();
  } catch {
    await db.query("rollback to savepoint briefing_source");
    return undefined;
  }
}

async function readCurrentSignals(
  ctx: RequestAuthorization,
  day: BriefingDay,
  db: Queryable,
  overrides: BriefingReaders & { proposalChoices?: Reader } = {},
  view?: "deals",
  batchLifecycle = false,
) {
  const unavailable: string[] = [];
  const candidates: Signal[] = [];
  const snapshot = briefingQuotes(ctx, db, batchLifecycle);
  for (const [key, reader] of Object.entries({ ...readers, ...overrides })) {
    if (
      view === "deals" &&
      key !== "commercial" &&
      key !== "drafts" &&
      key !== "guidedDecisions" &&
      key !== "guidedRevisions"
    )
      continue;
    const rows = await readBriefingSource(db, () => reader(ctx, day, db, snapshot));
    if (!rows) {
      unavailable.push(key);
      continue;
    }
    for (const row of rows) {
      if (view === "deals" && row.kind === "review" && !row.action_url) continue;
      candidates.push(row);
    }
  }
  return { candidates, unavailable, snapshot };
}
export async function resolveBriefingSubject(
  ctx: RequestAuthorization,
  db: Queryable,
  day: BriefingDay,
  reference: string,
) {
  const { candidates } = await readCurrentSignals(ctx, day, db, { drafts: async () => [] });
  return rankBriefing(candidates).find((row) =>
    matchesBriefingReference(ctx.actor.profileId, row.key, reference),
  )?.subject;
}
