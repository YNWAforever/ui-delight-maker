import { AdminError } from "@/lib/admin/errors";
import { nativeCutover } from "@/lib/native-cutover";
import {
  briefingDay,
  briefingInput,
  rankBriefing,
  salesActionBriefingInput,
  type SalesActionBriefingRequest,
  type BriefingDay,
  serializeBriefingSignal,
  type Signal,
} from "@/lib/sales-briefing";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { guard } from "./repository.server";
import { tasks, actionTasks, leads, consultations, replies } from "./briefing-inbox.server";
import { commercial, commercialWithGuidedApproval, renewals } from "./briefing-sales.server";
import { proposalChoices } from "./briefing-proposals.server";
import { refFor, type Reader } from "./briefing-access.server";
import {
  draftSignals,
  dealFollowUp,
  guidedDecisions,
  guidedRevisions,
  briefingQuotes,
} from "./briefing-deals.server";
import { projectAndRankSalesActions, type SalesActionPage } from "@/lib/sales-actions";
import { can } from "./access.server";
import { catalogActionCandidates } from "./sales-action-catalog.server";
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

export async function getSalesActionCentre(
  ctx: RequestAuthorization,
  raw: SalesActionBriefingRequest,
): Promise<SalesActionPage> {
  const input = salesActionBriefingInput.parse(raw);
  if (!canUseSalesActionCentre(ctx)) throw new AdminError("FORBIDDEN", "Sales actions unavailable");
  const owner = ctx.actor.profileId;

  return withBriefingSnapshot(ctx, async (day, db) => {
    const { candidates, unavailable } = await readCurrentSignals(
      ctx,
      day,
      db,
      { ...guidedBriefingReaders(), tasks: actionTasks, proposalChoices },
      undefined,
      true,
    );
    const actions = catalogActionCandidates(ctx, day, candidates);
    const familyKeys = new Map<string, string>();
    for (const action of actions) {
      // Proposals share the draft family for ranking but use the opportunity for lookup.
      if (!action.family || action.kind === "proposal") continue;
      // Reuse the existing owner-scoped quotation routing reference across stages.
      const key = "quote:" + action.family + ":routing";
      action.reference = refFor(owner, key);
      familyKeys.set(action.reference, key);
    }
    const ranked = projectAndRankSalesActions(actions, { as_of: day.now, timezone: day.zone });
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
      ...referenceNotice(reference, rows.length, unavailable),
    };
  });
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
    // COMMIT releases this bounded set of savepoints. Reusing the name makes
    // a rollback target only the latest reader, without a RELEASE round trip per source.
    await db.query("savepoint briefing_source");
    try {
      const rows = await reader(ctx, day, db, snapshot);
      for (const row of rows) {
        if (view === "deals" && row.kind === "review" && !row.action_url) continue;
        candidates.push(row);
      }
    } catch {
      await db.query("rollback to savepoint briefing_source");
      unavailable.push(key);
    }
  }
  return { candidates, unavailable };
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
