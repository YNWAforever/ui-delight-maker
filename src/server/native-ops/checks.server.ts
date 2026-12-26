import { nativeCutover } from "@/lib/native-cutover";
import { renewalFindings } from "./renewal.server";
import { evaluateAuthorization } from "@/lib/admin/policy";
import { legacyScope } from "./access.server";
import { createHash } from "node:crypto";
import { type CheckRole, type Rule } from "@/lib/native-ops";
import { SLA_HOURS } from "@/lib/approval-sla";
import { quoteReviewerPilotEnabled } from "@/server/commands/sales-guard.server";
import { AGENT_RUN_STUCK_MINUTES } from "@/lib/agents";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { query, type Queryable } from "@/server/db/neon.server";
import { guard } from "./repository.server";
import { permitted, isOperator } from "./access.server";

export type FindingInput = {
  rule: Rule;
  subjectId: string;
  targetId: string;
  label: string;
  evidence: string;
};
type Row = {
  rule: Rule;
  id: string;
  target: string;
  label: string;
  revision: string;
  owner?: string;
};
function finding(r: Row): FindingInput {
  return {
    rule: r.rule,
    subjectId: r.id,
    targetId: r.target,
    label: r.label,
    evidence: createHash("sha256")
      .update(JSON.stringify([r.rule, r.id, r.target, r.revision, r.owner]))
      .digest("hex"),
  };
}
export async function scan(
  ctx: RequestAuthorization,
  role: CheckRole,
  db?: Queryable,
): Promise<FindingInput[]> {
  guard(ctx);
  const id = ctx.actor.profileId;
  if (role === "health") {
    const rows = await query<Row>(
      `select 'paused_import' as rule,i.id,c.id as target,c.name as label, i.total::text||'/'||(select count(*) from import_session_rows r where r.session_id=i.id and r.status is not null)::text as revision
 from import_sessions i join campaigns c on c.id=i.campaign_id
 where i.state='paused' and i.retain_until>now() and i.kind='event' and c.owner=$1 and i.actor_profile_id=$1`,
      [id],
      db,
    );
    const found = rows.filter((r) => permitted(ctx, "campaign", r.target, id)).map(finding);
    if (nativeCutover()) found.push(...(await renewalFindings(ctx, db)));
    // Operational IDs only. No record contents, summaries or invitation links.
    if (isOperator(ctx)) {
      const visible = legacyScope(ctx);
      const old = await query<Row>(
        `select 'stalled' as rule,r.id,r.id as target,'Run '||left(r.id::text,8) label, r.updated_at::text revision from agent_runs r where status='running' and ${visible.predicate} and created_at<=now()-($${visible.values.length + 1}::integer*interval '1 minute')`,
        [...visible.values, AGENT_RUN_STUCK_MINUTES],
        db,
      );
      found.push(...old.filter((r) => permitted(ctx, "agent_run", r.id, id)).map(finding));
      const unowned = await query<Row>(
        `select 'missing_owner' as rule,c.id,c.id as target,'Campaign '||left(c.id::text,8) as label,c.updated_at::text as revision from campaigns c left join profiles p on p.id=c.owner where c.status='active' and (c.owner is null or p.status is distinct from 'active')`,
        [],
        db,
      );
      found.push(...unowned.filter((r) => permitted(ctx, "campaign", r.id, "")).map(finding));
    }
    return found;
  }
  if (role === "quality") {
    // Return only campaign references. The raw contact and matching key stay in Postgres.
    const rows = await query<Row>(
      `with owned as (select id,name from campaigns where owner=$1)
 select 'report_issue' as rule,s.id,c.id as target,c.name label, s.report_version::text revision from owned c join campaign_sessions s on s.campaign_id=c.id where exists(select from campaign_report_issues i where i.session_id=s.id and i.resolved_at is null)
 union all
 select 'repeated_join',i.id,c.id,c.name,i.preview_hash from owned c join import_sessions i on i.campaign_id=c.id where i.actor_profile_id=$1 and i.state in ('paused','completed') and i.source_namespace like 'webinar:%:attendance' and exists(select from import_session_rows r where r.session_id=i.id and r.status='skipped' and r.errors_json ? 'Repeated participant')
 union all
 select 'shared_address',d.group_id,c.id,c.name,md5(d.members) from owned c join lateral(
 select md5(c.id::text||':'||lower(trim(m.raw_email)))::uuid as group_id,string_agg(m.id::text||':'||md5(lower(trim(m.raw_email))),',' order by m.id) members from campaign_members m where m.campaign_id=c.id and nullif(trim(m.raw_email),'') is not null and m.account_id is null and m.contact_id is null group by lower(trim(m.raw_email)) having count(*)>1
 )d on true`,
      [id],
      db,
    );
    return rows.filter((r) => permitted(ctx, "campaign", r.target, id)).map(finding);
  }
  if (role !== "approvals") throw new Error("Unknown operation");
  type Subject = {
    source_role: string | null;
    source_id: string | null;
    source_owner: string | null;
    linked_id: string | null;
    linked_type: string | null;
    linked_owner: string | null;
  };
  const current = (row: Subject) => {
    if (!row.source_id || !row.source_role || !row.source_owner) return false;
    if (!permitted(ctx, row.source_role, row.source_id, row.source_owner)) return false;
    return (
      !row.linked_type ||
      !!(
        row.linked_id &&
        row.linked_owner === row.source_owner &&
        permitted(ctx, row.linked_type, row.linked_id, row.linked_owner)
      )
    );
  };
  const blocked = await query<Row & Subject>(missingReviewerSql(), [id], db);
  const reviews = await query<Row & Subject & { requested_by: string; claimable: boolean }>(
    `
 select case when a.status='escalated' then 'changes' else 'overdue' end as rule,a.id,a.id as target,'Review '||left(a.id::text,8) as label,a.row_version::text revision,a.assigned_to as owner,a.requested_by,
 (r.status='waiting_approval' or (a.agent_run_id is null and a.approval_type in ('quote_send','agent_action'))) as claimable,
 case when a.approval_type='quote_send' then 'quote'
  when a.approval_type='agent_action' and a.agent_run_id is null and a.context_data->>'action'='propose_touchpoint_note' then 'client'
  when a.approval_type='agent_action' and a.agent_run_id is null and a.context_data->>'action'='propose_agent_dispatch' then 'lead'
  when a.approval_type='agent_action' and a.agent_run_id is null and a.context_data->>'action'='record_manual_message_sent' then 'human_approval'
  else r.subject_type end source_role,
 case when a.approval_type='quote_send' then q.id
  when a.approval_type='agent_action' and a.agent_run_id is null and a.context_data->>'action'='propose_touchpoint_note' then proposal_client.id
  when a.approval_type='agent_action' and a.agent_run_id is null and a.context_data->>'action'='propose_agent_dispatch' then proposal_lead.id
  when a.approval_type='agent_action' and a.agent_run_id is null and a.context_data->>'action'='record_manual_message_sent' then target.id
  else r.subject_id end source_id,
 case when q.id is not null then q.created_by
  when proposal_client.id is not null then proposal_client.account_owner
  when proposal_lead.id is not null then proposal_lead.assigned_to
  when target.id is not null then coalesce(target.assigned_to,target.requested_by_profile_id,target.requested_by)
  when r.subject_type='lead' then l.assigned_to when r.subject_type='account' then ac.account_owner when r.subject_type='engagement' then e.owner when r.subject_type='client' then cl.account_owner when r.subject_type='campaign' then c.owner when r.subject_type='task' then t.assigned_to end source_owner,
 case when b.lead_id is not null then 'lead' when b.client_id is not null then 'client' end linked_type, coalesce(b.lead_id,b.client_id) linked_id,coalesce(bl.assigned_to,bc.account_owner) linked_owner
 from human_approvals a left join agent_runs r on a.agent_run_id=r.id
 left join quotes q on case when a.approval_type='quote_send' then q.id::text=a.context_data->>'quote_id' else (r.subject_type='quote' and q.id=r.subject_id) end
 left join sales_briefs b on b.id=q.sales_brief_id left join leads bl on bl.id=b.lead_id and bl.id=q.lead_id left join clients bc on bc.id=b.client_id and bc.id=q.client_id
 left join leads l on r.subject_type='lead' and l.id=r.subject_id
 left join accounts ac on r.subject_type='account' and ac.id=r.subject_id
 left join engagements e on r.subject_type='engagement' and e.id=r.subject_id
 left join clients cl on r.subject_type='client' and cl.id=r.subject_id
 left join campaigns c on r.subject_type='campaign' and c.id=r.subject_id
 left join tasks t on r.subject_type='task' and t.id=r.subject_id
 left join clients proposal_client on a.agent_run_id is null and a.approval_type='agent_action' and a.context_data->>'action'='propose_touchpoint_note' and proposal_client.id::text=a.context_data->>'client_id'
 left join leads proposal_lead on a.agent_run_id is null and a.approval_type='agent_action' and a.context_data->>'action'='propose_agent_dispatch' and proposal_lead.id::text=a.context_data->>'lead_id'
 left join human_approvals target on a.agent_run_id is null and a.approval_type='agent_action' and a.context_data->>'action'='record_manual_message_sent' and target.id::text=a.context_data->>'target_approval_id'
 where (a.requested_by=$1 or a.assigned_to=$1 or a.assigned_to is null) and a.superseded_by is null
 and (a.status='escalated' or (a.status='pending' and a.created_at<=now()-($2::integer*interval '1 hour')))`,
    [id, SLA_HOURS],
    db,
  );
  const unresolved = isOperator(ctx)
    ? await query<Row>(
        `select 'missing_owner' as rule,a.id,a.id as target,'Review '||left(a.id::text,8) as label,a.row_version::text revision,a.assigned_to as owner
         from human_approvals a
         where a.superseded_by is null
           and a.status='pending' and a.created_at<=now()-($1::integer*interval '1 hour')
           and (exists(select 1 from activity_logs audit where audit.object_id=a.id and audit.object_type='approval' and audit.action='approval routing exception')
           or (a.approval_type='agent_action' and a.agent_run_id is null and not coalesce((
             (a.context_data->>'action'='propose_touchpoint_note' and exists(select 1 from clients c where c.id::text=a.context_data->>'client_id' and c.account_owner is not null))
             or (a.context_data->>'action'='propose_agent_dispatch' and exists(select 1 from leads l where l.id::text=a.context_data->>'lead_id' and l.assigned_to is not null))
             or (a.context_data->>'action'='record_manual_message_sent' and exists(select 1 from human_approvals t where t.id::text=a.context_data->>'target_approval_id'))
           ),false)))`,
        [SLA_HOURS],
        db,
      )
    : [];
  const exceptions = unresolved.filter((row) =>
    permitted(ctx, "human_approval", row.id, row.owner ?? id),
  );
  const exceptionIds = new Set(exceptions.map((row) => row.id));
  return [
    ...blocked.filter(current),
    ...exceptions,
    ...reviews.filter((r) => {
      if (exceptionIds.has(r.id) || !current(r) || !r.source_owner) return false;
      const involved =
        r.source_owner === id ||
        (r.owner === id && (isOperator(ctx) || ctx.actor.directReportIds.includes(r.source_owner)));
      if (r.owner) return involved && permitted(ctx, "human_approval", r.id, r.owner);
      if (!r.claimable || !(isOperator(ctx) || ctx.actor.directReportIds.includes(r.source_owner)))
        return false;
      return (
        permitted(ctx, "human_approval", r.id, r.source_owner) &&
        evaluateAuthorization({
          actor: ctx.actor,
          capability: "approvals.decide",
          overrides: ctx.overrides,
          now: ctx.now,
          target: {
            resourceType: "human_approval",
            resourceId: r.id,
            ownerProfileId: r.source_owner,
          },
        }).allowed
      );
    }),
  ].map(finding);
}

// Shared by the approval scan and the briefing. Both apply the current actor's record gates.
export function missingReviewerSql(pilot = quoteReviewerPilotEnabled()) {
  return `select 'no_manager' as rule,q.id,q.id as target,coalesce(q.number,'Draft quote') as label,q.updated_at::text as revision,'quote' as source_role,q.id source_id,q.created_by source_owner,case when b.lead_id is not null then 'lead' else 'client' end linked_type,coalesce(b.lead_id,b.client_id) linked_id,coalesce(l.assigned_to,c.account_owner) linked_owner
 from quotes q join sales_briefs b on b.id=q.sales_brief_id left join leads l on b.lead_id=l.id and q.lead_id=l.id left join clients c on b.client_id=c.id and q.client_id=c.id
 join profiles p on p.id=q.created_by left join profiles m on m.id=p.manager_profile_id
 where q.created_by=$1 and q.status in ('draft','revised')
 and not exists(select 1 from human_approvals a where a.approval_type='quote_send' and a.context_data->>'quote_id'=q.id::text and a.status in ('pending','escalated') and a.superseded_by is null)
 and (m.id is null or m.status<>'active' or m.role<>'manager' or m.id=p.id or exists(
 select 1 from permission_overrides o where o.profile_id=m.id and o.effect='deny' and o.capability in ('quotes.view','approvals.view','quotes.approve','approvals.decide') and o.revoked_at is null and (o.expires_at is null or o.expires_at>now()) and (o.resource_id is null or o.resource_id::text=q.id::text)))${
   pilot
     ? `
 and not exists(select 1 from sales_quote_reviewer_assignments sa join profiles ps on ps.id=sa.reviewer_id and ps.status='active' and ps.role='manager'
 where sa.quote_id=q.id and sa.owner_id=q.created_by and sa.revoked_at is null and ps.id<>q.created_by
 and not exists(select 1 from permission_overrides so where so.profile_id=ps.id and so.effect='deny' and so.capability in ('quotes.view','approvals.view','quotes.approve','approvals.decide') and so.revoked_at is null and (so.expires_at is null or so.expires_at>now()) and (so.resource_id is null or so.resource_id::text=q.id::text)))`
     : ""
 }`;
}
