import { visibleTasks } from "./briefing-inbox.server";
import { AdminError } from "@/lib/admin/errors";
import type { ClientBrief, ClientFact } from "@/lib/client-360";
import { localDay, type BriefingDay } from "@/lib/sales-briefing";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { query, type Queryable } from "@/server/db/neon.server";
import { campaignPilotEnabled } from "@/server/repositories/campaign-sessions";
import { readyBriefingReplies } from "@/server/read-models/requested-reply-drafts";
import { can } from "./access.server";
import { visible } from "./briefing-access.server";
import { handoffPlan, type ownedQuotes } from "./handoff.server";
import { issuedLabel } from "@/server/commands/guided-issuance-status.server";
import { followthroughStatus } from "@/server/commands/guided-quotation-followthrough.server";
import {
  optionalRevisionState,
  revisionEnabled,
} from "@/server/commands/guided-quotation-revision.server";
import { missingReviewerSql } from "./checks.server";
import {
  belongs,
  displayName,
  section,
  sourceRef,
  type Target,
  type Link,
} from "./client-360-access.server";

type Commercial = Awaited<ReturnType<typeof ownedQuotes>>;
type Dated = { id: string; at: string };

const words = (s: string) => s.replaceAll("_", " ");
export function taskCommitmentDetail(task: { status: string; due: string | null }) {
  return words(task.status) + (task.due ? " · Due " + task.due : " · No due date recorded");
}

export async function approvedReplyCommitments(
  ctx: RequestAuthorization,
  db: Queryable,
  day: BriefingDay,
) {
  if (!can(ctx, "approvals.view")) return [];
  const replies = await readyBriefingReplies(ctx, { ...day, since: "1970-01-01" }, db);
  return replies
    .filter((r) => visible(ctx, "agent_run", r.runId))
    .map((r) => ({
      leadId: r.leadId,
      source: sourceRef(ctx, "Reply", r.requestId),
      at: r.decidedAt,
      detail: "Approved wording available · delivery unconfirmed",
    }));
}
const ref = (value: string | null, backup: string) =>
  value && /^[A-Z0-9_-]{1,64}$/i.test(value) ? value : backup;
type Deal = Link &
  Dated & {
    account_id: string;
    name: string;
    stage: string;
    status: string;
    quote_id: string | null;
    contact_id: string | null;
    source_campaign_id: string | null;
  };
type WorkScope = {
  current: Commercial;
  activeQuotes: Set<string>;
  deals: Deal[];
  dealIds: Set<string>;
  projectIds: Set<string>;
};

// Client 360 reads a single target. Sessions batch the same checks across
// the accounts with related tasks in their authorized directory.
export async function clientWorkScopes(
  ctx: RequestAuthorization,
  db: Queryable,
  targets: Target[],
  all: Commercial,
) {
  const actor = ctx.actor.profileId;
  const scopes = new Map<string, WorkScope>();
  const commercialAccounts: string[] = [],
    deliveryAccounts: string[] = [];
  const canContact = (id: string | null) => !id || visible(ctx, "account_contact", id);
  for (const t of targets) {
    const account = t.kind === "account" ? t.id : null;
    const commercial = section(ctx, t, "commercial");
    if (account && commercial) commercialAccounts.push(account);
    if (account && section(ctx, t, "delivery_finance") && can(ctx, "engagements.view"))
      deliveryAccounts.push(account);
    const quotes = commercial
      ? all.filter((q) => belongs(t, q) && (!q.contact_account || q.contact_account === account))
      : [];
    const current = quotes.filter(
      (q) =>
        (!q.accepted_quote_id || q.accepted_quote_id === q.id) &&
        (!q.guided || !q.issued_version_id || q.issued_quote_id === q.id),
    );

    scopes.set(t.id, {
      current,
      activeQuotes: new Set(current.map((q) => q.id)),
      deals: [],
      dealIds: new Set(),
      projectIds: new Set(),
    });
  }
  const byAccount = new Map(targets.map((t) => [t.id, t]));
  if (commercialAccounts.length) {
    const deals = await query<Deal>(
      `
  select d.id,d.name,d.stage,d.status,d.updated_at as at,d.account_id,d.contact_id,d.lead_id,d.quote_id,d.source_campaign_id
  from deals d left join campaigns c on c.id=d.source_campaign_id
  where d.owner=$1 and d.account_id=any($2::uuid[])
  and (d.source_campaign_id is null or c.owner=$1) order by d.updated_at desc,d.id`,
      [actor, commercialAccounts],
      db,
    );
    for (const d of deals) {
      const t = byAccount.get(d.account_id)!;
      const scope = scopes.get(d.account_id)!;
      if (
        !belongs(t, d) ||
        !visible(ctx, "deal", d.id) ||
        !canContact(d.contact_id) ||
        (d.quote_id && !scope.activeQuotes.has(d.quote_id)) ||
        (d.source_campaign_id && !visible(ctx, "campaign", d.source_campaign_id))
      )
        continue;
      // Closed deals can still have active delivery work.
      scope.deals.push(d);
      scope.dealIds.add(d.id);
    }
  }
  if (deliveryAccounts.length) {
    const projects = await query<{
      id: string;
      account_id: string;
      deal_id: string | null;
      quote_id: string | null;
      contact_id: string | null;
    }>(
      "select id,account_id,deal_id,quote_id,contact_id from projects where owner=$1 and account_id=any($2::uuid[])",
      [actor, deliveryAccounts],
      db,
    );
    for (const p of projects) {
      const scope = scopes.get(p.account_id)!;
      if (
        visible(ctx, "project", p.id) &&
        canContact(p.contact_id) &&
        (!p.deal_id || scope.dealIds.has(p.deal_id)) &&
        (!p.quote_id || scope.activeQuotes.has(p.quote_id))
      )
        scope.projectIds.add(p.id);
    }
  }
  return scopes;
}

export function taskBelongsToClient(
  t: Target,
  r: Awaited<ReturnType<typeof visibleTasks>>[number],
  scope: WorkScope | undefined,
) {
  const account = t.kind === "account" ? t.id : null;
  if (
    (r.project_id && !scope?.projectIds.has(r.project_id)) ||
    (r.deal_id && !scope?.dealIds.has(r.deal_id)) ||
    r.accounts.some((id) => id && id !== account)
  )
    return false;
  if (r.account_id || r.lead_id || r.client_id) return belongs(t, r);
  return !!(r.deal_id || r.project_id);
}

export async function clientFacts(
  ctx: RequestAuthorization,
  db: Queryable,
  day: BriefingDay,
  t: Target,
  all: Commercial,
): Promise<ClientBrief> {
  const actor = ctx.actor.profileId;
  const account = t.kind === "account" ? t.id : null;
  const leads = t.leads.map((l) => l.id),
    clients = t.clients.map((c) => c.id);
  const commercial = section(ctx, t, "commercial"),
    delivery = section(ctx, t, "delivery_finance"),
    activity = section(ctx, t, "activity");
  const scope = (await clientWorkScopes(ctx, db, [t], all)).get(t.id)!;
  const { current, activeQuotes, projectIds } = scope;
  const result: ClientBrief = {
    ...t.choice,
    status: "brief",
    read_only: true,
    timezone: day.zone,
    as_of: day.now,
    stage: words(t.stage ?? "unknown"),
    interactions: [],
    commitments: [],
    opportunities: [],
    quotes: [],
    campaigns: [],
    job_sheets: [],
    renewals: [],
    suggested_question: "",
    guidance:
      "Use only visible evidence. A missing item is not proof of absence. Each opportunity has its own stage. Verify the intended one before follow-up.",
  };
  const facts = (source: string, at: string, detail: string): ClientFact => ({
    source,
    date: /^\d{4}-\d\d-\d\d$/.test(at) ? at : localDay(at, day.zone),
    detail,
  });
  const events: { time: number; fact: ClientFact }[] = [];
  function event(source: string, at: string | null, detail: string) {
    if (at && Date.parse(at) <= Date.parse(day.now))
      events.push({ time: Date.parse(at), fact: facts(source, at, detail) });
  }
  const idLabel = (name: string, id: string) => sourceRef(ctx, name, id);
  const canContact = (id: string | null) => !id || visible(ctx, "account_contact", id);
  for (const d of scope.deals) {
    if (d.status !== "open" || ["won", "lost"].includes(d.stage)) continue;
    result.opportunities.push({
      ...facts(idLabel("Opportunity", d.id), d.at, displayName(d.name, "Open opportunity")),
      stage: words(d.stage),
    });
  }
  // A salesperson can discuss the commercial stage without seeing any underlying prices or internal review text.
  const missing =
    can(ctx, "approvals.view") &&
    current.some((q) => q.guided && (q.status === "draft" || q.status === "revised"))
      ? new Set((await query<{ id: string }>(missingReviewerSql(), [actor], db)).map((q) => q.id))
      : new Set<string>();
  let routing = false;
  for (const q of current) {
    const number = ref(q.number, idLabel("Quote", q.id));
    const blocked = missing.has(q.id);
    routing ||= blocked;
    const followed = q.issue_stage === "issued" ? await followthroughStatus(db, actor, q.id) : null;
    let quoteStage =
      followed?.stage === "send_required"
        ? issuedLabel
        : followed?.stage === "awaiting_response"
          ? "Sent recorded by Sales · awaiting client response"
          : followed?.stage === "follow_up_due"
            ? "Quotation follow-up due"
            : followed?.stage === "changes_requested"
              ? "Client requested changes"
              : followed?.stage === "acceptance_pending"
                ? "Client indicated acceptance · Accounting verification required"
                : followed?.stage === "declined"
                  ? "Client declined"
                  : followed?.stage === "wrong_contact"
                    ? "Contact needs review"
                    : followed?.stage === "reconcile"
                      ? "Quotation send needs reconciliation"
                      : q.issue_stage === "issued"
                        ? issuedLabel
                        : words(q.issue_stage ?? q.status);
    if (q.guided && revisionEnabled()) {
      const revision = await optionalRevisionState(db, actor, q.id);
      if (revision) {
        const originalNumber = revision.original?.number ?? q.number ?? "original quotation";
        const replacement = revision.replacement as {
          quoteId?: string;
          number?: string | null;
        } | null;
        const replacementNumber = replacement?.number ?? "linked replacement";
        const isReplacement = replacement?.quoteId === q.id;
        if (revision.status === "editable_new")
          quoteStage = "Client requested changes · replacement not prepared";
        else if (revision.status === "editable_draft")
          quoteStage = isReplacement
            ? `Replacement draft for ${originalNumber} · saved by Sales · not approved or issued`
            : `Original issued · eligible for acceptance while valid · ${replacementNumber} saved as replacement draft`;
        else if (revision.status === "rejected")
          quoteStage = isReplacement
            ? "Changes requested · replacement returned by assigned manager"
            : `Original issued · eligible for acceptance while valid · ${replacementNumber} rejected by assigned manager`;
        else if (revision.status === "pending_review")
          quoteStage = isReplacement
            ? "Replacement awaiting manager review · not approved or issued"
            : `Original issued · eligible for acceptance while valid · ${replacementNumber} awaiting manager review`;
        else if (revision.status === "approved_unissued")
          quoteStage = isReplacement
            ? "Replacement approved internally · not issued"
            : `Original issued · eligible for acceptance while valid · ${replacementNumber} approved but unissued`;
        else if (revision.status === "change_order_required")
          quoteStage = isReplacement
            ? "Proposed replacement · change-order review required · not issued"
            : "Original accepted · proposed replacement requires change-order review and will not be issued";
      }
    }
    result.quotes.push(
      facts(number, q.updated_at, quoteStage + (blocked ? " · No eligible manager assigned" : "")),
    );
    if (q.status !== "accepted" || !delivery || !can(ctx, "job_sheets.view")) continue;
    try {
      const handoff = await handoffPlan(ctx, q.id, db);
      if (!handoff.sheet) continue;
      const gaps = handoff.checks.filter((c) => !c.ok).map((c) => c.label);
      result.job_sheets.push(
        facts(
          ref(handoff.sheet, "Job sheet") + " · " + number,
          day.date,
          handoff.title + (gaps.length ? " · Check " + gaps.join(", ") : ""),
        ),
      );
    } catch (err) {
      if (!(err instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(err.code)))
        throw err;
    }
  }
  if (delivery && can(ctx, "tasks.view")) {
    const rows = await visibleTasks(ctx, db, null);
    for (const r of rows) {
      if (!taskBelongsToClient(t, r, scope)) continue;
      result.commitments.push(facts(idLabel("Task", r.id), r.created, taskCommitmentDetail(r)));
    }
  }
  const engagements =
    clients.length && commercial && can(ctx, "engagements.view")
      ? await query<
          Dated & {
            lead_id: string | null;
            quote_id: string | null;
            due: string | null;
            status: string;
            client_id: string;
          }
        >(
          "select id,updated_at as at,renewal_date::text due,status,lead_id,quote_id,client_id from engagements where owner=$1 and client_id=any($2::uuid[]) order by renewal_date nulls last,id",
          [actor, clients],
          db,
        )
      : [];
  const engagementIds = new Set<string>();
  for (const e of engagements) {
    if (
      !visible(ctx, "engagement", e.id) ||
      (e.lead_id && !leads.includes(e.lead_id)) ||
      (e.quote_id && !activeQuotes.has(e.quote_id))
    )
      continue;
    engagementIds.add(e.id);
    if (e.status === "active" && e.due)
      result.renewals.push(
        facts(
          idLabel("Engagement", e.id),
          e.at,
          (e.due < day.date ? "Renewal date passed · " : "Renews · ") + e.due,
        ),
      );
  }
  if (activity && can(ctx, "engagements.view") && (account || clients.length)) {
    const rows = await query<
      Dated & {
        kind: string;
        engagement_id: string | null;
        contact_id: string | null;
        project_id: string | null;
        type: string;
      }
    >(
      `
    select t.id,t.occurred_at as at,'touchpoint' kind,t.engagement_id,t.contact_id,null::uuid project_id,t.type
    from touchpoints t left join client_contacts cc on cc.id=t.contact_id
    where t.client_id=any($1::uuid[]) and (t.contact_id is null or cc.client_id=t.client_id)
    union all
    select s.id,s.occurred_at,'success_touchpoint',null::uuid,s.contact_id,s.project_id,s.touchpoint_type
    from success_touchpoints s where s.account_id=$2`,
      [clients, account],
      db,
    );
    for (const r of rows) {
      if (
        !visible(ctx, r.kind, r.id) ||
        (r.engagement_id && !engagementIds.has(r.engagement_id)) ||
        (r.project_id && !projectIds.has(r.project_id))
      )
        continue;
      if (
        r.contact_id &&
        !visible(ctx, r.kind === "touchpoint" ? "client_contact" : "account_contact", r.contact_id)
      )
        continue;
      event(idLabel("Touchpoint", r.id), r.at, words(r.type));
    }
  }
  if (activity && campaignPilotEnabled() && can(ctx, "campaigns.view")) {
    const members = t.leads.flatMap((l) => (l.member ? [l.member] : []));
    const campaigns = t.leads.flatMap((l) => (l.linked_campaign ? [l.linked_campaign] : []));
    const rows = await query<
      Dated & {
        name: string;
        campaign_id: string;
        member_id: string | null;
        registered_at: string | null;
        attended_at: string | null;
        registration: string | null;
        attendance: string | null;
        unresolved: boolean;
        contact_id: string | null;
        linked_lead: string | null;
      }
    >(
      `
    select c.id,c.name,c.id campaign_id,m.id member_id,m.contact_id,link.lead_id linked_lead,p.registration,p.attendance,p.unresolved,
      coalesce(p.attendance_at,p.registration_at,m.last_event_at,m.updated_at,c.updated_at) as at,
    p.registration_at registered_at,p.attendance_at attended_at
    from campaigns c left join campaign_members m on m.campaign_id=c.id and (m.account_id=$2 or m.id=any($3::uuid[]) or
      exists(select 1 from sales_consultation_leads l where l.member_id=m.id and l.lead_id=any($5::uuid[]) and l.created_by=$1))
    left join campaign_participation p on p.member_id=m.id and p.campaign_id=c.id
    left join sales_consultation_leads link on link.member_id=m.id
    where c.owner=$1 and (m.id is not null or c.id=any($4::uuid[])) and (m.account_id is null or m.account_id=$2)
     and (m.follow_up_owner is null or m.follow_up_owner=$1) order by at desc,c.id`,
      [actor, account, members, campaigns, leads],
      db,
    );
    const grouped = new Map<string, { source: string; at: string; statuses: Set<string> }>();
    for (const r of rows) {
      if (
        !visible(ctx, "campaign", r.id) ||
        (r.member_id && !visible(ctx, "campaign_member", r.member_id)) ||
        !canContact(r.contact_id) ||
        (r.linked_lead && !leads.includes(r.linked_lead))
      )
        continue;
      const group = grouped.get(r.id) ?? {
        source: displayName(r.name, "Campaign"),
        at: r.at,
        statuses: new Set<string>(),
      };
      const status = r.unresolved
        ? "Participation unresolved"
        : r.registration === "cancelled"
          ? "Registration cancelled"
          : r.attendance === "attended"
            ? "Attendance confirmed"
            : r.attendance === "no_show"
              ? "No-show recorded"
              : r.registration === "registered"
                ? "Registration confirmed"
                : "Campaign linked";
      group.statuses.add(status);
      grouped.set(r.id, group);
      if (!r.unresolved && r.registration === "registered") {
        event(group.source, r.registered_at, "Registration confirmed");
      }
      if (status === "Attendance confirmed") event(group.source, r.attended_at, status);
    }
    result.campaigns = [...grouped.values()].map((r) =>
      facts(r.source, r.at, [...r.statuses].join(" · ")),
    );
  }
  if (activity && leads.length && can(ctx, "approvals.view")) {
    const replies = await approvedReplyCommitments(ctx, db, day);
    for (const r of replies)
      if (leads.includes(r.leadId)) result.commitments.push(facts(r.source, r.at, r.detail));
  }
  const seen = new Set<string>();
  for (const entry of events.sort((a, b) => b.time - a.time)) {
    const key = JSON.stringify(entry.fact);
    if (seen.has(key)) continue;
    seen.add(key);
    result.interactions.push(entry.fact);
    if (result.interactions.length === 3) break;
  }
  result.suggested_question = result.commitments.length
    ? "Which outstanding commitment should we address first?"
    : result.opportunities.length > 1
      ? "Which opportunity should we focus on in this meeting?"
      : routing
        ? "What scope and timing should we confirm before internal review?"
        : result.renewals.length
          ? "What would you like to change for the next renewal?"
          : "What outcome would make the next conversation useful?";
  return result;
}
