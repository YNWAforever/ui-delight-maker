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
// Both queries use c for the campaign. Retain expired grants for the owner's
// explanation, but never expose their flags as current privileges.
export const pilotCampaignJoins = `join profiles pilot on pilot.id=c.owner and pilot.status='active'
 left join campaign_pilot_access grant_row on grant_row.profile_id=pilot.id`;
export const pilotCampaignColumns = `c.id campaign_id,c.owner,c.name campaign,
 grant_row.can_prepare,grant_row.can_reconcile,grant_row.expires_at grant_expires_at,
 grant_row.expires_at>clock_timestamp() grant_active`;
export type PilotCampaign = {
  campaign_id: string;
  owner: string;
  campaign: string;
  can_prepare: boolean | null;
  can_reconcile: boolean | null;
  grant_expires_at: string | Date | null;
  grant_active: boolean | null;
};

export function pilotCampaignAccess(
  ctx: RequestAuthorization,
  campaign: PilotCampaign,
  action?: "prepare" | "reconcile",
) {
  if (campaign.owner !== ctx.actor.profileId) return unavailable();
  requireResolvedCapability(ctx, "campaigns.view", {
    resourceType: "campaign",
    resourceId: campaign.campaign_id,
    ownerProfileId: campaign.owner,
  });
  if (!action) return "allowed";
  if (!(action === "prepare" ? campaign.can_prepare : campaign.can_reconcile)) return "denied";
  return campaign.grant_active ? "allowed" : "expired";
}

export async function requirePilotCampaign(
  ctx: RequestAuthorization,
  campaignId: string,
  db?: Queryable,
  action?: "prepare" | "reconcile",
) {
  const campaign = await queryOne<PilotCampaign>(
    `select ${pilotCampaignColumns} from campaigns c ${pilotCampaignJoins}
     where c.id=$1 and c.owner=$2${action ? " for update of c" : ""}`,
    [campaignId, ctx.actor.profileId],
    db,
  );
  if (!campaign || pilotCampaignAccess(ctx, campaign, action) !== "allowed") return unavailable();
  return {
    id: campaign.campaign_id,
    name: campaign.campaign,
    owner: campaign.owner,
    can_prepare: Boolean(campaign.grant_active && campaign.can_prepare),
    can_reconcile: Boolean(campaign.grant_active && campaign.can_reconcile),
  };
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
