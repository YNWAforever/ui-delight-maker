import { evaluateAuthorization } from "@/lib/admin/policy";
import type { Capability } from "@/lib/admin/types";
import { getBusinessDateKey } from "@/lib/business-date";
import { workPageSize, type WorkFilters, type WorkOverviewData } from "@/lib/work-overview";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import {
  buildVisibilityScope,
  hasPotentialVisibility,
  type VisibleResourceType,
} from "@/server/auth/visibility-scope.server";
import { query } from "@/server/db/neon.server";

export async function readWorkOverview(
  context: RequestAuthorization,
  filters: WorkFilters,
): Promise<WorkOverviewData> {
  function can(capability: Capability, resourceType?: VisibleResourceType) {
    return evaluateAuthorization({
      actor: context.actor,
      overrides: context.overrides,
      now: context.now,
      capability,
      target: resourceType ? { resourceType } : {},
    });
  }
  function offers(type: VisibleResourceType, capability: Capability) {
    return (
      hasPotentialVisibility(context, type) && can(capability, type).reason !== "explicit_deny"
    );
  }
  const access = {
    quotes: offers("quote", "quotes.view"),
    jobs: offers("job_sheet", "job_sheets.view"),
    approvals: offers("human_approval", "approvals.view"),
    tasks: offers("task", "tasks.view"),
    leads: offers("lead", "leads.view"),
    create: can("quotes.create").allowed,
  };
  const today = getBusinessDateKey(context.now);
  const values: unknown[] = [
    today,
    filters.kind ?? null,
    filters.weekday ?? null,
    filters.page ?? 1,
    workPageSize,
  ];
  function scope(resource: VisibleResourceType, alias: string) {
    const result = buildVisibilityScope(context, resource, alias);
    const offset = values.length;
    values.push(...result.values);
    return result.sql.replace(/\$(\d+)/g, (_, n: string) => `$${offset + Number(n)}`);
  }
  // The same visible work set drives every count, day filter and page. Count each job once,
  // in the summary and once per scheduled day in the chart.
  const [data] = await query<Omit<WorkOverviewData, "today" | "access">>(
    `
    with calendar as (select date_trunc('week',$1::date::timestamp)::date as monday),
    scheduled as materialized (
      select q.id, case q.status when 'draft' then 'draft' else 'approval' end as kind,
        q.valid_until as day, q.total_value as amount, coalesce(nullif(trim(q.currency),''),'HKD') as currency
      from quotes q where q.status in ('pending_approval','draft') and ${scope("quote", "q")}
      union all
      select distinct js.id, 'job', p.target_invoice_date, js.total_amount, coalesce(nullif(trim(js.currency),''),'HKD')
      from job_sheets js join job_sheet_portions p on p.job_sheet_id=js.id cross join calendar c
      where js.status <> 'cancelled' and p.status='planned' and p.target_invoice_date between c.monday and c.monday+6
        and ${scope("job_sheet", "js")} and ${scope("job_sheet_portion", "p")}
    ), work as (
      select distinct on (kind,id) * from scheduled order by kind,id,day
    ), filtered as (
      select distinct on (w.kind,w.id) w.* from scheduled w cross join calendar c
      where ($2::text is null or w.kind=$2) and ($3::int is null or w.day=c.monday+$3::int)
      order by w.kind,w.id,w.day
    ), pages as (
      select count(*)::int as total, least($4::int,greatest(1,ceil(count(*)::numeric/$5::int)::int)) as page from filtered
    ), page_rows as (
      select * from filtered order by day nulls last, case kind when 'approval' then 0 when 'job' then 1 else 2 end,id
      limit $5::int offset (select (page-1)::bigint*$5::int from pages)
    ), detail as (
      select w.id,w.kind,coalesce(q.number,js.job_number,js.number) as number,
        left(coalesce(a.name,cl.company_name,l.company_name),160) as company,a.client_code as code,q.business_unit as unit,left(t.name,160) as template,
        q.terms_and_conditions as terms,w.day::text as day,w.amount::text as amount,w.currency
      from page_rows w left join quotes q on w.kind<>'job' and w.id=q.id
      left join job_sheets js on w.kind='job' and w.id=js.id
      left join accounts a on a.id=coalesce(q.account_id,js.account_id) and ${scope("account", "a")}
      left join clients cl on cl.id=coalesce(q.client_id,js.client_id) and ${scope("client", "cl")}
      left join leads l on l.id=q.lead_id and ${scope("lead", "l")}
      left join quote_templates t on t.id=q.quote_template_id
    ), amounts as (
      select currency,sum(amount)::text as amount from work where kind='approval' and amount is not null group by currency
    ), week as (
      select (c.monday+i)::text as day, count(w.id) filter(where kind<>'job')::int as quotes,
        count(w.id) filter(where kind='job')::int as jobs from calendar c cross join generate_series(0,6) i
        left join scheduled w on w.day=c.monday+i group by c.monday,i
    )
    select c.monday::text,p.total,p.page,
      (select jsonb_build_object('approval',count(*) filter(where kind='approval'),'draft',count(*) filter(where kind='draft'),'job',count(*) filter(where kind='job')) from work) as counts,
      coalesce((select jsonb_agg(amounts order by currency) from amounts),'[]') as amounts,
      coalesce((select jsonb_agg(detail order by day nulls last, case kind when 'approval' then 0 when 'job' then 1 else 2 end,id) from detail),'[]') as records,
      (select jsonb_agg(week order by day) from week) as week
    from calendar c cross join pages p`,
    values,
  );
  return { ...data, today, access };
}
