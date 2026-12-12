import { SLA_HOURS } from "@/lib/approval-sla";
import { AdminError } from "@/lib/admin/errors";
import { localDay, type Signal } from "@/lib/sales-briefing";
import { query } from "@/server/db/neon.server";
import { salesEnabled } from "@/server/commands/sales-brief.server";
import { eligibleReviewer } from "@/server/commands/sales-guard.server";
import { can, permitted } from "./access.server";
import { handoffPlan, ownedQuotes } from "./handoff.server";
import { renewalFindings } from "./renewal.server";
import {
  allowedLead,
  visible,
  label,
  stamp,
  leadColumns,
  leadScope,
  ownedLeadLinks,
  type Reader,
  type LeadLinks,
} from "./briefing-access.server";

export const renewals: Reader = async (ctx, day, db) => {
  if (!can(ctx, "engagements.view") || !can(ctx, "accounts.view")) return [];
  const rows = await renewalFindings(ctx, db, day.date);
  return rows
    .filter((f) => visible(ctx, "engagement", f.subjectId) && visible(ctx, "client", f.targetId))
    .map<Signal>((f) => {
      const inactive = f.rule === "inactive_touch",
        overdue = f.rule === "renewal_overdue";
      return {
        key: "engagement:" + f.evidence,
        kind: inactive ? "inactivity" : "renewal",
        group: "my_actions",
        priority: overdue ? 1 : 4,
        created: stamp(f.observed),
        due: inactive ? null : f.renewalDate,
        label: label(f.label, "Engagement"),
        reason: inactive
          ? "No recorded contact for 30 days"
          : overdue
            ? "Renewal overdue"
            : "Renewal within " + f.rule.split("_")[1] + " days",
        next: inactive
          ? "Check recent contact and agree on a follow-up."
          : "Confirm renewal intent and next steps with the account owner.",
        owner: "You",
      };
    });
};

type Approval = {
  id: string;
  status: string;
  created: string;
  reviewer: string | null;
  role: string | null;
  quote: string | null;
  lead: string | null;
  run: string | null;
  title: string | null;
  kind: string;
  requester: string | null;
};
const quoteLabel = (value: string | null, fallback: string) =>
  value && /^Q[0-9A-Z-]{1,64}$/i.test(value) ? value : label(value, fallback);
const roleName = (role: string | null) =>
  ({
    sales: "Sales",
    manager: "Manager",
    accounting: "Accounting",
    admin: "Administrator",
    super_admin: "Administrator",
  })[role ?? ""] ?? "Reviewer";

export const commercial: Reader = async (ctx, day, db) => {
  const id = ctx.actor.profileId;
  const quotes =
    salesEnabled() && can(ctx, "quotes.view") ? await ownedQuotes(ctx, undefined, db) : [];
  const quoteMap = new Map(quotes.map((q) => [q.id, q]));
  const approvals = can(ctx, "approvals.view")
    ? await query<Approval & LeadLinks>(
        `
 select a.id,a.status,a.created_at created,a.assigned_to reviewer,p.role,a.approval_type kind,
 coalesce(a.requested_by_profile_id,a.requested_by) requester,
 case when a.approval_type='quote_send' then a.context_data->>'quote_id' when r.subject_type='quote' then r.subject_id::text end quote,
 l.id lead,r.id run,l.company_name title,${leadColumns}
 from human_approvals a left join profiles p on a.assigned_to=p.id and p.status='active'
 left join agent_runs r on r.id=a.agent_run_id
 left join leads l on (r.subject_type='lead' and r.subject_id=l.id) or
 (r.id is null and a.approval_type='agent_action' and a.context_data->>'lead_id'=l.id::text)
 ${ownedLeadLinks}
 where a.status in ('pending','escalated') and a.superseded_by is null
 and (a.assigned_to=$1 or coalesce(a.requested_by_profile_id,a.requested_by)=$1 or l.assigned_to=$1 or r.created_by=$1 or a.context_data->>'quote_id'=any($2::text[]))
 and (l.id is null or (l.assigned_to=$1 and ${leadScope}))
 order by a.created_at desc,a.id`,
        [id, [...quoteMap.keys()]],
        db,
      )
    : [];
  const results: Signal[] = [];
  const families = new Set<string>();
  for (const a of approvals) {
    const q = a.quote ? quoteMap.get(a.quote) : null;
    if (!q && (!a.lead || !allowedLead(ctx, a, a.lead))) continue;
    if (a.quote && !q) continue;
    if (a.run && !visible(ctx, "agent_run", a.run)) continue;
    if (!permitted(ctx, "human_approval", a.id, a.reviewer ?? id)) continue;
    if (
      q &&
      ((q.accepted_quote_id && q.accepted_quote_id !== q.id) ||
        q.status === "accepted" ||
        q.status === "expired" ||
        q.status === "rejected")
    )
      continue;
    const family = q?.brief_id ?? q?.id;
    if (family && families.has(family)) continue;
    if (family) families.add(family);
    const requested = a.status === "escalated",
      mine = requested || a.reviewer === id;
    const deadline = Date.parse(a.created) + SLA_HOURS * 3600000;
    const late = !requested && Date.parse(day.now) >= deadline;
    const owner = mine ? "You" : a.reviewer ? roleName(a.role) : "Reviewer assignment";
    results.push({
      key: family ? "quote:" + family + ":review" : "review:" + a.id,
      kind: "review",
      label: quoteLabel(q?.number ?? a.title, "Review"),
      group: mine ? "my_actions" : "waiting_on_others",
      reason: requested ? "Changes requested" : late ? "Review overdue" : "Pending review",
      priority: late ? 1 : 2,
      created: stamp(a.created),
      due: requested ? null : localDay(new Date(deadline), day.zone),
      owner,
      next: requested
        ? "Review the feedback before preparing a revision."
        : mine
          ? "Review the request in the authorized approval queue."
          : late
            ? "Follow up with the reviewer. No decision has been recorded."
            : "Wait for the reviewer’s decision.",
    });
  }
  for (const q of quotes) {
    const family = q.brief_id ?? q.id;
    if (families.has(family) || q.status === "expired" || q.status === "rejected") continue;
    if (q.accepted_quote_id && q.accepted_quote_id !== q.id) continue;
    if (q.guided && q.issued_version_id && q.issued_quote_id !== q.id) continue;
    const common = {
      priority: 2 as const,
      group: "my_actions" as const,
      owner: "You",
      created: stamp(q.updated_at),
      due: null,
      label: quoteLabel(q.number, "Quote " + q.id.slice(0, 8)),
    };
    if (q.guided && (q.status === "draft" || q.status === "revised")) {
      if (!can(ctx, "approvals.view")) continue;
      // A hidden request must never become an apparent missing-manager blocker.
      const bound = await db.query(
        "select 1 from human_approvals where status in ('pending','escalated') and superseded_by is null and approval_type='quote_send' and context_data->>'quote_id'=$1",
        [q.id],
      );
      if (bound.rows.length || (await eligibleReviewer(db, id, q.id))) continue;
      results.push({
        ...common,
        key: "quote:" + family + ":routing",
        kind: "quote",
        reason: "No eligible manager assigned",
        next: "Ask an administrator to check the reporting line before submission.",
      });
      families.add(family);
    } else if (q.status === "accepted" && can(ctx, "job_sheets.view")) {
      try {
        const plan = await handoffPlan(ctx, q.id, db);
        if (
          ["Accounting accepted", "Job sheet cancelled", "Ready for Accounting review"].includes(
            plan.title,
          )
        )
          continue;
        results.push({
          ...common,
          key: "quote:" + family + ":handoff",
          kind: "handoff",
          reason: plan.title,
          next: plan.next,
        });
        families.add(family);
      } catch (error) {
        if (!(error instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(error.code)))
          throw error;
      }
    }
  }
  return results;
};
