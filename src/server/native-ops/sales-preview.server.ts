import { AdminError } from "@/lib/admin/errors";
import { resolveDispatchableAgent } from "@/lib/agents";
import { nativeCutover } from "@/lib/native-cutover";
import { getBoundaryCrossed, isEngagementStale } from "@/lib/retention-sweep-utils";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { query, queryOne, type Queryable } from "@/server/db/neon.server";
import { loadAgentPolicies } from "@/server/repositories/agent-policy";
import { guard } from "./repository.server";
import { permitted, isOperator } from "./access.server";

export type Operation =
  | "qualify_lead"
  | "draft_reply"
  | "draft_quote"
  | "relationship_intelligence"
  | "score_renewal_risk";
export type Preview = {
  title: string;
  subject: string;
  lines: string[];
  draft?: string;
  href?: string;
};
function unavailable(): never {
  throw new AdminError("FORBIDDEN", "This record or action is unavailable");
}
function authorize(
  ctx: RequestAuthorization,
  subject: "account" | "engagement" | "lead",
  id: string,
  owner: string | null,
) {
  if (!owner || !permitted(ctx, subject, id, owner)) unavailable();
  if (
    owner !== ctx.actor.profileId &&
    !ctx.actor.directReportIds.includes(owner) &&
    !isOperator(ctx)
  )
    unavailable();
  requireResolvedCapability(ctx, "agents.run", {
    resourceType: subject,
    resourceId: id,
    ownerProfileId: owner,
  });
}
const interests = [
  { name: "webinar", pattern: /webinar|網上研討會|線上研討會/i },
  { name: "WhatsApp campaign", pattern: /whats\s*app/i },
  { name: "email campaign", pattern: /e-?mail|電郵/i },
  { name: "event", pattern: /event|活動/i },
  { name: "social media campaign", pattern: /social media|instagram|facebook/i },
];
const topics = (text: string) => interests.filter((i) => i.pattern.test(text)).map((i) => i.name);
export function replyText(text: string) {
  const topic = topics(text)[0];
  return (
    "Hello,\n\nThank you for getting in touch" +
    (topic ? " about your " + topic : "") +
    ". " +
    (topic === "webinar"
      ? "Could you share your preferred date, target audience and expected number of registrants? Will you also need reminders and an attendance report?"
      : "Could you share your main objective, target audience, preferred timing and budget range?") +
    "\n\nWe can then suggest a suitable scope for your review.\n\nBest regards,\nFimmick"
  );
}
// Only render suggestions. No CRM mutation, run creation, approval or external transport.
export async function salesPreview(
  ctx: RequestAuthorization,
  op: Operation,
  id: string,
  db?: Queryable,
): Promise<Preview> {
  if (!nativeCutover()) unavailable();
  guard(ctx, "agents.run");
  if (!resolveDispatchableAgent(op, await loadAgentPolicies(db)).dispatchable)
    throw new AdminError("CONFLICT", "This agent is paused");
  if (op === "relationship_intelligence") {
    const row = await queryOne<{
      name: string;
      account_owner: string | null;
      lifecycle_stage: string;
      last: string | null;
      next_action: string | null;
      relationship_health: string | null;
    }>(
      "select name,account_owner,lifecycle_stage,last_activity_at::date::text as last,next_action,relationship_health from accounts where id=$1",
      [id],
      db,
    );
    if (!row) unavailable();
    authorize(ctx, "account", id, row.account_owner);
    return {
      title: "Relationship brief",
      subject: row.name,
      lines: [
        "Lifecycle · " + (row.lifecycle_stage || "Unrecorded"),
        "Recorded health · " + (row.relationship_health ?? "Unrecorded"),
        row.last ? "Last activity · " + row.last : "No activity date recorded",
        row.next_action
          ? "Recorded next step · " + row.next_action
          : "Confirm the decision maker and agree on a next contact date.",
      ],
    };
  }
  if (op === "score_renewal_risk") {
    const e = await queryOne<{
      owner: string | null;
      status: string;
      renewal_date: string | null;
      last_touch_at: string | null;
      start_date: string;
      renewal_risk: string | null;
      today: string;
      updated: string;
    }>(
      "select owner,status,renewal_date::text,last_touch_at::text,start_date::text,renewal_risk,current_date::text today,updated_at::date::text updated from engagements where id=$1",
      [id],
      db,
    );
    if (!e) unavailable();
    authorize(ctx, "engagement", id, e.owner);
    const window = getBoundaryCrossed(e.renewal_date, e.today);
    const stale = isEngagementStale({
      lastTouchAt: e.last_touch_at,
      startDate: e.start_date,
      today: e.today,
    });
    return {
      title: "Renewal assessment",
      subject: "Engagement " + id.slice(0, 8),
      lines: [
        "Status · " + e.status,
        "Recorded risk · " + (e.renewal_risk ?? "Unscored") + " · Record updated " + e.updated,
        e.renewal_date
          ? "Renewal · " +
            e.renewal_date +
            (window === "overdue" ? " · Overdue" : window ? " · Within " + window + " days" : "")
          : "Confirm the renewal date.",
        e.last_touch_at ? "Last contact · " + e.last_touch_at.slice(0, 10) : "No contact recorded.",
        e.status !== "active"
          ? "Confirm the current contract status before any outreach."
          : stale
            ? "No recent touchpoint for at least 30 days. Check with the owner before following up."
            : window
              ? "Review renewal intent and scope with the account owner."
              : "No near-term renewal or inactivity signal detected.",
      ],
    };
  }
  const lead = await queryOne<{
    company_name: string;
    assigned_to: string | null;
    status: string;
    enquiry_text: string | null;
    contact: boolean;
  }>(
    "select company_name,assigned_to,status,enquiry_text,coalesce(nullif(trim(contact_email),''),nullif(trim(contact_phone),'')) is not null as contact from leads where id=$1",
    [id],
    db,
  );
  if (!lead) unavailable();
  authorize(ctx, "lead", id, lead.assigned_to);
  const subject = lead.company_name || "Lead " + id.slice(0, 8),
    text = lead.enquiry_text ?? "",
    scope = topics(text);
  const focus = scope.length
    ? "Enquiry mentions · " + scope.join(", ")
    : "Confirm the requested services.";
  if (op === "qualify_lead")
    return {
      title: "Lead qualification",
      subject,
      lines: [
        "Current stage · " + lead.status,
        focus,
        lead.contact
          ? "Contact details on file. Confirm the preferred channel."
          : "Ask for a contact method.",
        /budget|預算|HK\$|HKD/i.test(text)
          ? "Budget mentioned. Verify the amount and currency."
          : "Ask for the available budget.",
        /timeline|deadline|launch|by (?:next|the)|日期|時間/i.test(text)
          ? "Timing mentioned. Confirm the delivery date."
          : "Confirm the launch date and review timeline.",
        "Identify the decision maker and agree on what success looks like before qualifying.",
      ],
    };
  if (op === "draft_reply") {
    const busy = await queryOne(
      `select 1 from leads l where l.id=$1 and (
       exists(select 1 from agent_runs r where r.subject_type='lead' and r.subject_id=l.id and r.workflow_type='draft_reply' and r.status in ('running','waiting_approval'))
       or exists(select 1 from human_approvals a where a.context_data->>'lead_id'=l.id::text and a.status in ('pending','escalated') and a.superseded_by is null and (a.approval_type='reply_draft_review' or (a.approval_type='agent_action' and a.context_data->>'action'='propose_agent_dispatch' and a.context_data->>'workflow_type'='draft_reply')))
       or exists(select 1 from governed_reply_dispatches d join agent_runs r on r.id=d.agent_run_id where r.subject_id=l.id and d.state in ('queued','dispatching','accepted','unconfirmed'))
    )`,
      [id],
      db,
    );
    if (busy)
      throw new AdminError("CONFLICT", "A reply is already in progress. Check its review status.");
  }
  if (op === "draft_reply")
    return {
      title: "Reply draft",
      subject,
      lines: [
        focus,
        "Review the wording and contact permission with the owner. No message has been sent.",
      ],
      draft: replyText(text),
    };
  if (op !== "draft_quote") unavailable();
  requireResolvedCapability(ctx, "quotes.view", {});
  const rates = await query<{ service: string; currency: string; unit_price: string | null }>(
    "select service,currency,unit_price::text from pricing_templates where active order by service,id",
    [],
    db,
  );
  const matching = rates
    .filter((rate) => topics(rate.service).some((topic) => scope.includes(topic)))
    .slice(0, 6);
  const lines = matching.map(
    (r) =>
      r.service +
      " · " +
      (r.unit_price == null ? "Price required" : r.currency + " " + r.unit_price + " per unit"),
  );
  return {
    title: "Quote outline",
    subject,
    lines: [
      focus,
      ...(lines.length
        ? lines
        : ["No matching active rate. Select a catalogue service before pricing."]),
      "Confirm deliverables, units and dates. Any unlisted price or discount needs a reason and manager review.",
    ],
    href: "/quotes/new?leadId=" + encodeURIComponent(id),
  };
}
