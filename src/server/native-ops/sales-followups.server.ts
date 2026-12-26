import { localDay, type Signal } from "@/lib/sales-briefing";
import {
  salesCalendarDayDifference,
  salesCalendarDateAfter,
  salesCallLogEnabled,
  salesStaleDays,
} from "@/lib/sales-call-log";
import { query } from "@/server/db/neon.server";
import {
  callbackEndpointJoins,
  callbackHeld,
  callbackNotHeld,
} from "@/server/commands/callback-holds.server";
import {
  allowedLead,
  displayRef,
  leadColumns,
  leadScope,
  ownedLeadLinks,
  stamp,
  subjectFor,
  type LeadLinks,
  type Reader,
} from "./briefing-access.server";
import { can } from "./access.server";
import {
  allowedTask,
  taskRelationshipColumns,
  taskRelationshipJoins,
  taskRelationshipScope,
  type TaskRelationships,
} from "./task-visibility.server";
import { quotationAction } from "./sales-action-catalog.server";
import { visibleTasks } from "./briefing-inbox.server";

const dateKeyPattern = /^\d{4}-\d{2}-\d{2}$/;
const contactOutcomes = "'connected','follow_up','not_interested'";

export const ownedExpiryCandidates = async (
  ctx: Parameters<Reader>[0],
  day: Parameters<Reader>[1],
  db: Parameters<Reader>[2],
  quotes: Awaited<ReturnType<NonNullable<Parameters<Reader>[3]>["owned"]>>,
) => {
  if (!quotes.length) return [];
  const rows = await query<{
    id: string;
    issued: string;
    valid_until: string | null;
    expired: boolean;
    project: string | null;
    last_call: string | null;
    held: boolean;
    planned: boolean;
    managed: boolean;
  }>(
    `select q.id,v.created_at::text issued,d.brief_id project,
       least(q.valid_until,(private_issue.expires_at at time zone $3)::date)::text valid_until,
       coalesce(private_issue.expires_at <= $4::timestamptz,false) expired,
       (select max(c.occurred_at)::text from sales_call_logs c
         where c.actor_id=$1 and c.target_kind='quote' and c.target_id=q.id
           and c.outcome in (${contactOutcomes})) last_call,
       (${callbackHeld}
         or not ${callbackNotHeld("l.campaign_member_id", "l.contact_email", "l.contact_phone")}
         or not ${callbackNotHeld("l.campaign_member_id", "lead_contact.email", "lead_contact.whatsapp")}
         or not ${callbackNotHeld("l.campaign_member_id", "quoted_contact.email", "quoted_contact.whatsapp")}) held,
       exists(select 1 from sales_call_logs c join tasks t on t.id=c.task_id
         where c.actor_id=$1 and c.target_kind='quote' and c.target_id=q.id
           and t.assigned_to=$1 and t.status<>'done' and t.due_date is not null) planned,
       (exists(select 1 from guided_quotation_issues i where i.quote_id=q.id and i.version_id=v.id)
         or exists(select 1 from guided_quotation_sends s where s.quote_id=q.id and s.version_id=v.id)) managed
     from quotes q join quote_versions v on v.id=q.issued_version_id and v.quote_id=q.id and v.reason='issued'
     left join official_quotation_conversions cv on cv.quote_id=q.id and cv.owner_id=q.created_by
       and cv.lead_id=q.lead_id and cv.snapshot->>'company'=v.snapshot->>'customer_name'
     left join sales_quotation_drafts d on d.id=cv.draft_id and d.owner_id=cv.owner_id and d.status='approved'
     cross join lateral (select case when d.offer->>'valid_days' ~ '^[1-9][0-9]{0,2}$'
       then v.created_at + make_interval(days=>(d.offer->>'valid_days')::int) end expires_at) private_issue
     left join leads l on l.id=q.lead_id
     left join account_contacts lead_contact on lead_contact.id=l.contact_id
     left join account_contacts quoted_contact on quoted_contact.id=q.contact_id
     left join campaign_members m on m.id=l.campaign_member_id
     ${callbackEndpointJoins()}
     where q.id=any($2::uuid[]) and q.created_by=$1 and q.status in ('sent','viewed')
       and v.snapshot->>'id'=q.id::text and v.snapshot->>'currency'=q.currency
       and v.snapshot->'total_value'=to_jsonb(q.total_value)
       and v.snapshot->>'valid_until' is not distinct from q.valid_until::text`,
    [ctx.actor.profileId, quotes.map((quote) => quote.id), day.zone, day.now],
    db,
  );
  const byId = new Map(quotes.map((quote) => [quote.id, quote]));
  const familyOf = (quote: (typeof quotes)[number]) => {
    if (quote.brief_id) return quote.brief_id;
    let parent = quote.parent_quote_id;
    const seen = new Set([quote.id]);
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const previous = byId.get(parent);
      if (
        !previous ||
        previous.lead_id !== quote.lead_id ||
        previous.client_id !== quote.client_id ||
        previous.account_id !== quote.account_id
      )
        return null;
      if (!previous.parent_quote_id) return parent;
      parent = previous.parent_quote_id;
    }
    return parent ? null : quote.id;
  };
  const latest = new Map<string, (typeof rows)[number]>();
  const accepted = new Set(quotes.filter((quote) => quote.status === "accepted").map(familyOf));
  for (const row of rows) {
    const quote = byId.get(row.id);
    if (!quote || (quote.guided && (quote.issued_quote_id !== quote.id || quote.accepted_quote_id)))
      continue;
    const family = familyOf(quote);
    if (!family || accepted.has(family)) continue;
    const previous = latest.get(family);
    if (
      !previous ||
      Date.parse(row.issued) > Date.parse(previous.issued) ||
      (Date.parse(previous.issued) === Date.parse(row.issued) && previous.id < row.id)
    )
      latest.set(family, row);
  }
  return [...latest].flatMap(([family, evidence]) => {
    const quote = byId.get(evidence.id)!;
    if (
      evidence.held ||
      evidence.planned ||
      evidence.managed ||
      evidence.expired ||
      ["reconcile", "expired"].includes(quote.issue_stage ?? "") ||
      !evidence.valid_until ||
      !dateKeyPattern.test(evidence.valid_until)
    )
      return [];
    const daysLeft = salesCalendarDayDifference(evidence.valid_until, day.date);
    return daysLeft >= 0 && daysLeft <= 60
      ? [{ family, quote, evidence, daysLeft, due: evidence.valid_until }]
      : [];
  });
};

/**
 * N4 owner-scoped work only: stale owned leads, issued quotations nearing expiry
 * and upcoming promises created through a confirmed sales call.
 */
export const salesFollowUps: Reader = async (ctx, day, db, snapshot) => {
  if (!salesCallLogEnabled()) return [];
  const owner = ctx.actor.profileId;
  const found: Signal[] = [];

  if (can(ctx, "leads.view") && can(ctx, "tasks.view")) {
    const threshold = salesStaleDays();
    const covered = new Set(
      (await visibleTasks(ctx, db, null))
        .filter((task) => task.lead_id && task.due && !task.restricted)
        .map((task) => task.lead_id),
    );
    const leads = await query<
      LeadLinks & {
        id: string;
        created: string;
        last_call: string | null;
        next_action: string | null;
        active_quotes: boolean;
        held: boolean;
      }
    >(
      `select l.id,l.created_at::text created,${leadColumns},
         (select max(c.occurred_at)::text from (
           select call.occurred_at from sales_call_logs call
           where call.actor_id=$1 and call.outcome in (${contactOutcomes})
             and (call.target_kind='lead' and call.target_id=l.id
               or call.target_kind='quote' and exists(
                 select 1 from quotes called where called.id=call.target_id and called.lead_id=l.id))
           union all
           select coalesce((receipt.result->>'occurredAt')::timestamptz,receipt.created_at)
           from command_receipts receipt
           where receipt.scope='sales.call' and receipt.actor_id=$1
             and receipt.result->>'leadId'=l.id::text
         ) c) last_call,
         nullif(btrim(l.qualification_data->>'next_action'),'') next_action,
         exists(select 1 from quotes q where q.lead_id=l.id
           and q.status in ('draft','pending_approval','approved','sent','viewed','accepted')) active_quotes,
         (${callbackHeld} or not ${callbackNotHeld("l.campaign_member_id", "l.contact_email", "l.contact_phone")}
           or not ${callbackNotHeld("l.campaign_member_id", "lc.email", "lc.whatsapp")}) held
       from leads l ${ownedLeadLinks}
       left join campaign_members m on m.id=l.campaign_member_id
       ${callbackEndpointJoins()}
       where l.assigned_to=$1 and l.status not in ('won','lost') and ${leadScope}`,
      [owner],
      db,
    );
    for (const row of leads) {
      if (!allowedLead(ctx, row, row.id) || covered.has(row.id) || row.active_quotes || row.held)
        continue;
      const anchor = row.last_call ?? row.created;
      const lastContact = localDay(anchor, day.zone);
      const inactiveDays = salesCalendarDayDifference(day.date, lastContact);
      if (inactiveDays < threshold) {
        if (row.next_action) continue;
        found.push({
          key: "lead:" + row.id,
          subject: subjectFor({ lead_id: row.id }),
          sales_action: { stage: "lead_review", work: { source: "lead", id: row.id } },
          kind: "lead",
          group: "my_actions",
          priority: 3,
          due: null,
          created: stamp(row.created),
          action_evidence_at: stamp(anchor),
          ...(row.last_call && { last_contact_at: lastContact }),
          label: displayRef(ctx, "Open enquiry", row.id),
          reason: "No recorded next step",
          next: "Log a call and agree on a next step.",
          owner: "You",
        });
        continue;
      }
      found.push({
        key: "lead:" + row.id + ":stale",
        subject: subjectFor({ lead_id: row.id }),
        sales_action: {
          stage: "stale_lead_followup",
          work: { source: "lead", id: row.id },
        },
        kind: "lead",
        group: "my_actions",
        priority: 2,
        due: salesCalendarDateAfter(lastContact, threshold),
        created: stamp(row.created),
        action_evidence_at: stamp(anchor),
        ...(row.last_call && { last_contact_at: lastContact }),
        label: displayRef(ctx, "Lead", row.id),
        reason: row.last_call
          ? `No recorded contact for ${inactiveDays} days`
          : `No recorded contact since enquiry (${inactiveDays} days)`,
        next: "Log the call outcome and set one dated follow-up task.",
        owner: "You",
      });
    }
  }

  if (can(ctx, "tasks.view")) {
    const followUps = await query<
      TaskRelationships & {
        id: string;
        due: string;
        created: string;
        call_outcome: string;
        last_call: string;
      }
    >(
      `select t.id,t.due_date::text due,t.created_at::text created,
         ${taskRelationshipColumns},c.call_outcome,c.last_call
       from (
         select call.task_id::text task_id,call.outcome::text call_outcome,call.occurred_at::text last_call
           from sales_call_logs call where call.actor_id=$1
         union all
         select receipt.result->>'taskId' task_id,'recorded'::text call_outcome,
           coalesce(receipt.result->>'occurredAt',receipt.created_at::text) last_call
           from command_receipts receipt
           where receipt.scope='sales.call' and receipt.actor_id=$1
             and receipt.result->>'taskId' is not null
       ) c
       join tasks t on t.id::text=c.task_id
       ${taskRelationshipJoins}
       left join campaign_members m on m.id::text=substring(t.description from 'Campaign member: ([a-fA-F0-9-]{36})')
       where t.assigned_to=$1 and t.status<>'done' and t.due_date>$2::date
         and ${taskRelationshipScope}
       order by t.due_date,t.id`,
      [owner, day.date],
      db,
    );
    for (const row of followUps) {
      if (!allowedTask(ctx, row, row.id)) continue;
      found.push({
        key: "task:" + row.id,
        subject: subjectFor(row),
        sales_action: { stage: "task_due", work: { source: "task", id: row.id } },
        kind: "task",
        group: "my_actions",
        priority: 2,
        due: row.due,
        created: stamp(row.created),
        action_evidence_at: row.last_call,
        ...(["connected", "follow_up", "not_interested"].includes(row.call_outcome)
          ? { last_contact_at: localDay(row.last_call, day.zone) }
          : {}),
        label: displayRef(ctx, "Follow-up task", row.id),
        reason: "Promised follow-up after a recorded call",
        next: "Complete the follow-up and record the outcome.",
        owner: "You",
      });
    }
  }

  if (can(ctx, "quotes.view") && snapshot) {
    const quotes = await ownedExpiryCandidates(ctx, day, db, await snapshot.owned());
    for (const { family, quote, evidence, daysLeft, due } of quotes) {
      found.push({
        key: "quote:" + family + ":expiry",
        subject: subjectFor(quote),
        sales_action: quotationAction(
          "quote_expiry",
          family,
          { ...quote, brief_id: family },
          { source: "quote", id: quote.id },
          evidence.project ?? undefined,
        ),
        kind: "quote",
        group: "my_actions",
        priority: 2,
        due,
        created: stamp(evidence.issued),
        ...(evidence.last_call && { last_contact_at: localDay(evidence.last_call, day.zone) }),
        label:
          quote.number && /^Q[0-9]{5,16}(?:-[0-9a-z]{1,12})?$/i.test(quote.number)
            ? quote.number
            : displayRef(ctx, "Quote", quote.id),
        reason:
          daysLeft === 0
            ? "Quotation expires today"
            : `Quotation expires in ${daysLeft} ${daysLeft === 1 ? "day" : "days"}`,
        next: "Contact the client and record the call outcome plus the next dated step.",
        owner: "You",
      });
    }
  }

  return found;
};
