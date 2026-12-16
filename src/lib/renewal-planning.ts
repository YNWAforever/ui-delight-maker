import { z } from "zod";
import { getBoundaryCrossed } from "./retention-sweep-utils";

const money = z.number().finite().nonnegative().max(99999999.99).multipleOf(0.01);
export const renewalPlanInput = z
  .strictObject({
    engagement_id: z.uuid().optional(),
    baseline_quote_id: z.uuid().optional(),
    goal: z.enum(["renew", "expand", "reduce", "re_engage"]).optional(),
    rate_lines: z
      .array(z.strictObject({ rate_id: z.uuid(), quantity: z.int().positive().max(10000) }))
      .max(40)
      .optional(),
    planned_budget: money.optional(),
  })
  .superRefine((input, issue) => {
    if (input.baseline_quote_id && !input.engagement_id)
      issue.addIssue({
        code: "custom",
        path: ["baseline_quote_id"],
        message: "Select an engagement",
      });
    if (input.planned_budget !== undefined && !input.goal && !input.rate_lines?.length)
      issue.addIssue({
        code: "custom",
        path: ["planned_budget"],
        message: "Select a goal or current rates",
      });
  });
export type RenewalPlanInput = z.infer<typeof renewalPlanInput>;

export function renewalWindow(renewalDate: string | null, today: string) {
  if (!renewalDate)
    return { code: "unknown" as const, days_until: null, label: "Renewal date unknown" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(renewalDate) || !/^\d{4}-\d{2}-\d{2}$/.test(today))
    return { code: "unknown" as const, days_until: null, label: "Renewal date unknown" };
  const days = Math.floor(
    (Date.parse(renewalDate + "T00:00:00Z") - Date.parse(today + "T00:00:00Z")) / 86400000,
  );
  const boundary = getBoundaryCrossed(renewalDate, today);
  if (boundary === "overdue")
    return {
      code: boundary,
      days_until: days,
      label: "Renewal overdue by " + Math.abs(days) + " days",
    };
  if (boundary) return { code: boundary, days_until: days, label: "Within " + boundary + " days" };
  return { code: "later" as const, days_until: days, label: "More than 90 days away" };
}

export type RenewalWindow = ReturnType<typeof renewalWindow>;
export type RenewalPlayFacts = {
  recorded_risk: "low" | "medium" | "high";
  stale_touch: boolean;
  paused: boolean;
  confirmed_attended: number | null;
  explicit_interest: number | null;
  baseline_available: boolean;
  window: RenewalWindow["code"];
};
export type RenewalPlay = {
  id: "renew_similar" | "expand_after_interest" | "right_size" | "re_engage";
  label: string;
  basis: "suggestion";
  rationale_codes: string[];
  caveat: string;
};

export function renewalPlaySuggestions(facts: RenewalPlayFacts): RenewalPlay[] {
  const plays: RenewalPlay[] = [];
  if (facts.baseline_available && facts.window !== "unknown")
    plays.push({
      id: "renew_similar",
      label: "Discuss renewing similar scope",
      basis: "suggestion",
      rationale_codes: ["accepted_baseline", "known_renewal_window"],
      caveat: "Confirm the client wants to renew and review current pricing.",
    });
  if ((facts.explicit_interest ?? 0) > 0 && (facts.confirmed_attended ?? 0) > 0)
    plays.push({
      id: "expand_after_interest",
      label: "Explore an expanded scope",
      basis: "suggestion",
      rationale_codes: ["confirmed_attendance", "explicit_interest"],
      caveat:
        "Attendance and interest are observations, not proof they caused interest or predict renewal.",
    });
  if (facts.recorded_risk !== "low" || facts.stale_touch || facts.paused)
    plays.push({
      id: "right_size",
      label: "Discuss a right-sized scope",
      basis: "suggestion",
      rationale_codes: [
        ...(facts.recorded_risk !== "low" ? ["recorded_" + facts.recorded_risk + "_risk"] : []),
        ...(facts.stale_touch ? ["stale_touch"] : []),
        ...(facts.paused ? ["paused_engagement"] : []),
      ],
      caveat:
        "Check the client’s priorities. Recorded risk or inactivity does not establish dissatisfaction.",
    });
  if (facts.stale_touch || facts.paused)
    plays.push({
      id: "re_engage",
      label: "Plan a re-engagement conversation",
      basis: "suggestion",
      rationale_codes: facts.stale_touch ? ["stale_touch"] : ["paused_engagement"],
      caveat:
        "Confirm the relationship is still active. Do not assume the client is lost or offer a discount.",
    });
  return plays;
}

export type RenewalRate = {
  id: string;
  service: string;
  unit_price: number | null;
  currency: string;
  active: boolean;
};
export type RenewalBaselineLine = {
  service: string;
  quantity: number;
  rate_id: string | null;
  pricing_exception?: boolean;
};
export type RenewalBaseline = {
  total: number;
  currency: string;
  lines: RenewalBaselineLine[];
};
export type RenewalSelection = { rate_id: string; quantity: number };
export function estimateRenewal(input: {
  goal?: RenewalPlanInput["goal"];
  selections?: RenewalSelection[];
  planned_budget?: number;
  baseline: RenewalBaseline | null;
  rates: readonly RenewalRate[];
}) {
  const blockers: string[] = [];
  let selections = input.selections?.length ? input.selections : null;
  if (!selections && input.goal === "renew") {
    if (!input.baseline) blockers.push("baseline_unavailable");
    else {
      const mapped: RenewalSelection[] = [];
      if (!input.baseline.lines.length) blockers.push("baseline_lines_unavailable");
      for (const line of input.baseline.lines) {
        if (!line.rate_id) {
          blockers.push("needs_rate_selection:" + line.service);
          continue;
        }
        const rate = input.rates.find((item) => item.id === line.rate_id);
        if (
          !rate?.active ||
          rate.unit_price == null ||
          rate.currency !== input.baseline!.currency ||
          rate.service.trim().toLowerCase() !== line.service.trim().toLowerCase() ||
          line.pricing_exception ||
          !Number.isInteger(line.quantity) ||
          line.quantity <= 0
        ) {
          blockers.push("needs_rate_selection:" + line.service);
          continue;
        }
        mapped.push({ rate_id: rate.id, quantity: line.quantity });
      }
      selections = mapped;
    }
  }
  if (!selections)
    return {
      read_only: true as const,
      estimate_only: true as const,
      state: "needs_selection" as const,
      currency: null,
      lines: [],
      total: null,
      baseline_total: input.baseline?.total ?? null,
      change: null,
      percent_change: null,
      planned_budget: input.planned_budget ?? null,
      budget_variance: null,
      budget_over: false,
      blockers: [...new Set(blockers.length ? blockers : ["select_goal_or_current_rates"])],
    };

  if (new Set(selections.map((line) => line.rate_id)).size !== selections.length)
    blockers.push("duplicate_rate_selection");
  const currencies = new Set<string>();
  const lines: Array<{
    rate_id: string;
    service: string;
    quantity: number;
    unit_rate: number;
    total: number;
  }> = [];
  for (const selection of selections) {
    if (!Number.isInteger(selection.quantity) || selection.quantity <= 0) {
      blockers.push("invalid_quantity");
      continue;
    }
    const rate = input.rates.find((item) => item.id === selection.rate_id);
    if (!rate?.active || rate.unit_price == null) {
      blockers.push("rate_unavailable:" + selection.rate_id);
      continue;
    }
    currencies.add(rate.currency);
    const cents = Math.round(rate.unit_price * 100) * selection.quantity;
    lines.push({
      rate_id: rate.id,
      service: rate.service,
      quantity: selection.quantity,
      unit_rate: rate.unit_price,
      total: cents / 100,
    });
  }
  if (currencies.size > 1) blockers.push("mixed_currency");
  const currency = currencies.size === 1 ? [...currencies][0] : null;
  if (input.baseline && currency && input.baseline.currency !== currency)
    blockers.push("baseline_currency_mismatch");
  if (blockers.length || !currency || !lines.length)
    return {
      read_only: true as const,
      estimate_only: true as const,
      state: "unavailable" as const,
      currency: currency ?? null,
      lines: [],
      total: null,
      baseline_total: input.baseline?.total ?? null,
      change: null,
      percent_change: null,
      planned_budget: input.planned_budget ?? null,
      budget_variance: null,
      budget_over: false,
      blockers: [...new Set(blockers)],
    };
  const cents = lines.reduce((sum, line) => sum + Math.round(line.total * 100), 0);
  const total = cents / 100;
  const comparable = input.baseline?.currency === currency;
  const baselineTotal = comparable ? input.baseline!.total : null;
  const change =
    baselineTotal == null ? null : Math.round(cents - Math.round(baselineTotal * 100)) / 100;
  const percent =
    baselineTotal == null || baselineTotal === 0 || change == null
      ? null
      : Math.round((change / baselineTotal) * 10000) / 100;
  const budgetVariance =
    input.planned_budget == null ? null : Math.round((input.planned_budget - total) * 100) / 100;
  return {
    read_only: true as const,
    estimate_only: true as const,
    state: "available" as const,
    currency,
    lines,
    total,
    baseline_total: baselineTotal,
    change,
    percent_change: percent,
    planned_budget: input.planned_budget ?? null,
    budget_variance: budgetVariance,
    budget_over: budgetVariance != null && budgetVariance < 0,
    blockers: [] as string[],
  };
}
