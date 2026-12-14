import type { CampaignPlan, CampaignStep } from "@/lib/native-workforce";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { queryOne, type Queryable } from "@/server/db/neon.server";
import { requirePilotCampaign, unavailable } from "@/server/repositories/campaign-sessions";
import { previewAudience } from "@/server/commands/campaign-outreach.server";

type Copy = Omit<CampaignStep, "email" | "whatsapp" | "excluded">;
function label(title: string) {
  return title
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, 120);
}
export function campaignCopy(
  name: string,
  when: string | null,
  phase: "outreach" | "upcoming" | "followup",
): Copy[] {
  const title = label(name);
  if (phase === "upcoming")
    return [
      {
        purpose: "invitation",
        title: "Invitation",
        timing: "Before registration closes",
        subject: "Join us for " + title,
        body:
          "Hello,\n\nWe’d love to see you at " +
          title +
          " on " +
          when +
          ". Would you like to join us?\n\nRegister at [registration link]\n\nFimmick",
        message:
          "You’re invited to " +
          title +
          " on " +
          when +
          ". Reserve your place at [registration link]",
      },
      {
        purpose: "logistics",
        title: "Registration reminder",
        timing: "Before the session starts",
        subject: "Your details for " + title,
        body:
          "Hello,\n\nThanks for registering for " +
          title +
          ". The session starts on " +
          when +
          ".\n\nJoin the session at [joining link]\n\nSee you there,\nFimmick",
        message: "A reminder for " + title + " on " + when + ". Join at [joining link]",
      },
    ];
  if (phase === "followup")
    return [
      {
        purpose: "thanks",
        title: "Thank attendees",
        timing: "After verified attendance",
        subject: "Thank you for joining " + title,
        body:
          "Hello,\n\nThank you for joining " +
          title +
          ". Which topic would you like to explore further? Reply with your question and we can arrange a follow-up conversation.\n\nFimmick",
        message:
          "Thanks for joining " +
          title +
          ". What would you like to explore further? Reply here with your question.",
      },
      {
        purpose: "recording",
        title: "Confirmed no-shows",
        timing: "After the recording is approved",
        subject: "Catch up on " + title,
        body:
          "Hello,\n\nWe missed you at " +
          title +
          ". If you’d like to catch up, use the session recording below.\n\n[approved recording link]\n\nPlease reply if you’d like to discuss a topic.\n\nFimmick",
        message:
          "Sorry we missed you at " +
          title +
          ". Watch at [approved recording link]. Please reply with any questions.",
      },
    ];
  return [
    {
      purpose: "outreach",
      title: "Campaign outreach",
      timing: "After audience and copy review",
      subject: "A quick question about " + title,
      body:
        "Hello,\n\nWould you like more information about " +
        title +
        "? Let us know what you’re looking for and a suitable time to talk.\n\nFimmick",
      message:
        "Would you like more information about " +
        title +
        "? Reply with your preferred time for a quick conversation.",
    },
  ];
}
export async function campaignPlan(
  ctx: RequestAuthorization,
  input: { campaignId: string; sessionId?: string },
  db: Queryable,
  onAudience?: (
    purpose: CampaignStep["purpose"],
    summary: Awaited<ReturnType<typeof previewAudience>>["summary"],
  ) => void,
): Promise<CampaignPlan> {
  const c = await requirePilotCampaign(ctx, input.campaignId, db);
  if (!c.can_prepare) unavailable();
  requireResolvedCapability(ctx, "agents.run", {
    resourceType: "campaign",
    resourceId: c.id,
    ownerProfileId: c.owner,
  });
  const s = await queryOne<{
    id: string;
    title: string;
    start: string;
    timezone: string;
    upcoming: boolean;
    ended: boolean;
    closed: boolean;
    issues: boolean;
  }>(
    `
 select s.id,s.title,s.starts_at as start,s.timezone,s.starts_at>now() upcoming,s.ends_at<=now() ended,
 s.finalized_at is not null as closed,exists(select 1 from campaign_report_issues i where i.session_id=s.id and i.resolved_at is null) issues
 from campaign_sessions s where s.campaign_id=$1 and ($2::uuid is null or s.id=$2) order by s.starts_at desc limit 1`,
    [c.id, input.sessionId ?? null],
    db,
  );
  if ((s?.id ?? undefined) !== input.sessionId) unavailable();
  const timing = s
    ? new Intl.DateTimeFormat("en-GB", {
        day: "numeric",
        month: "long",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZone: s.timezone,
      }).format(new Date(s.start)) +
      " " +
      s.timezone
    : null;
  const plan: CampaignPlan = {
    kind: "campaign",
    name: c.name,
    href: "/campaigns/" + c.id,
    session: s?.title ?? null,
    timing,
    steps: [],
    note: "Review all text and replace any bracketed links before use.",
  };
  if (s && !s.upcoming && (!s.ended || !s.closed || s.issues)) {
    plan.note = !s.ended
      ? "This session is under way. Review attendance after it ends."
      : s.issues
        ? "Resolve attendance conflicts before preparing follow-up."
        : "Finalize attendance before preparing attendee and no-show messages.";
    return plan;
  }
  for (const template of campaignCopy(
    s?.title ?? c.name,
    timing,
    s ? (s.upcoming ? "upcoming" : "followup") : "outreach",
  )) {
    const { summary } = await previewAudience(
      ctx,
      {
        campaignId: c.id,
        sessionId: s?.id,
        purpose: template.purpose,
        channels: ["email", "whatsapp"],
      },
      db,
    );
    onAudience?.(template.purpose, summary);
    plan.steps.push({
      ...template,
      email: summary.email,
      whatsapp: summary.whatsapp,
      excluded: summary.excluded,
    });
  }
  return plan;
}
