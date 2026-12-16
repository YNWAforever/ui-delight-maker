import { describe, expect, it } from "vitest";
import {
  addLocalDays,
  hasRenewalPricingExceptions,
  plannedBudgetVariance,
  renewalDraftInput,
  renewalExpiryMillis,
  renewalGoalLabel,
} from "@/lib/renewal-draft";
import { calculateSalesOffer, scopeSchema } from "@/lib/sales-scope";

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

describe("Phase 6A flexible renewal pricing choices", () => {
  const line = { rate_id: rateId, quantity: 1, description: "Monthly CRM operating retainer" };
  const customReason = "Competitive renewal budget for discussion";
  const discountReason = "Retention proposal for the renewal discussion";
  const custom = {
    ...line,
    pricing: { mode: "custom_unit_price", unit_price: 24000, reason: customReason },
  };
  const discounted = {
    ...line,
    pricing: { mode: "discount", discount: 10, reason: discountReason },
  };

  it("defaults old callers to standard and parses each explicit choice", () => {
    expect(renewalDraftInput.parse({ ...base, lines: [line] }).lines![0].pricing).toEqual({
      mode: "standard",
    });
    const customParsed = renewalDraftInput.parse({ ...base, lines: [custom] });
    const discountParsed = renewalDraftInput.parse({ ...base, lines: [discounted] });
    expect(customParsed.lines![0].pricing).toEqual(custom.pricing);
    expect(discountParsed.lines![0].pricing).toEqual(discounted.pricing);
    expect(hasRenewalPricingExceptions(renewalDraftInput.parse({ ...base, lines: [line] }))).toBe(
      false,
    );
    expect(hasRenewalPricingExceptions(customParsed)).toBe(true);
    expect(hasRenewalPricingExceptions(discountParsed)).toBe(true);
  });

  it.each([
    { mode: "custom_unit_price", unit_price: 24000, discount: 10, reason: customReason },
    { mode: "discount", unit_price: 24000, discount: 10, reason: discountReason },
    { mode: "custom_unit_price", unit_price: 0, reason: customReason },
    { mode: "custom_unit_price", unit_price: -0.01, reason: customReason },
    { mode: "custom_unit_price", unit_price: 24000.001, reason: customReason },
    { mode: "discount", discount: 0, reason: discountReason },
    { mode: "discount", discount: 100, reason: discountReason },
    { mode: "discount", discount: 10.125, reason: discountReason },
    { mode: "discount", discount: 10, reason: "  " },
    { mode: "discount", discount: 10 },
    { mode: "custom_unit_price", unit_price: 24000, reason: "ab" },
    { mode: "discount", discount: 10, reason: "x".repeat(501) },
    { mode: "discount", discount: 10, reason: "line one\nline two" },
    { mode: "custom_unit_price", unit_price: 24000, reason: "review \u202e backwards" },
    { mode: "discount", discount: 10, reason: "Hidden\tcontrol" },
    { mode: "discount", discount: 10, reason: "\nBudget" },
    { mode: "discount", discount: 10, reason: "Invisible\u200fmark" },
    { mode: "discount", discount: 10, reason: "Budget\u0085control" },
    { mode: "custom_unit_price", unit_price: 24000, currency: "USD", reason: customReason },
    { mode: "discount", discount: 10, reason: "\u200b\u200b\u200b" },
    { mode: "discount", discount: 10, reason: "x\u200b\u200b" },
    { mode: "other" },
  ])("rejects unsafe or ambiguous pricing %#", (pricing) => {
    expect(renewalDraftInput.safeParse({ ...base, lines: [{ ...line, pricing }] }).success).toBe(
      false,
    );
  });

  it.each([{ unit_price: 24000 }, { discount: 10 }, { reason: customReason }])(
    "rejects legacy top-level pricing fields %#",
    (field) => {
      expect(renewalDraftInput.safeParse({ ...base, lines: [{ ...line, ...field }] }).success).toBe(
        false,
      );
    },
  );

  it("uses shared offer arithmetic for fixed custom prices and percentage discounts", () => {
    const scope = scopeSchema.parse({
      title: base.title,
      objective: base.objective,
      audience: base.audience,
      kpi: base.kpi,
      timeline: base.timeline,
      exclusions: base.exclusions,
      dependencies: base.dependencies,
      currency: "HKD",
      budget: base.planned_budget,
      deliverables: [
        {
          service: "ClientOps CRM Retainer",
          description: line.description,
          quantity: 1,
          rights: "Internal client use",
          kind: "priced",
        },
      ],
    });
    const rate = {
      id: rateId,
      service: "ClientOps CRM Retainer",
      unit_price: 28000,
      currency: "HKD",
    };
    const customOffer = calculateSalesOffer(
      scope,
      [{ rateId, expectedRate: 28000, unitPrice: 24000, discount: 0, reason: customReason }],
      [rate],
    );
    expect(customOffer).toMatchObject({
      total: 24000,
      lines: [
        expect.objectContaining({
          standard: 28000,
          gross: 24000,
          discount: 0,
          net: 24000,
          total: 24000,
          exception: true,
          reason: customReason,
        }),
      ],
    });
    expect(
      calculateSalesOffer(
        scope,
        [{ rateId, expectedRate: 28000, unitPrice: 28000, discount: 10, reason: discountReason }],
        [rate],
      ),
    ).toMatchObject({
      total: 25200,
      lines: [
        expect.objectContaining({
          standard: 28000,
          gross: 28000,
          discount: 10,
          net: 25200,
          total: 25200,
          exception: true,
        }),
      ],
    });
    const three = {
      ...scope,
      deliverables: [{ ...scope.deliverables[0], quantity: 3 }],
    };
    expect(
      calculateSalesOffer(
        three,
        [{ rateId, expectedRate: 28000, unitPrice: 28000, discount: 10, reason: discountReason }],
        [rate],
      ).total,
    ).toBe(75600);
    const repeating = calculateSalesOffer(
      scope,
      [{ rateId, expectedRate: 28000, unitPrice: 28000, discount: 33.33, reason: discountReason }],
      [rate],
    );
    expect(repeating.lines[0].net).toBe(18667.6);
    expect(repeating.total).toBe(18667.6);
  });
});
