import { query } from "@/server/db/neon.server";
import {
  callbackNext,
  readCallbackAvailability,
  type CallbackAvailability,
} from "@/server/commands/callback-eligibility.server";
import {
  callbackEndpointJoins,
  callbackHeld,
  callbackNotHeld,
} from "@/server/commands/callback-holds.server";
import { distinguishableConsultationPerson } from "./consultation-person.server";
import type { Signal } from "@/lib/sales-briefing";
import { can, canPreview } from "./access.server";
import { salesCallLogEnabled } from "@/lib/sales-call-log";
import { campaignPilotEnabled } from "@/server/repositories/campaign-sessions";
import { readyBriefingReplies } from "@/server/read-models/requested-reply-drafts";
import {
  subjectFor,
  allowedLead,
  visible,
  stamp,
  displayRef,
  eligibleLeadIds,
  ownedLeadLinks,
  leadColumns,
  leadScope,
  type Reader,
  type LeadLinks,
} from "./briefing-access.server";
import {
  allowedTask,
  taskRelationshipColumns,
  taskRelationshipJoins,
  taskRelationshipScope,
  type TaskRelationships,
} from "./task-visibility.server";
import { briefingQuotes } from "./briefing-deals.server";

export async function visibleTasks(
  ctx: Parameters<Reader>[0],
  db: Parameters<Reader>[2],
  through: string | null,
  includeUpcomingCallbacks = false,
) {
  if (!can(ctx, "tasks.view")) return [];
  const datedHandoffs = salesCallLogEnabled();
  const rows = await query<
    TaskRelationships & {
      id: string;
      created: string;
      due: string | null;
      status: string;
      callback: boolean;
      restricted: boolean;
      linked: boolean;
      mid: string | null;
      campaign: string | null;
      sales_handoff: boolean;
    }
  >(
    `
 select t.id,t.status,t.created_at created,t.due_date::date::text due,${taskRelationshipColumns},
 x.member_id is not null and ${datedHandoffs ? "sales_handoff.task_id is null" : "true"} as callback,m.id mid,c.id campaign,
 ${datedHandoffs ? "sales_handoff.task_id is not null" : "false"} as sales_handoff,
 link.task_id is not null as linked,
 case when link.task_id is null and m.id is not null then ${callbackHeld} else false end restricted
 from tasks t ${taskRelationshipJoins}
 left join callback_task_links link on link.task_id=t.id
 ${datedHandoffs ? "left join campaign_sales_task_links sales_handoff on sales_handoff.task_id=t.id" : ""}
 cross join lateral (select coalesce(link.member_id::text,${datedHandoffs ? "sales_handoff.member_id::text," : ""}substring(t.description from 'Campaign member: ([a-fA-F0-9-]{36})')) member_id) x
 left join campaign_members m on m.id::text=x.member_id left join campaigns c on c.id=m.campaign_id
 ${callbackEndpointJoins()}
 where t.assigned_to=$1 and t.status<>'done' and ($2::date is null or t.due_date<=$2::date
   or ($3 and (link.actor_id=$1${datedHandoffs ? " or sales_handoff.task_id is not null" : ""}) and t.due_date>$2::date))
 and ${taskRelationshipScope}
 and (x.member_id is null or (m.follow_up_owner=$1 and (c.owner=$1${datedHandoffs ? " or sales_handoff.task_id is not null" : ""})))
 and not exists(select 1 from guided_quotation_followups gf where gf.task_id=t.id)
 order by t.due_date nulls last,t.created_at,t.id`,
    [ctx.actor.profileId, through, includeUpcomingCallbacks],
    db,
  );
  return rows.filter(
    (r) =>
      allowedTask(ctx, r, r.id) &&
      (!r.sales_handoff || !r.restricted) &&
      (!(r.callback || r.sales_handoff) ||
        (r.mid &&
          r.campaign &&
          visible(ctx, "campaign", r.campaign) &&
          visible(ctx, "campaign_member", r.mid))),
  );
}
export const tasks: Reader = (ctx, day, db) => taskSignals(ctx, day, db, false);
export const actionTasks: Reader = (ctx, day, db) => taskSignals(ctx, day, db, true);

async function taskSignals(
  ctx: Parameters<Reader>[0],
  day: Parameters<Reader>[1],
  db: Parameters<Reader>[2],
  includeUpcomingCallbacks: boolean,
) {
  const rows = await visibleTasks(ctx, db, day.date, includeUpcomingCallbacks);
  const states = await readCallbackAvailability(
    ctx,
    db,
    rows.filter((r) => r.linked).map((r) => r.id),
  );
  return rows.flatMap<Signal>((r) => {
    if (!r.due) return [];
    const late = r.due < day.date;
    const state: CallbackAvailability | undefined =
      states.get(r.id) ??
      (r.callback ? { status: r.restricted ? "restricted" : "check_required" } : undefined);
    if (state?.status === "unavailable") return [];
    const outcomeReady = state?.status === "ready" || state?.status === "review";
    return [
      {
        key: "task:" + r.id,
        subject: subjectFor(r),
        kind: "task",
        sales_action: {
          stage: outcomeReady ? "callback_outcome_review" : "task_due",
          work: { source: r.callback ? "callback" : "task", id: r.id },
        },
        group: "my_actions",
        priority: late ? 1 : 2,
        due: r.due,
        created: stamp(r.created),
        label: displayRef(
          ctx,
          r.callback
            ? "Consultation callback"
            : r.sales_handoff
              ? "Campaign follow-up"
              : "Follow-up task",
          r.id,
        ),
        reason: late
          ? "Overdue task"
          : r.due === day.date
            ? "Task due today"
            : r.sales_handoff
              ? "Upcoming Sales handoff"
              : "Upcoming callback",
        next: state
          ? callbackNext(state)
          : "Review the task and record the outcome after completing it.",
        ...(state?.status === "review" && { outcome_url: state.review_url }),
        owner: "You",
      },
    ];
  });
}

export const leads: Reader = async (ctx, day, db) => {
  if (!can(ctx, "leads.view") || !can(ctx, "tasks.view")) return [];
  const rows = await query<
    LeadLinks & { id: string; created: string; updated: string; tasks: string[]; quotes: string[] }
  >(
    `
 select l.id,l.created_at created,l.updated_at updated,${leadColumns},
 array(select t.id from tasks t where t.lead_id=l.id and t.assigned_to=$1 and t.status<>'done') tasks,
 array(select q.id from quotes q where q.lead_id=l.id and q.created_by=$1 and q.status not in ('expired','rejected')) quotes
 from leads l ${ownedLeadLinks} where l.assigned_to=$1 and l.status not in ('won','lost')
 and nullif(trim(l.qualification_data->>'next_action'),'') is null and ${leadScope}`,
    [ctx.actor.profileId],
    db,
  );
  return rows
    .filter(
      (r) =>
        allowedLead(ctx, r, r.id) &&
        !r.tasks.some((id) => visible(ctx, "task", id)) &&
        !r.quotes.some((id) => canPreview(ctx, "quote", id)),
    )
    .map((r) => ({
      key: "lead:" + r.id,
      subject: subjectFor({ lead_id: r.id }),
      kind: "lead",
      sales_action: { stage: "lead_review", work: { source: "lead", id: r.id } },
      group: "my_actions",
      priority: 3,
      due: null,
      created: stamp(r.created),
      label: displayRef(ctx, "Open enquiry", r.id),
      reason:
        Date.parse(r.updated) <= Date.parse(day.date) - 7 * 86_400_000
          ? "Stale lead · no updates in 7 days"
          : "No recorded next step",
      next: "Check the latest conversation and agree on a next step.",
      owner: "You",
    }));
};

export const expiringQuotes: Reader = async (ctx, day, db, snapshot = briefingQuotes(ctx, db)) => {
  if (salesCallLogEnabled() || !can(ctx, "quotes.view")) return [];
  const rows = await snapshot.owned();
  const finalDay = new Date(Date.parse(day.date) + 7 * 86_400_000).toISOString().slice(0, 10);
  return rows
    .filter(
      (row) =>
        (row.status === "sent" || row.status === "viewed") &&
        row.valid_until &&
        row.valid_until >= day.date &&
        row.valid_until <= finalDay &&
        (!row.issued_quote_id || row.issued_quote_id === row.id) &&
        (!row.accepted_quote_id || row.accepted_quote_id === row.id) &&
        row.issue_stage !== "reconcile",
    )
    .map((row) => ({
      key: "quote-expiry:" + row.id,
      subject: subjectFor(row),
      kind: "quote" as const,
      sales_action: {
        stage: "quote_expiring" as const,
        work: { source: "quote" as const, id: row.id },
      },
      group: "my_actions" as const,
      priority: 2 as const,
      due: row.valid_until,
      created: stamp(row.updated_at),
      label: displayRef(ctx, "Quotation", row.id),
      reason: "Quotation expires within 7 days",
      next: "Check whether the quotation was sent and follow up before it expires.",
      owner: "You",
    }));
};

export async function consultationRequests(ctx: Parameters<Reader>[0], db: Parameters<Reader>[2]) {
  if (!campaignPilotEnabled() || !can(ctx, "campaigns.view") || !can(ctx, "tasks.create"))
    return [];
  const rows = await query<{
    linked: string | null;
    campaign: string;
    mid: string;
    session: string;
    created: string;
    campaign_name: string;
    session_title: string;
    starts_at: string;
    evidence: string;
    distinguishable: boolean;
    pending: boolean;
    eligible: boolean;
  }>(
    `
 select distinct on (m.id) c.id campaign,l.id linked,m.id mid,s.id session,coalesce(p.registration_at,m.created_at) created,
 c.name campaign_name,s.title session_title,s.starts_at,
 (p.consultation and not p.unresolved and (p.registration='registered' or (p.registration='unknown' and p.attendance='attended'))
 and count(*) over (partition by m.id,s.starts_at)=1) eligible,
 ${distinguishableConsultationPerson} distinguishable,
 (exists(select 1 from campaign_report_issues issue where issue.session_id=s.id and issue.resolved_at is null)
   or exists(select 1 from import_sessions i where i.state in ('running','paused')
     and i.source_namespace in ('webinar:'||s.id::text||':registration','webinar:'||s.id::text||':attendance'))) pending,
 md5(jsonb_build_array(p.evidence_version,p.registration,p.attendance,p.registration_at,p.attendance_at,s.report_version,s.updated_at,
 m.follow_up_owner,m.updated_at,l.updated_at,grant_row.expires_at,pp.display_name,pp.email)::text) evidence
 from campaign_participation p join campaign_sessions s on s.id=p.session_id and s.campaign_id=p.campaign_id
 join campaigns c on c.id=s.campaign_id join campaign_members m on m.id=p.member_id and m.campaign_id=c.id
 join campaign_private_people pp on pp.member_id=m.id and pp.campaign_id=c.id
 left join sales_consultation_leads link on link.member_id=m.id
 left join leads l on l.id=link.lead_id or (link.lead_id is null and l.campaign_member_id=m.id)
 join campaign_pilot_access grant_row on grant_row.profile_id=c.owner and grant_row.can_reconcile and grant_row.expires_at>now()
 where c.owner=$1 and c.type='webinar' and coalesce(m.follow_up_owner,$1)=$1
 and m.follow_up_status='not_started' and m.contact_id is null and m.account_id is null
 and ${callbackNotHeld("m.id", "pp.email", "m.raw_phone")}
 and (l.campaign_member_id is null or l.campaign_member_id=m.id) and (l.source_campaign_id is null or l.source_campaign_id=c.id)
 and not exists(select 1 from leads other where other.campaign_member_id=m.id and other.id is distinct from l.id)
 and not exists(select 1 from tasks t where substring(t.description from 'Campaign member: ([a-fA-F0-9-]{36})')=m.id::text)
 order by m.id,s.starts_at desc,s.id`,
    [ctx.actor.profileId],
    db,
  );
  const allowedLinks = await eligibleLeadIds(
    ctx,
    db,
    rows.flatMap((r) => (r.linked ? [r.linked] : [])),
  );
  // Apply session checks after selecting the latest request. Do not fall back to an older session.
  return rows.filter(
    (r) =>
      r.eligible &&
      !r.pending &&
      (!r.linked || allowedLinks.has(r.linked)) &&
      canPreview(ctx, "campaign", r.campaign) &&
      visible(ctx, "campaign_member", r.mid) &&
      visible(ctx, "campaign_session", r.session),
  );
}

export const consultations: Reader = async (ctx, _day, db) => {
  const rows = await consultationRequests(ctx, db);
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const entries = groups.get(r.campaign) ?? [];
    entries.push(r);
    groups.set(r.campaign, entries);
  }
  return Array.from(groups.entries()).map(([id, items]) => ({
    key: "consultation:" + id,
    priority: 3,
    kind: "consultation",
    sales_action: { stage: "consultation_followup", work: { source: "campaign", id } },
    group: "my_actions",
    due: null,
    created: items.map((x) => stamp(x.created)).sort()[0],
    label: displayRef(ctx, "Consultations", id),
    reason:
      items.length +
      " consultation request" +
      (items.length === 1 ? "" : "s") +
      " awaiting follow-up",
    next: "Ask Sasha to list the request codes for this consultation group. Choose one code and a due date, then confirm one task in your signed-in browser.",
    owner: "You",
  }));
};

export const replies: Reader = async (ctx, day, db) => {
  if (!can(ctx, "leads.view") || !can(ctx, "approvals.view")) return [];
  const rows = await readyBriefingReplies(ctx, day, db);
  const linked = await eligibleLeadIds(
    ctx,
    db,
    rows.map((r) => r.leadId),
  );
  return rows
    .filter((r) => visible(ctx, "agent_run", r.runId) && linked.has(r.leadId))
    .map((r) => ({
      key: "reply:" + r.requestId + ":" + r.approvalId,
      subject: subjectFor({ lead_id: r.leadId }),
      kind: "reply",
      sales_action: { stage: "reply_review", work: { source: "lead", id: r.leadId } },
      priority: 3,
      group: "my_actions",
      due: null,
      created: stamp(r.decidedAt),
      reply_run_id: r.runId,
      label: displayRef(ctx, "Approved reply", r.requestId),
      reason: "Human-approved reply available",
      next: "Retrieve the exact approved wording before copying. Delivery is separate.",
      owner: "You",
    }));
};
