import { callbackPreviewEnabled } from "./callback-code.server";
import { nativeCutover } from "@/lib/native-cutover";
import type { AssistantType, Choice } from "@/lib/native-workforce";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { query, transaction, type Queryable } from "@/server/db/neon.server";
import { campaignPilotEnabled, unavailable } from "@/server/repositories/campaign-sessions";
import { salesEnabled } from "@/server/commands/sales-brief.server";
import { canPreview } from "./access.server";
import { guard } from "./repository.server";
import { campaignPlan } from "./campaign.server";
import { handoffPlan, ownedQuotes } from "./handoff.server";
import { canUseSalesActionCentre } from "./briefing.server";

type WorkforceKind =
  | AssistantType
  | "briefing"
  | "client360"
  | "clientSession"
  | "callback"
  | "renewal";

function authorize(ctx: RequestAuthorization, kind: WorkforceKind) {
  if (!nativeCutover()) unavailable();
  guard(ctx, "agents.run");
  if (kind === "briefing") return;
  if (kind === "callback") {
    if (!callbackPreviewEnabled() || ctx.actor.role !== "sales") return unavailable();
    for (const capability of [
      "campaigns.view",
      "contacts.view",
      "tasks.view",
      "tasks.create",
    ] as const)
      requireResolvedCapability(ctx, capability, {});
    return;
  }
  if (kind === "client360" || kind === "clientSession") {
    if (!salesEnabled()) unavailable();
    requireResolvedCapability(ctx, "leads.view", {});
    if (kind === "clientSession" && !canUseSalesActionCentre(ctx)) unavailable();
    return;
  }
  if (kind === "renewal") {
    if (!salesEnabled()) unavailable();
    for (const capability of ["engagements.view", "accounts.view", "quotes.view"] as const)
      requireResolvedCapability(ctx, capability, {});
    return;
  }
  if (kind === "campaign") {
    if (!campaignPilotEnabled()) unavailable();
    for (const capability of ["campaigns.view", "contacts.view", "accounts.view"] as const)
      requireResolvedCapability(ctx, capability, {});
  } else {
    if (!salesEnabled()) unavailable();
    requireResolvedCapability(ctx, "quotes.view", {});
  }
}
// Discovery and execution share the same current capabilities. Row decisions remain server-side.
export function canUseWorkforce(ctx: RequestAuthorization, kind: WorkforceKind) {
  try {
    authorize(ctx, kind);
    return true;
  } catch {
    return false;
  }
}
export async function workChoices(
  ctx: RequestAuthorization,
  kind: AssistantType,
  db?: Queryable,
): Promise<Choice[]> {
  authorize(ctx, kind);
  const owner = ctx.actor.profileId;
  if (kind === "handoff") {
    const rows = await ownedQuotes(ctx, undefined, db);
    return rows.map((q) => ({
      id: q.id,
      name: q.number || "Quote " + q.id.slice(0, 8),
      detail: q.issue_stage ?? q.status.replaceAll("_", " "),
    }));
  }
  const rows = await query<{
    id: string;
    name: string;
    session_id: string | null;
    title: string | null;
    starts_at: string | null;
    local_date: string | null;
    timezone: string | null;
    type: string;
  }>(
    `select c.id,c.name,c.type,s.id session_id,s.title,s.starts_at,s.timezone,to_char(s.starts_at at time zone s.timezone,'YYYY-MM-DD') as local_date
 from campaigns c join profiles p on p.id=c.owner and p.status='active'
 join campaign_pilot_access a on a.profile_id=p.id and a.can_prepare and a.expires_at>now()
 left join campaign_sessions s on s.campaign_id=c.id
 where c.owner=$1 order by c.name,c.id,s.starts_at desc,s.id`,
    [owner],
    db,
  );
  return rows
    .filter((r) => canPreview(ctx, "campaign", r.id))
    .map((r) => ({
      id: r.id,
      name: r.name,
      ...(r.session_id
        ? {
            sessionId: r.session_id,
            sessionTitle: r.title ?? undefined,
            localDate: r.local_date ?? undefined,
          }
        : {}),
      detail:
        r.title && r.starts_at
          ? r.title +
            " · " +
            new Intl.DateTimeFormat("en-GB", {
              day: "numeric",
              month: "short",
              year: "numeric",
              hour: "2-digit",
              minute: "2-digit",
              timeZone: r.timezone ?? "UTC",
            }).format(new Date(r.starts_at)) +
            " " +
            (r.timezone ?? "UTC")
          : r.type.replaceAll("_", " "),
    }));
}

// Resolve chat labels and read the exact authorized result from a single snapshot.
export async function withWorkSnapshot<T>(
  ctx: RequestAuthorization,
  kind: AssistantType | "client360" | "callback",
  read: (db: Queryable) => Promise<T>,
) {
  authorize(ctx, kind);
  return transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read, read only");
    return read(db);
  });
}
export async function planCampaign(
  ctx: RequestAuthorization,
  input: { campaignId: string; sessionId?: string },
) {
  return withWorkSnapshot(ctx, "campaign", (db) => campaignPlan(ctx, input, db));
}
export async function checkHandoff(ctx: RequestAuthorization, quoteId: string) {
  return withWorkSnapshot(ctx, "handoff", (db) => handoffPlan(ctx, quoteId, db));
}
