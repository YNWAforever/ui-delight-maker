import type {
  ActionCandidate,
  SalesActionAmount,
  SalesActionKind,
  SalesActionLink,
  SalesActionStage,
  SalesActionUrgency,
} from "@/lib/sales-actions";
import type { BriefingDay, Signal } from "@/lib/sales-briefing";
import { salesCallLogEnabled } from "@/lib/sales-call-log";
import { leadConfig } from "@/server/mcp/lead-draft-access.server";
import { can } from "./access.server";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { refFor } from "./briefing-access.server";

type Evidence = NonNullable<Signal["sales_action"]>;
type OwnedValue = {
  id: string;
  brief_id: string | null;
  total_value: number | null;
  currency: string | null;
};

function validAmount(amount: SalesActionAmount | undefined) {
  return amount &&
    Number.isFinite(amount.value) &&
    amount.value >= 0 &&
    /^[A-Z]{3}$/.test(amount.currency)
    ? { currency: amount.currency, value: amount.value }
    : undefined;
}

/** Only pass the exact visible quote. A family match alone cannot select a version. */
export function quotationAction(
  stage: SalesActionStage,
  family: string,
  quote?: OwnedValue,
  work: Evidence["work"] = quote && { source: "quote", id: quote.id },
  projectId?: string,
): Evidence {
  const amount =
    quote && (quote.brief_id ?? quote.id) === family && quote.total_value !== null && quote.currency
      ? validAmount({ currency: quote.currency, value: quote.total_value })
      : undefined;
  return {
    stage,
    family,
    ...(amount && { amount }),
    ...(work && { work }),
    ...(projectId && uuid.test(projectId) && { project_id: projectId }),
  };
}

type Rule = {
  kind: SalesActionKind;
  owner: "You" | "Manager" | "Accounting" | "Client";
  order: number;
  link?: {
    field: keyof Pick<
      Signal,
      | "approval_review_url"
      | "proposal_promotion_url"
      | "manager_url"
      | "conversion_url"
      | "issue_url"
      | "send_url"
      | "outcome_url"
      | "revision_url"
      | "accounting_url"
    >;
    route: string;
    label: string;
    audience: SalesActionLink["audience"];
    unavailable: string;
  };
};

// Lower order wins within a family. Urgency is evaluated separately.
const rules: Record<SalesActionStage, Rule> = {
  task_due: { kind: "task", owner: "You", order: 0 },
  stale_lead_followup: { kind: "lead", owner: "You", order: 0 },
  callback_outcome_review: {
    kind: "task",
    owner: "You",
    order: 0,
    link: {
      field: "outcome_url",
      route: "callback-outcome-review",
      label: "Record callback outcome",
      audience: "you",
      unavailable: "Ask Sasha to prepare the callback outcome for browser review.",
    },
  },
  lead_review: { kind: "lead", owner: "You", order: 0 },
  consultation_followup: { kind: "consultation", owner: "You", order: 0 },
  reply_review: { kind: "reply", owner: "You", order: 0 },
  renewal_review: { kind: "renewal", owner: "You", order: 0 },
  account_inactive: { kind: "inactivity", owner: "You", order: 0 },
  draft_review: { kind: "quote", owner: "You", order: 100 },
  submission_review: {
    kind: "quote",
    owner: "You",
    order: 90,
    link: {
      field: "approval_review_url",
      route: "guided-quote-submission",
      label: "Review and submit for approval",
      audience: "you",
      unavailable: "Check the current review and your submission access.",
    },
  },
  proposal_choice_review: {
    kind: "proposal",
    owner: "You",
    order: 85,
    link: {
      field: "proposal_promotion_url",
      route: "proposal-option-promotion",
      label: "Continue option confirmation",
      audience: "you",
      unavailable: "Check the prepared option confirmation with Sasha.",
    },
  },
  manager_waiting: {
    kind: "review",
    owner: "Manager",
    order: 80,
    link: {
      field: "manager_url",
      route: "guided-quote-approval",
      label: "Manager review",
      audience: "manager",
      unavailable: "Wait for the assigned manager’s decision.",
    },
  },
  pdf_review: {
    kind: "quote",
    owner: "You",
    order: 70,
    link: {
      field: "conversion_url",
      route: "guided-quotation-conversion",
      label: "Review official quotation",
      audience: "you",
      unavailable: "Check the approved quotation and PDF status.",
    },
  },
  issuance_review: {
    kind: "quote",
    owner: "You",
    order: 60,
    link: {
      field: "issue_url",
      route: "guided-quotation-issue",
      label: "Review and issue quotation",
      audience: "you",
      unavailable: "Check the current version and issuance authorization.",
    },
  },
  manual_send: {
    kind: "quote",
    owner: "You",
    order: 50,
    link: {
      field: "send_url",
      route: "guided-quotation-send",
      label: "Record manual send",
      audience: "you",
      unavailable: "Check the issued version and manual send record.",
    },
  },
  client_waiting: { kind: "quote", owner: "Client", order: 40 },
  quote_expiring: { kind: "quote", owner: "You", order: 30 },
  quote_expiry: { kind: "quote", owner: "You", order: 95 },
  outcome_review: {
    kind: "quote",
    owner: "You",
    order: 30,
    link: {
      field: "outcome_url",
      route: "guided-quotation-outcome",
      label: "Record client outcome",
      audience: "you",
      unavailable: "Review the current follow-up and contact details.",
    },
  },
  revision_review: {
    kind: "quote",
    owner: "You",
    order: 20,
    link: {
      field: "revision_url",
      route: "guided-quotation-revision",
      label: "Review and revise quotation",
      audience: "you",
      unavailable: "Review the requested changes in the quotation workspace.",
    },
  },
  accounting_waiting: {
    kind: "handoff",
    owner: "Accounting",
    order: 10,
    link: {
      field: "accounting_url",
      route: "renewal-acceptance",
      label: "Accounting review",
      audience: "accounting",
      unavailable: "Wait for Accounting to verify the client evidence.",
    },
  },
  blocked_review: { kind: "review", owner: "You", order: 0 },
};

const origin = "https://clientops-uat-20260930.vercel.app";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function allowedLink(signal: Signal, rule: Rule, now: string): SalesActionLink | undefined {
  const definition = rule.link;
  if (!definition) return;
  const { field, route, label, audience } = definition;
  const url = signal[field];
  if (
    typeof url !== "string" ||
    !url.startsWith(origin + "/api/" + route + "?") ||
    /[\s#]/.test(url)
  )
    return;
  const params = new URL(url).searchParams;
  const id = params.get("id");
  if (!id || !uuid.test(id)) return;
  if (field === "manager_url" && signal.approval_id !== undefined && signal.approval_id !== id)
    return;
  if (
    field === "approval_review_url" &&
    signal.approval_review_expires_at !== undefined &&
    !(Date.parse(signal.approval_review_expires_at) > Date.parse(now))
  )
    return;
  if (
    field === "proposal_promotion_url" &&
    !(
      signal.proposal_promotion_expires_at &&
      Date.parse(signal.proposal_promotion_expires_at) > Date.parse(now)
    )
  )
    return;
  if (audience === "accounting") {
    if (params.size !== 2 || !uuid.test(params.get("version") ?? "")) return;
  } else if (params.size !== 1) return;
  return { label, url, audience };
}

function urgency(
  waiting: boolean,
  due: string | null,
  today: string,
  link?: SalesActionLink,
): SalesActionUrgency {
  if (waiting) return "waiting";
  if (due) return due <= today ? "due_now" : "upcoming";
  return link ? "ready_now" : "needs_review";
}

export function catalogActionCandidates(
  ctx: RequestAuthorization,
  day: BriefingDay,
  signals: readonly Signal[],
  referenceFor: typeof refFor = refFor,
  sources?: Map<ActionCandidate, Signal>,
): ActionCandidate[] {
  const { actor } = ctx;
  if (
    actor.status !== "active" ||
    actor.role !== "sales" ||
    actor.profileId !== ctx.session.profile.id
  )
    return [];
  const result: ActionCandidate[] = [];
  for (const signal of signals) {
    const evidence = signal.sales_action;
    const evidenceAt = signal.action_evidence_at ?? signal.created;
    if (!evidence || !Object.hasOwn(rules, evidence.stage) || !(Date.parse(evidenceAt) > 0))
      continue;
    const { stage } = evidence;
    // Independent work cannot inherit a quotation amount or participate in
    // family selection, even if a malformed signal happens to carry both.
    const commercial = ["quote", "review", "handoff", "proposal"].includes(rules[stage].kind);
    const family = commercial ? evidence.family : undefined;
    const followUp = signal.follow_up_due ?? signal.due;
    const early =
      (stage === "client_waiting" || stage === "outcome_review") &&
      !!followUp &&
      followUp > day.date;
    const locallyDue =
      (stage === "outcome_review" || stage === "blocked_review") &&
      !!followUp &&
      followUp <= day.date &&
      signal.owner === "Client" &&
      signal.group === "waiting_on_others";
    const rule = rules[early ? "client_waiting" : stage];
    const due =
      early || locallyDue || stage === "client_waiting" || stage === "outcome_review"
        ? followUp
        : signal.due;
    const blocked = stage === "blocked_review";
    const otherReviewer =
      blocked &&
      !locallyDue &&
      (signal.owner === "Authorized reviewer" || signal.group === "waiting_on_others");
    const owner = otherReviewer ? signal.owner : rule.owner;
    const waiting = owner !== "You";
    const group = waiting ? "waiting_on_others" : "my_actions";
    const mismatch =
      !early && !locallyDue && !blocked && (signal.owner !== owner || signal.group !== group);
    // Keep a later unusable stage in the family comparison, so it cannot
    // hand control back to a stale button from an earlier stage.
    if (mismatch && !family) continue;
    const link = mismatch
      ? undefined
      : stage === "quote_expiry" && evidence.work?.source === "quote" && uuid.test(evidence.work.id)
        ? { label: "Open quotation", url: "/quotes/" + evidence.work.id, audience: "you" as const }
        : allowedLink(signal, rule, day.now);
    const amount = family && !mismatch ? validAmount(evidence.amount) : undefined;
    const projectUrl =
      evidence.project_id && uuid.test(evidence.project_id)
        ? "/sales-projects/" + evidence.project_id
        : undefined;
    const callTarget =
      !mismatch &&
      salesCallLogEnabled() &&
      leadConfig()?.owner === actor.profileId &&
      can(ctx, "tasks.create") &&
      [
        "lead_review",
        "stale_lead_followup",
        "renewal_review",
        "account_inactive",
        "quote_expiry",
      ].includes(stage) &&
      evidence.work &&
      ["lead", "engagement", "quote"].includes(evidence.work.source)
        ? (evidence.work.source as "lead" | "engagement" | "quote")
        : undefined;
    const restriction = blocked && signal.owner === "Authorized reviewer";
    const next =
      locallyDue && link
        ? "Record the client outcome from the follow-up conversation."
        : mismatch
          ? "Check the current owner and permissions."
          : early
            ? "Follow up on " + due + "."
            : blocked && !restriction && signal.kind === "quote"
              ? "Check the current quotation and resolve the blocker before proceeding."
              : rule.link &&
                  !link &&
                  (stage !== "proposal_choice_review" ||
                    signal.proposal_promotion_url !== undefined)
                ? stage === "callback_outcome_review" && signal.outcome_url !== undefined
                  ? "Refresh your briefing to check the callback review."
                  : rule.link.unavailable
                : signal.next;
    const candidate: ActionCandidate = {
      reference: referenceFor(actor.profileId, signal.key),
      source_key: signal.key,
      ...(family && { family }),
      evidence_at: evidenceAt,
      // A replacement outranks its predecessor. Change orders stop both.
      stage_order: restriction ? 0 : rule.order + (signal.replacement_status ? 0 : 100),
      kind: rule.kind,
      owner,
      group,
      title: signal.label,
      reason: locallyDue
        ? "Quotation follow-up due"
        : early
          ? "Sent recorded by Sales · awaiting client response"
          : signal.reason,
      next,
      due,
      // Task 1 derives age and why_now when supplied the same snapshot calendar.
      age_days: 0,
      urgency: urgency(waiting, due, day.date, link),
      ...(amount && { amount }),
      ...(signal.last_contact_at && { last_contact: signal.last_contact_at }),
      ...(callTarget && { call_log_target: callTarget }),
      ...(evidence.work?.source === "engagement" && { engagement_id: evidence.work.id }),
      ...(link && { link }),
      ...(projectUrl && { project_url: projectUrl }),
    };
    result.push(candidate);
    sources?.set(candidate, signal);
  }
  return result;
}
