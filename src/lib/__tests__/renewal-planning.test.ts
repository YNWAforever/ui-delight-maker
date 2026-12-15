import { describe, expect, it } from "vitest";
import {
  estimateRenewal,
  renewalPlanInput,
  renewalPlaySuggestions,
  renewalWindow,
  type RenewalRate,
} from "@/lib/renewal-planning";

const rates: RenewalRate[] = [
  { id: "r1", service: "Campaign management", unit_price: 1000, currency: "HKD", active: true },
  { id: "r2", service: "Onboarding workshop", unit_price: 2500, currency: "HKD", active: true },
  { id: "r3", service: "Old custom build", unit_price: 800, currency: "HKD", active: false },
  { id: "r4", service: "US advisory", unit_price: 500, currency: "USD", active: true },
];
const baseline = {
  total: 1800,
  currency: "HKD",
  lines: [
    { service: "Campaign management", quantity: 2, rate_id: "r1" },
    { service: "Legacy build", quantity: 1, rate_id: null },
  ],
};

describe("Phase 5A renewal windows", () => {
  it.each([
    ["2026-12-14", "overdue", -1],
    ["2026-12-15", "30", 0],
    ["2027-01-14", "30", 30],
    ["2027-02-13", "60", 60],
    ["2027-03-15", "90", 90],
    ["2027-03-16", "later", 91],
  ] as const)("labels %s from local date 2026-12-15 as %s", (renewalDate, code, days) => {
    expect(renewalWindow(renewalDate, "2026-12-15")).toMatchObject({ code, days_until: days });
  });

  it("keeps a missing renewal date unknown instead of overdue", () => {
    expect(renewalWindow(null, "2026-12-15")).toEqual({
      code: "unknown",
      days_until: null,
      label: "Renewal date unknown",
    });
  });
});

describe("Phase 5A possible plays", () => {
  it("returns labelled suggestions with evidence codes and caveats", () => {
    const plays = renewalPlaySuggestions({
      recorded_risk: "medium",
      stale_touch: true,
      paused: false,
      confirmed_attended: 7,
      explicit_interest: 2,
      baseline_available: true,
      window: "30",
    });
    expect(plays.map((play) => play.id)).toEqual([
      "renew_similar",
      "expand_after_interest",
      "right_size",
      "re_engage",
    ]);
    expect(plays.every((play) => play.basis === "suggestion")).toBe(true);
    expect(plays.find((play) => play.id === "expand_after_interest")).toMatchObject({
      rationale_codes: ["confirmed_attendance", "explicit_interest"],
    });
    expect(plays.find((play) => play.id === "expand_after_interest")?.caveat).toContain(
      "not proof",
    );
    expect(plays.find((play) => play.id === "right_size")?.rationale_codes).toEqual([
      "recorded_medium_risk",
      "stale_touch",
    ]);
  });

  it("does not infer expansion from unknown interest or renewal intent from missing data", () => {
    expect(
      renewalPlaySuggestions({
        recorded_risk: "low",
        stale_touch: false,
        paused: false,
        confirmed_attended: 8,
        explicit_interest: null,
        baseline_available: false,
        window: "unknown",
      }),
    ).toEqual([]);
  });
});

describe("Phase 5A current-catalogue estimate", () => {
  it("reprices active standard lines and blocks historical custom lines", () => {
    expect(estimateRenewal({ goal: "renew", baseline, rates })).toMatchObject({
      read_only: true,
      estimate_only: true,
      state: "unavailable",
      currency: "HKD",
      lines: [],
      total: null,
      blockers: ["needs_rate_selection:Legacy build"],
    });
    expect(
      estimateRenewal({
        goal: "renew",
        baseline: { ...baseline, lines: [baseline.lines[0]] },
        rates,
      }),
    ).toMatchObject({
      state: "available",
      currency: "HKD",
      lines: [
        {
          rate_id: "r1",
          service: "Campaign management",
          quantity: 2,
          unit_rate: 1000,
          total: 2000,
        },
      ],
      total: 2000,
      baseline_total: 1800,
      change: 200,
      percent_change: 11.11,
    });
  });

  it("blocks renew-similar when rate identity no longer matches service or historical price was exceptional", () => {
    const serviceMismatch = {
      ...baseline,
      lines: [{ service: "Renamed workshop", quantity: 2, rate_id: "r1" }],
    };
    expect(estimateRenewal({ goal: "renew", baseline: serviceMismatch, rates })).toMatchObject({
      state: "unavailable",
      total: null,
      blockers: ["needs_rate_selection:Renamed workshop"],
    });
    const historicalCustom = {
      ...baseline,
      lines: [
        {
          service: "Campaign management",
          quantity: 2,
          rate_id: "r1",
          pricing_exception: true,
        },
      ],
    };
    expect(estimateRenewal({ goal: "renew", baseline: historicalCustom, rates })).toMatchObject({
      state: "unavailable",
      total: null,
      blockers: ["needs_rate_selection:Campaign management"],
    });
  });

  it("keeps an unavailable renew-similar baseline explicit when no priced lines or active rate remain", () => {
    expect(
      estimateRenewal({
        goal: "renew",
        baseline: { total: 1800, currency: "HKD", lines: [] },
        rates,
      }),
    ).toMatchObject({
      state: "unavailable",
      total: null,
      blockers: ["baseline_lines_unavailable"],
    });
    expect(
      estimateRenewal({
        goal: "renew",
        baseline: { ...baseline, lines: [baseline.lines[0]] },
        rates: rates.map((rate) => (rate.id === "r1" ? { ...rate, active: false } : rate)),
      }),
    ).toMatchObject({
      state: "unavailable",
      total: null,
      blockers: ["needs_rate_selection:Campaign management"],
    });
  });

  it("prices only explicit active rate selections and compares baseline and budget", () => {
    expect(
      estimateRenewal({
        goal: "expand",
        selections: [
          { rate_id: "r1", quantity: 1 },
          { rate_id: "r2", quantity: 2 },
        ],
        planned_budget: 6500,
        baseline,
        rates,
      }),
    ).toMatchObject({
      state: "available",
      currency: "HKD",
      total: 6000,
      baseline_total: 1800,
      change: 4200,
      percent_change: 233.33,
      planned_budget: 6500,
      budget_variance: 500,
      budget_over: false,
    });
  });

  it("refuses mixed currencies, inactive rates, duplicate selections and missing choices", () => {
    expect(
      estimateRenewal({
        selections: [
          { rate_id: "r1", quantity: 1 },
          { rate_id: "r4", quantity: 1 },
        ],
        rates,
        baseline: null,
      }),
    ).toMatchObject({ state: "unavailable", total: null, blockers: ["mixed_currency"] });
    expect(
      estimateRenewal({ selections: [{ rate_id: "r3", quantity: 1 }], rates, baseline: null }),
    ).toMatchObject({ state: "unavailable", blockers: ["rate_unavailable:r3"] });
    expect(
      estimateRenewal({
        selections: [
          { rate_id: "r1", quantity: 1 },
          { rate_id: "r1", quantity: 2 },
        ],
        rates,
        baseline: null,
      }),
    ).toMatchObject({ state: "unavailable", blockers: ["duplicate_rate_selection"] });
    expect(estimateRenewal({ baseline, rates })).toMatchObject({
      state: "needs_selection",
      blockers: ["select_goal_or_current_rates"],
    });
  });

  it("rejects unused planning budgets without a goal or rate selection", () => {
    expect(renewalPlanInput.safeParse({ planned_budget: 1000 }).success).toBe(false);
    expect(renewalPlanInput.safeParse({ goal: "renew", planned_budget: 1000 }).success).toBe(true);
  });
});
