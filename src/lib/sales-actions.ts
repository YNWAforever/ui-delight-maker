import { getBusinessDateKey } from "./business-date";

export type SalesActionKind =
  | "task"
  | "renewal"
  | "inactivity"
  | "review"
  | "quote"
  | "proposal"
  | "handoff"
  | "reply"
  | "consultation"
  | "lead";

export type SalesActionUrgency = "due_now" | "ready_now" | "needs_review" | "upcoming" | "waiting";

export type SalesActionLink = {
  label: string;
  url: string;
  audience: "you" | "manager" | "accounting";
};

export type SalesActionAmount = { currency: string; value: number };

export type SalesAction = {
  reference: string;
  title: string;
  kind: SalesActionKind;
  reason: string;
  next: string;
  group: "my_actions" | "waiting_on_others";
  owner: string;
  due: string | null;
  age_days: number;
  urgency: SalesActionUrgency;
  why_now: string;
  amount?: SalesActionAmount;
  last_contact?: string;
  call_log_target?: "lead" | "engagement" | "quote";
  engagement_id?: string;
  link?: SalesActionLink;
  project_url?: string;
};

export type SalesActionPage = {
  read_only: true;
  as_of: string;
  local_date: string;
  timezone: string;
  partial: boolean;
  unavailable_sources: string[];
  total: number;
  page: number;
  next_page: number | null;
  items: SalesAction[];
  notice?: string;
  call_logging?: boolean;
};

/** Internal evidence stages shared with the server catalogue. */
export type SalesActionStage =
  | "task_due"
  | "callback_outcome_review"
  | "stale_lead_followup"
  | "quote_expiry"
  | "lead_review"
  | "consultation_followup"
  | "reply_review"
  | "renewal_review"
  | "account_inactive"
  | "draft_review"
  | "submission_review"
  | "proposal_choice_review"
  | "manager_waiting"
  | "pdf_review"
  | "issuance_review"
  | "manual_send"
  | "client_waiting"
  | "quote_expiring"
  | "outcome_review"
  | "revision_review"
  | "accounting_waiting"
  | "blocked_review";

export type ActionCandidate = Omit<SalesAction, "why_now"> & {
  source_key: string;
  family?: string;
  stage_order: number;
  evidence_at: string;
};

type ActionCalendar = { as_of: string; timezone: string | null };

const urgencyOrder: Record<SalesActionUrgency, number> = {
  due_now: 0,
  ready_now: 1,
  needs_review: 2,
  upcoming: 3,
  waiting: 4,
};

const singapore = "Asia/Singapore";

function localCalendar({ as_of, timezone }: ActionCalendar) {
  const asOf = new Date(as_of);
  let zone = timezone || singapore;
  try {
    return { today: getBusinessDateKey(asOf, zone), zone };
  } catch {
    zone = singapore;
    return { today: getBusinessDateKey(asOf, zone), zone };
  }
}

// Treat date-only values as calendar days so DST does not affect the difference.
const daysBetween = (end: string, start: string) =>
  (Date.parse(end + "T00:00:00Z") - Date.parse(start + "T00:00:00Z")) / 86_400_000;

function whyNow({ urgency, due }: ActionCandidate, today?: string): string {
  switch (urgency) {
    case "due_now": {
      if (!today || !due) return "Due now";
      const days = daysBetween(today, due);
      if (days === 0) return "Due today";
      return days > 0 ? `Overdue by ${days} ${days === 1 ? "day" : "days"}` : "Due now";
    }
    case "ready_now":
      return "Ready for your next step";
    case "needs_review":
      return "Needs your review";
    case "upcoming":
      return due ? `Upcoming on ${due}` : "Upcoming";
    case "waiting":
      return due ? `Waiting until ${due}` : "Waiting on others";
  }
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const compareEvidence = (a: ActionCandidate, b: ActionCandidate) =>
  Date.parse(a.evidence_at) - Date.parse(b.evidence_at);

function compareFamily(a: ActionCandidate, b: ActionCandidate) {
  return (
    a.stage_order - b.stage_order ||
    compareEvidence(b, a) ||
    compareText(a.source_key, b.source_key) ||
    compareText(a.reference, b.reference)
  );
}

function selectCurrent(candidates: readonly ActionCandidate[]) {
  const independent: ActionCandidate[] = [];
  const families = new Map<string, ActionCandidate>();
  for (const candidate of candidates) {
    if (!candidate.family) {
      independent.push(candidate);
      continue;
    }
    const current = families.get(candidate.family);
    if (!current || compareFamily(candidate, current) < 0)
      families.set(candidate.family, candidate);
  }
  return [...independent, ...families.values()];
}

function compareBand(a: ActionCandidate, b: ActionCandidate) {
  if (a.group !== b.group) return a.group === "my_actions" ? -1 : 1;
  if (a.group === "my_actions" && a.urgency !== b.urgency)
    return urgencyOrder[a.urgency] - urgencyOrder[b.urgency];
  if (a.due === b.due) return 0;
  if (a.due === null) return 1;
  if (b.due === null) return -1;
  return compareText(a.due, b.due);
}

const tieKey = ({ group, urgency, due }: ActionCandidate) => JSON.stringify([group, urgency, due]);

function valueTies(candidates: readonly ActionCandidate[]) {
  const currencies = new Map<string, string | null>();
  for (const candidate of candidates) {
    if (candidate.group !== "my_actions") continue;
    const key = tieKey(candidate);
    const amount = candidate.amount;
    const previous = currencies.get(key);
    const currency = amount?.currency && Number.isFinite(amount.value) ? amount.currency : null;
    currencies.set(key, previous === undefined || previous === currency ? currency : null);
  }
  return currencies;
}

function project(
  candidate: ActionCandidate,
  calendar?: ReturnType<typeof localCalendar>,
): SalesAction {
  const {
    reference,
    title,
    kind,
    reason,
    next,
    group,
    owner,
    due,
    urgency,
    amount,
    last_contact,
    call_log_target,
    engagement_id,
    link,
    project_url,
  } = candidate;
  return {
    reference,
    title,
    kind,
    reason,
    next,
    group,
    owner,
    due,
    age_days: calendar
      ? Math.max(
          0,
          daysBetween(
            calendar.today,
            getBusinessDateKey(new Date(candidate.evidence_at), calendar.zone),
          ),
        )
      : candidate.age_days,
    urgency,
    why_now: whyNow(candidate, calendar?.today),
    ...(amount && { amount: { currency: amount.currency, value: amount.value } }),
    ...(last_contact && { last_contact }),
    ...(call_log_target && { call_log_target }),
    ...(engagement_id && { engagement_id }),
    ...(link && { link: { label: link.label, url: link.url, audience: link.audience } }),
    ...(project_url && { project_url }),
  };
}

/** Supply the caller's snapshot and profile timezone for local-calendar explanations and age. */
export function projectAndRankSalesActions(
  candidates: readonly ActionCandidate[],
  context?: ActionCalendar,
  onWinner?: (candidate: ActionCandidate) => void,
): SalesAction[] {
  const current = selectCurrent(candidates);
  const currencies = valueTies(current);
  const calendar = context ? localCalendar(context) : undefined;
  return current
    .sort((a, b) => {
      const band = compareBand(a, b);
      if (band) return band;
      const value =
        currencies.get(tieKey(a)) && a.amount && b.amount ? b.amount.value - a.amount.value : 0;
      return value || compareEvidence(a, b) || compareText(a.reference, b.reference);
    })
    .map((candidate) => {
      onWinner?.(candidate);
      return project(candidate, calendar);
    });
}
