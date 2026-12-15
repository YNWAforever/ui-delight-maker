import { describe, expect, it } from "vitest";
import {
  addLocalDays,
  plannedBudgetVariance,
  renewalDraftInput,
  renewalExpiryMillis,
  renewalGoalLabel,
} from "@/lib/renewal-draft";

const rateId = "00932bd1-4b74-4afa-b089-375f671e3dbb";
const base = {
  engagement_id: "21e9203b-469e-49df-985d-c752074bc293",
  goal: "renew",
  title: "Maple Quay renewal 2027",
  objective: "Continue the monthly CRM operating rhythm.",
  audience: "Client marketing and sales operations leads",
  kpi: "Monthly operating review completed on time",
  timeline: "Twelve months",
  exclusions: "Paid media",
  dependencies: "Client CRM access",
  rights: "Internal client use",
  payment_terms: "Monthly in advance",
  planned_budget: 30000,
};

describe("Phase 5B renewal draft input", () => {
  it("accepts a renew-similar brief whose active rates are derived from the baseline", () => {
    const parsed = renewalDraftInput.parse(base);
    expect(parsed).toMatchObject({ goal: "renew", valid_days: 30, planned_budget: 30000 });
    expect(parsed.lines).toBeUndefined();
  });

  it("requires explicit current rate lines for expansion, reduction and re-engagement", () => {
    for (const goal of ["expand", "reduce", "re_engage"] as const) {
      const result = renewalDraftInput.safeParse({ ...base, goal });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues[0].path).toEqual(["lines"]);
    }
    expect(
      renewalDraftInput.safeParse({
        ...base,
        goal: "expand",
        lines: [{ rate_id: rateId, quantity: 1, description: "Expanded CRM support" }],
      }).success,
    ).toBe(true);
  });

  it("rejects duplicate, zero or fractional rate selections and missing planning budget", () => {
    expect(
      renewalDraftInput.safeParse({
        ...base,
        goal: "expand",
        lines: [
          { rate_id: rateId, quantity: 1, description: "First line" },
          { rate_id: rateId, quantity: 2, description: "Second line" },
        ],
      }).success,
    ).toBe(false);
    expect(
      renewalDraftInput.safeParse({
        ...base,
        goal: "expand",
        lines: [{ rate_id: rateId, quantity: 0, description: "No quantity" }],
      }).success,
    ).toBe(false);
    expect(
      renewalDraftInput.safeParse({
        ...base,
        goal: "expand",
        lines: [{ rate_id: rateId, quantity: 1.5, description: "Fractional" }],
      }).success,
    ).toBe(false);
    const { planned_budget: _, ...withoutBudget } = base;
    expect(renewalDraftInput.safeParse(withoutBudget).success).toBe(false);
  });

  it("rejects unsafe direction controls in review copy", () => {
    expect(
      renewalDraftInput.safeParse({ ...base, objective: "Review \u202e backwards" }).success,
    ).toBe(false);
  });
});

describe("Phase 5B renewal draft commercial helpers", () => {
  it("reports exact budget variance and over-budget state", () => {
    expect(plannedBudgetVariance(28000, 30000)).toEqual({
      budget_variance: 2000,
      over_budget: false,
    });
    expect(plannedBudgetVariance(30000.01, 30000)).toEqual({
      budget_variance: -0.01,
      over_budget: true,
    });
  });

  it("calculates quote validity from the profile-local date across month and year boundaries", () => {
    expect(addLocalDays("2026-12-16", 30)).toBe("2027-01-15");
    expect(addLocalDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(() => addLocalDays("16/12/2026", 30)).toThrow();
  });

  it("accepts both database Date and normalized ISO expiry values", () => {
    const iso = "2026-12-15T20:33:16.218Z";
    expect(renewalExpiryMillis(iso)).toBe(Date.parse(iso));
    expect(renewalExpiryMillis(new Date(iso))).toBe(Date.parse(iso));
    expect(() => renewalExpiryMillis("not-a-date")).toThrow();
  });

  it("uses plain salesperson labels for each planning goal", () => {
    expect(renewalGoalLabel("renew")).toBe("Renew similar scope");
    expect(renewalGoalLabel("re_engage")).toBe("Re-engage the relationship");
  });
});
