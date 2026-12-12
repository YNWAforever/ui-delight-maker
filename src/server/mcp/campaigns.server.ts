import { z } from "zod";
import { evaluateAuthorization } from "@/lib/admin/policy";
import { purpose, channels } from "@/lib/campaign-audience";
import type { McpTool } from "@/lib/mcp/tools.server";
import { query } from "@/server/db/neon.server";
import { requireResolvedCapability } from "@/server/auth/authorization.server";
import {
  campaignPilotEnabled,
  getParticipationSummary,
  requirePilotCampaign,
  readSession,
  unavailable,
} from "@/server/repositories/campaign-sessions";
import { previewAudience } from "@/server/commands/campaign-outreach.server";
const list = z.strictObject({
  query: z.string().trim().min(1).max(120).optional(),
  page: z.int().min(1).max(10000).default(1),
  limit: z.int().min(1).max(50).default(20),
});
const detail = z.strictObject({ campaign_id: z.uuid(), session_id: z.uuid().optional() });
const audience = detail.extend({ purpose, channels });
export function availableCampaignTools() {
  return campaignPilotEnabled() ? campaignTools : [];
}
const campaignTools: readonly McpTool[] = [
  {
    definition: {
      name: "list_campaigns",
      title: "Find my campaigns",
      description:
        "Read-only search of campaigns and webinars owned by the signed-in salesperson. Choose a campaign before requesting attendance.",
    },
    inputSchema: list,
    async handler({ authorization: ctx }, args) {
      if (!campaignPilotEnabled()) return unavailable();
      requireResolvedCapability(ctx, "campaigns.view", {});
      const input = list.parse(args);
      const rows = await query<{ id: string; name: string; type: string; status: string }>(
        "select id,name,type,status from campaigns where owner=$1 and strpos(lower(name),lower($2))>0 order by created_at desc,id",
        [ctx.actor.profileId, input.query ?? ""],
      );
      const allowed = rows.filter(
        (c) =>
          evaluateAuthorization({
            actor: ctx.actor,
            capability: "campaigns.view",
            overrides: ctx.overrides,
            now: ctx.now,
            target: {
              ownerProfileId: ctx.actor.profileId,
              resourceType: "campaign",
              resourceId: c.id,
            },
          }).allowed,
      );
      return {
        items: allowed.slice((input.page - 1) * input.limit, input.page * input.limit),
        total: allowed.length,
        page: input.page,
      };
    },
  },
  {
    definition: {
      name: "get_campaign_summary",
      title: "Check webinar participation",
      description:
        "Read-only session list or attendance totals for a selected session. Reports registrations, cancellations, confirmed attendance, no-shows, unresolved matches, walk-ins and consultation requests. No personal details.",
    },
    inputSchema: detail,
    async handler({ authorization: ctx }, args) {
      if (!campaignPilotEnabled()) return unavailable();
      const { campaign_id, session_id } = detail.parse(args);
      const c = await requirePilotCampaign(ctx, campaign_id);
      const sessions = await query<{
        id: string;
        title: string;
        starts_at: string;
        ends_at: string;
        timezone: string;
      }>(
        "select id,title,starts_at,ends_at,timezone from campaign_sessions where campaign_id=$1 order by starts_at desc,id",
        [c.id],
      );
      const delivered = await query<{ channel: string; outcome: string; people: number }>(
        "select channel,outcome,count(distinct member_id)::int as people from campaign_delivery_events where campaign_id=$1 group by channel,outcome",
        [c.id],
      );
      if (session_id && (await readSession(ctx, session_id)).campaign_id !== c.id)
        return unavailable();
      const participation = session_id ? await getParticipationSummary(ctx, session_id) : null;
      return {
        campaign: { id: c.id, name: c.name },
        sessions,
        deliveryEvidence: delivered.length ? delivered : null,
        participation: participation
          ? { ...participation, noShow: participation.reportComplete ? participation.noShow : null }
          : null,
      };
    },
  },
  {
    definition: {
      name: "preview_campaign_audience",
      title: "Preview email and WhatsApp audience",
      description:
        "Read-only eligibility counts by channel and exclusion reason. Use outreach without a session, or invitation, logistics, thanks or recording with session_id. No recipients are returned or contacted.",
    },
    inputSchema: audience,
    async handler({ authorization: ctx }, args) {
      const a = audience.parse(args);
      const { summary } = await previewAudience(ctx, {
        campaignId: a.campaign_id,
        sessionId: a.session_id,
        purpose: a.purpose,
        channels: a.channels,
      });
      return summary;
    },
  },
];
