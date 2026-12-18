import { query } from "@/server/db/neon.server";
import { callbackNotHeld } from "@/server/commands/callback-holds.server";
import type { Signal } from "@/lib/sales-briefing";
import { can, canPreview } from "./access.server";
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

export async function visibleTasks(
  ctx: Parameters<Reader>[0],
  db: Parameters<Reader>[2],
  through: string | null,
) {
  if (!can(ctx, "tasks.view")) return [];
  const rows = await query<
    LeadLinks & {
      id: string;
      created: string;
      due: string | null;
      status: string;
      lead_id: string | null;
      account_id: string | null;
      client_id: string | null;
      contact_id: string | null;
      deal_id: string | null;
      project_id: string | null;
      callback: boolean;
      restricted: boolean;
      can_record_outcome: boolean;
      callback_outcome_review_id: string | null;
      mid: string | null;
      campaign: string | null;
      accounts: (string | null)[];
    }
  >(
    `
 select t.id,t.status,t.created_at created,t.due_date::date::text due,t.lead_id,t.account_id,t.client_id,t.contact_id,t.deal_id,t.project_id,
 x.member_id is not null as callback,m.id mid,c.id campaign,array[cl.account_id,tc.account_id,d.account_id,p.account_id,m.account_id] accounts,
 link.task_id is not null and link.actor_id=$1 can_record_outcome,
 (select review.id::text from callback_outcome_reviews review
   where review.task_id=t.id and review.actor_id=$1 and review.state='pending'
     and review.expires_at>clock_timestamp() limit 1) callback_outcome_review_id,
 not (${callbackNotHeld("m.id", "coalesce(person.email,m.raw_email)", "m.raw_phone")}) restricted,${leadColumns}
 from tasks t left join leads l on t.lead_id=l.id ${ownedLeadLinks}
 left join clients cl on t.client_id=cl.id left join accounts a on a.id=t.account_id
 left join account_contacts tc on tc.id=t.contact_id left join accounts ca on ca.id=tc.account_id
 left join deals d on d.id=t.deal_id left join accounts da on da.id=d.account_id
 left join projects p on p.id=t.project_id left join accounts pa on pa.id=p.account_id
 left join accounts cla on cla.id=cl.account_id
 left join callback_task_links link on link.task_id=t.id
 cross join lateral (select coalesce(link.member_id::text,substring(t.description from 'Campaign member: ([a-fA-F0-9-]{36})')) member_id) x
 left join campaign_members m on m.id::text=x.member_id left join campaigns c on c.id=m.campaign_id
 left join campaign_private_people person on person.member_id=m.id
 where t.assigned_to=$1 and t.status<>'done' and ($2::date is null or t.due_date<=$2::date)
 and (t.lead_id is null or (l.assigned_to=$1 and ${leadScope}))
 and (t.client_id is null or (cl.account_owner=$1 and (cl.account_id is null or cla.account_owner=$1)))
 and (t.account_id is null or a.account_owner=$1) and (t.contact_id is null or ca.account_owner=$1)
 and (t.deal_id is null or coalesce(da.account_owner,d.owner)=$1) and (t.project_id is null or coalesce(pa.account_owner,p.owner)=$1)
 and (x.member_id is null or (c.owner=$1 and m.follow_up_owner=$1))
 and not exists(select 1 from guided_quotation_followups gf where gf.task_id=t.id)
 order by t.due_date nulls last,t.created_at,t.id`,
    [ctx.actor.profileId, through],
    db,
  );
  return rows.filter(
    (r) =>
      !(
        !visible(ctx, "task", r.id) ||
        (r.lead_id && !allowedLead(ctx, r, r.lead_id)) ||
        (r.client_id && !visible(ctx, "client", r.client_id)) ||
        (r.account_id && !visible(ctx, "account", r.account_id)) ||
        r.accounts.some((id) => id && !visible(ctx, "account", id)) ||
        (r.contact_id && !visible(ctx, "account_contact", r.contact_id)) ||
        (r.deal_id && !visible(ctx, "deal", r.deal_id)) ||
        (r.project_id && !visible(ctx, "project", r.project_id)) ||
        (r.callback &&
          (!r.mid ||
            !r.campaign ||
            !visible(ctx, "campaign", r.campaign) ||
            !visible(ctx, "campaign_member", r.mid)))
      ),
  );
}
export const tasks: Reader = async (ctx, day, db) => {
  const rows = await visibleTasks(ctx, db, day.date);
  return rows.flatMap<Signal>((r) => {
    if (!r.due) return [];
    const late = r.due < day.date;
    const outcomeReady =
      r.callback &&
      r.can_record_outcome &&
      !r.restricted &&
      process.env.CLIENTOPS_CALLBACK_OUTCOMES === "true";
    const callbackOutcomeUrl =
      outcomeReady && r.callback_outcome_review_id
        ? "https://clientops-uat-20260930.vercel.app/api/callback-outcome-review?id=" +
          r.callback_outcome_review_id
        : undefined;
    return [
      {
        key: "task:" + r.id,
        subject: subjectFor(r),
        kind: "task",
        sales_action: { stage: outcomeReady ? "callback_outcome_review" : "task_due" },
        group: "my_actions",
        priority: late ? 1 : 2,
        due: r.due,
        created: stamp(r.created),
        label: displayRef(ctx, r.callback ? "Consultation callback" : "Follow-up task", r.id),
        reason: late ? "Overdue task" : "Task due today",
        next: r.restricted
          ? "Contact restricted. Review this task with an authorized person."
          : outcomeReady
            ? callbackOutcomeUrl
              ? "Open the prepared callback outcome review and save it in your signed-in browser."
              : "Ask Sasha to prepare the callback outcome for browser review."
            : r.can_record_outcome && process.env.CLIENTOPS_CALLBACK_OUTCOMES === "true"
              ? "After the call, ask Sasha to prepare a callback outcome for review."
              : "Review the task and record the outcome after completing it.",
        ...(callbackOutcomeUrl && { outcome_url: callbackOutcomeUrl }),
        owner: "You",
      },
    ];
  });
};

export const leads: Reader = async (ctx, day, db) => {
  if (!can(ctx, "leads.view") || !can(ctx, "tasks.view")) return [];
  const rows = await query<
    LeadLinks & { id: string; created: string; tasks: string[]; quotes: string[] }
  >(
    `
 select l.id,l.created_at created,${leadColumns},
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
      sales_action: { stage: "lead_review" },
      group: "my_actions",
      priority: 3,
      due: null,
      created: stamp(r.created),
      label: displayRef(ctx, "Open enquiry", r.id),
      reason: "No recorded next step",
      next: "Check the latest conversation and agree on a next step.",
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
 (nullif(trim(pp.display_name),'') is not null and trim(pp.display_name) not like '%@%' and nullif(trim(pp.email),'') is not null
   and not exists (
     select 1 from campaign_private_people other
     where other.campaign_id=c.id and nullif(trim(other.display_name),'') is not null
     and ((other.member_id<>m.id and lower(regexp_replace(trim(other.display_name),'[[:space:]]+',' ','g'))
       =lower(regexp_replace(trim(pp.display_name),'[[:space:]]+',' ','g')))
       or position(lower(regexp_replace(trim(other.display_name),'[[:space:]]+','','g'))
         in lower(regexp_replace(c.name||' '||s.title,'[[:space:]]+','','g')))>0)
   )) distinguishable,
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
    sales_action: { stage: "consultation_followup" },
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
      sales_action: { stage: "reply_review" },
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
