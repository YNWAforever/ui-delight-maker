import { AdminError } from "@/lib/admin/errors";
import {
  summarizeParticipation,
  type Participant,
  type ParticipationSummary,
} from "@/lib/campaign-participation";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { queryOne, query, type Queryable } from "@/server/db/neon.server";

export function campaignPilotEnabled() {
  return (
    process.env.CLIENTOPS_CAMPAIGN_PILOT === "true" &&
    process.env.APP_BASE_URL === "https://clientops-uat-20260930.vercel.app"
  );
}
export function unavailable(): never {
  throw new AdminError("FORBIDDEN", "Campaign unavailable");
}
export async function requirePilotCampaign(
  ctx: RequestAuthorization,
  campaignId: string,
  db?: Queryable,
  action?: "prepare" | "reconcile",
) {
  const campaign = await queryOne<{
    id: string;
    owner: string;
    name: string;
    can_prepare: boolean;
    can_reconcile: boolean;
  }>(
    "select c.id,c.name,c.owner,a.can_prepare,a.can_reconcile from campaigns c join profiles p on p.id=c.owner and p.status='active' left join campaign_pilot_access a on a.profile_id=p.id and a.expires_at>now() where c.id=$1 and c.owner=$2" +
      (action ? " for update of c" : ""),
    [campaignId, ctx.actor.profileId],
    db,
  );
  if (!campaign) return unavailable();
  const target = {
    resourceType: "campaign",
    resourceId: campaign.id,
    ownerProfileId: campaign.owner,
  };
  requireResolvedCapability(ctx, "campaigns.view", target);
  if (action && !(action === "prepare" ? campaign.can_prepare : campaign.can_reconcile))
    return unavailable();
  return campaign;
}
export type WebinarSession = {
  id: string;
  campaign_id: string;
  title: string;
  timezone: string;
  ends_at: string;
  report_version: number;
  finalized_at: string | null;
  updated_at: string;
  attendance_imported_at: string | null;
};
export async function readSession(
  ctx: RequestAuthorization,
  id: string,
  db?: Queryable,
  write = false,
) {
  const session = await queryOne<WebinarSession>(
    "select * from campaign_sessions where id=$1" + (write ? " for update" : ""),
    [id],
    db,
  );
  if (!session) return unavailable();
  await requirePilotCampaign(ctx, session.campaign_id, db, write ? "reconcile" : undefined);
  return session;
}
export async function getParticipationSummary(
  ctx: RequestAuthorization,
  sessionId: string,
  db?: Queryable,
): Promise<ParticipationSummary> {
  const s = await readSession(ctx, sessionId, db);
  const people = await query<Participant>(
    "select member_id as person,registration,attendance,unresolved,consultation from campaign_participation where session_id=$1",
    [s.id],
    db,
  );
  return {
    ...summarizeParticipation(people, !!s.finalized_at),
    asOf: new Date(s.updated_at).toISOString(),
    reportVersion: s.report_version,
    openIssues:
      (
        await queryOne<{ n: number }>(
          "select count(*)::int as n from campaign_report_issues where session_id=$1 and resolved_at is null",
          [s.id],
          db,
        )
      )?.n ?? 0,
  };
}
