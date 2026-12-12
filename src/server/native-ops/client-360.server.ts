import { type ClientResult, client360Input } from "@/lib/client-360";
import { briefingDay } from "@/lib/sales-briefing";
import { AdminError } from "@/lib/admin/errors";
import { queryOne } from "@/server/db/neon.server";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { withWorkSnapshot } from "./workforce.server";
import { clientDirectory, linked, belongs, section } from "./client-360-access.server";
import { resolveBriefingSubject } from "./briefing.server";
import { ownedQuotes } from "./handoff.server";
import { clientFacts } from "./client-360-facts.server";
import { can } from "./access.server";
import { salesEnabled } from "@/server/commands/sales-brief.server";

const unavailable: ClientResult = {
  status: "unavailable",
  read_only: true,
  next_action: "No verified match. Check the name, selection or current permissions.",
};
export function client360(ctx: RequestAuthorization, raw: unknown): Promise<ClientResult> {
  const input = client360Input.parse(raw);
  const { query, reference, briefing_reference, quote_number, page } = input;
  if (
    [query, reference, briefing_reference, quote_number].filter(Boolean).length > 1 ||
    ((reference || briefing_reference || quote_number) && page !== 1)
  ) {
    throw new AdminError("VALIDATION_FAILED", "Use just one selector.");
  }
  return withWorkSnapshot<ClientResult>(ctx, "client360", async (db) => {
    const actor = ctx.actor.profileId;
    if (actor !== ctx.session.profile.id) return unavailable;
    const profile = await queryOne<{ timezone: string | null; now: string }>(
      "select timezone,now() as now from profiles where id=$1 and role=$2 and status='active'",
      [actor, ctx.actor.role],
      db,
    );
    if (!profile) return unavailable;
    const now = new Date(profile.now).toISOString();
    const day = { now, ...briefingDay(now, profile.timezone) };
    const directory = await clientDirectory(ctx, db, day.zone);
    const text = query?.toLowerCase();
    let matched = directory;
    if (text)
      matched = directory.filter((t) => t.aliases.some((n) => n.toLowerCase().includes(text)));
    if (reference) matched = directory.filter((t) => t.choice.reference === reference);
    if (briefing_reference) {
      const subject = await resolveBriefingSubject(ctx, db, day, briefing_reference);
      if (!subject) return unavailable;
      matched = directory.filter((t) => linked(t, subject));
    }
    const quotes =
      salesEnabled() &&
      can(ctx, "quotes.view") &&
      (quote_number || (matched.length === 1 && !!(query || reference || briefing_reference)))
        ? await ownedQuotes(ctx, undefined, db)
        : [];
    if (quote_number) {
      const found = quotes.filter((q) => q.number?.toLowerCase() === quote_number.toLowerCase());
      if (found.length !== 1) return unavailable;
      matched = directory.filter((t) => section(ctx, t, "commercial") && belongs(t, found[0]));
    }
    const start = (page - 1) * 10;
    if (start >= matched.length) return unavailable;
    if (matched.length !== 1 || (!query && !reference && !briefing_reference && !quote_number)) {
      return {
        status: "choose",
        read_only: true,
        choices: matched.slice(start, start + 10).map((t) => t.choice),
        page,
        more: start + 10 < matched.length,
        next_action:
          "Ask which dated record the salesperson means. Pass only that selection reference. Never combine records by name.",
      };
    }
    return clientFacts(ctx, db, day, matched[0], quotes);
  });
}
