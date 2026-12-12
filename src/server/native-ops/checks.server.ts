import { createHash } from "node:crypto";
import { type CheckRole, type Rule } from "@/lib/native-ops";
import { SLA_HOURS } from "@/lib/approval-sla";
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
    // Operational IDs only. No record contents, summaries or invitation links.
    if (isOperator(ctx)) {
      const old = await query<Row>(
        `select 'stalled' as rule,r.id,r.id as target,'Run '||left(r.id::text,8) label, r.updated_at::text revision from agent_runs r where status='running' and created_at<=now()-($1::integer*interval '1 minute')`,
        [AGENT_RUN_STUCK_MINUTES],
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
 select 'shared_address',c.id,c.id,c.name,md5(string_agg(d.members,',' order by d.members)) from owned c join lateral(
 select string_agg(m.id::text||':'||md5(lower(trim(m.raw_email))),',' order by m.id) members from campaign_members m where m.campaign_id=c.id and nullif(trim(m.raw_email),'') is not null and m.account_id is null and m.contact_id is null group by lower(trim(m.raw_email)) having count(*)>1
 )d on true group by c.id,c.name`,
      [id],
      db,
    );
    return rows.filter((r) => permitted(ctx, "campaign", r.target, id)).map(finding);
  }
  if (role !== "approvals") throw new Error("Unknown operation");
  const blocked = await query<Row>(
    `select 'no_manager' as rule,q.id,q.id as target,coalesce(q.number,'Draft quote') as label,q.updated_at::text as revision
 from quotes q join profiles p on p.id=q.created_by left join profiles m on m.id=p.manager_profile_id
 where q.created_by=$1 and q.sales_brief_id is not null and q.status in ('draft','revised')
 and not exists(select 1 from human_approvals a where a.approval_type='quote_send' and a.context_data->>'quote_id'=q.id::text and a.status in ('pending','escalated') and a.superseded_by is null)
 and (m.id is null or m.status<>'active' or m.role<>'manager' or m.id=p.id or exists(
 select 1 from permission_overrides o where o.profile_id=m.id and o.effect='deny' and o.capability in ('quotes.view','approvals.view','quotes.approve','approvals.decide') and o.revoked_at is null and (o.expires_at is null or o.expires_at>now()) and (o.resource_id is null or o.resource_id::text=q.id::text)))`,
    [id],
    db,
  );
  const reviews = await query<
    Row & { source_role: string | null; source_id: string | null; source_owner: string | null }
  >(
    `
 select case when a.status='escalated' then 'changes' else 'overdue' end as rule,a.id,a.id as target,'Review '||left(a.id::text,8) as label,a.row_version::text revision,a.assigned_to as owner,
 case when a.approval_type='quote_send' then 'quote' else r.subject_type end source_role,
 case when a.approval_type='quote_send' then q.id else r.subject_id end source_id,
 case when a.approval_type='quote_send' then q.created_by when r.subject_type='lead' then l.assigned_to when r.subject_type='account' then ac.account_owner when r.subject_type='engagement' then e.owner end source_owner
 from human_approvals a left join agent_runs r on a.agent_run_id=r.id
 left join quotes q on a.approval_type='quote_send' and q.id::text=a.context_data->>'quote_id'
 left join leads l on r.subject_type='lead' and l.id=r.subject_id
 left join accounts ac on r.subject_type='account' and ac.id=r.subject_id
 left join engagements e on r.subject_type='engagement' and e.id=r.subject_id
 where (a.requested_by=$1 or a.assigned_to=$1) and a.superseded_by is null
 and (a.status='escalated' or (a.status='pending' and a.created_at<=now()-($2::integer*interval '1 hour')))`,
    [id, SLA_HOURS],
    db,
  );
  return [
    ...blocked.filter((r) => permitted(ctx, "quote", r.id, id)),
    ...reviews.filter(
      (r) =>
        r.source_id &&
        r.source_role &&
        r.source_owner &&
        (r.source_owner === id ||
          (r.owner === id && ctx.actor.directReportIds.includes(r.source_owner))) &&
        permitted(ctx, "human_approval", r.id, r.owner ?? "") &&
        permitted(ctx, r.source_role, r.source_id, r.source_owner),
    ),
  ].map(finding);
}
