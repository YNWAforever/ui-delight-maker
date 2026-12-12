import { nativeCutover } from "@/lib/native-cutover";
import type { AssistantType, Choice } from "@/lib/native-workforce";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { query, transaction } from "@/server/db/neon.server";
import { campaignPilotEnabled, unavailable } from "@/server/repositories/campaign-sessions";
import { salesEnabled } from "@/server/commands/sales-brief.server";
import { canPreview } from "./access.server";
import { guard } from "./repository.server";
import { campaignPlan } from "./campaign.server";
import { handoffPlan, ownedQuotes } from "./handoff.server";

function authorize(ctx: RequestAuthorization, kind: AssistantType) {
  if (!nativeCutover()) unavailable();
  guard(ctx, "agents.run");
  if (kind === "campaign") {
    if (!campaignPilotEnabled()) unavailable();
    for (const capability of ["campaigns.view", "contacts.view", "accounts.view"] as const)
      requireResolvedCapability(ctx, capability, {});
  } else {
    if (!salesEnabled()) unavailable();
    requireResolvedCapability(ctx, "quotes.view", {});
  }
}
export async function workChoices(
  ctx: RequestAuthorization,
  kind: AssistantType,
): Promise<Choice[]> {
  authorize(ctx, kind);
  const owner = ctx.actor.profileId;
  if (kind === "handoff") {
    const rows = await ownedQuotes(ctx);
    return rows.map((q) => ({
      id: q.id,
      name: q.number || "Quote " + q.id.slice(0, 8),
      detail: q.status.replaceAll("_", " "),
    }));
  }
  const rows = await query<{
    id: string;
    name: string;
    session_id: string | null;
    title: string | null;
    starts_at: string | null;
    timezone: string | null;
    type: string;
  }>(
    `select c.id,c.name,c.type,s.id session_id,s.title,s.starts_at,s.timezone
 from campaigns c join profiles p on p.id=c.owner and p.status='active'
 join campaign_pilot_access a on a.profile_id=p.id and a.can_prepare and a.expires_at>now()
 left join campaign_sessions s on s.campaign_id=c.id
 where c.owner=$1 order by c.name,c.id,s.starts_at desc,s.id`,
    [owner],
  );
  return rows
    .filter((r) => canPreview(ctx, "campaign", r.id))
    .map((r) => ({
      id: r.id,
      name: r.name,
      ...(r.session_id ? { sessionId: r.session_id } : {}),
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

export async function planCampaign(
  ctx: RequestAuthorization,
  input: { campaignId: string; sessionId?: string },
) {
  authorize(ctx, "campaign");
  return transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read, read only");
    return campaignPlan(ctx, input, db);
  });
}
export async function checkHandoff(ctx: RequestAuthorization, quoteId: string) {
  authorize(ctx, "handoff");
  return transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read, read only");
    return handoffPlan(ctx, quoteId, db);
  });
}
