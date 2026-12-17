import { AdminError } from "@/lib/admin/errors";
import { nativeCutover } from "@/lib/native-cutover";
import { briefingDay, briefingInput, rankBriefing, type Signal } from "@/lib/sales-briefing";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { queryOne, transaction } from "@/server/db/neon.server";
import { guard } from "./repository.server";
import { tasks, leads, consultations, replies } from "./briefing-inbox.server";
import { commercial, renewals } from "./briefing-sales.server";
import { refFor, type Reader } from "./briefing-access.server";
import {
  draftSignals,
  dealFollowUp,
  guidedDecisions,
  guidedRevisions,
  briefingQuotes,
} from "./briefing-deals.server";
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
export async function getBriefing(
  ctx: RequestAuthorization,
  raw: unknown,
  overrides: Partial<Record<keyof typeof readers, Reader>> = {},
) {
  const input = briefingInput.parse(raw);
  if (!nativeCutover() || (input.view && !dealFollowUp()))
    throw new AdminError("FORBIDDEN", "Briefing unavailable");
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
    const day = { now, ...briefingDay(now, profile.timezone) };
    const { all, unavailable } = await readCurrentSignals(ctx, day, db, overrides, input.view);
    const rows = rowsForReference(all, actor, input.reference);
    const start = (input.page - 1) * 5;
    return {
      read_only: true as const,
      as_of: now,
      local_date: day.date,
      timezone: day.zone,
      partial: unavailable.length > 0,
      unavailable_sources: unavailable,
      total: rows.length,
      page: input.page,
      next_page: start + 5 < rows.length ? input.page + 1 : null,
      items: rows.slice(start, start + 5).map(({ key, created, subject, ...item }) => ({
        ...item,
        has_client: !!subject,
        reference: refFor(actor, key),
      })),
      ...(input.reference && !rows.length
        ? {
            notice: unavailable.length
              ? "Could not verify this item. Refresh your briefing."
              : "This item is no longer available. Refresh your briefing.",
          }
        : {}),
    };
  });
}
async function readCurrentSignals(
  ctx: RequestAuthorization,
  day: import("@/lib/sales-briefing").BriefingDay,
  db: import("@/server/db/neon.server").Queryable,
  overrides: Partial<Record<keyof typeof readers, Reader>> = {},
  view?: "deals",
) {
  const unavailable: string[] = [];
  const candidates: Signal[] = [];
  const snapshot = briefingQuotes(ctx, db);
  for (const key of Object.keys(readers) as (keyof typeof readers)[]) {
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
      const rows = await (overrides[key] ?? readers[key])(ctx, day, db, snapshot);
      for (const row of rows) {
        if (view === "deals" && row.kind === "review" && !row.action_url) continue;
        candidates.push(row);
      }
    } catch {
      await db.query("rollback to savepoint briefing_source");
      unavailable.push(key);
    }
  }
  const all = rankBriefing(candidates);

  return { all, unavailable };
}
export async function resolveBriefingSubject(
  ctx: RequestAuthorization,
  db: import("@/server/db/neon.server").Queryable,
  day: import("@/lib/sales-briefing").BriefingDay,
  reference: string,
) {
  const { all } = await readCurrentSignals(ctx, day, db, { drafts: async () => [] });
  return all.find((row) => matchesBriefingReference(ctx.actor.profileId, row.key, reference))
    ?.subject;
}
