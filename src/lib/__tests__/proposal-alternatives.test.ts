import { describe, expect, it } from "vitest";
import { priceProposalOptions, proposalAlternativesInput } from "@/lib/proposal-alternatives";
import type { Rate } from "@/lib/sales-scope";

const copy: Rate = {
  id: "bb4dd76f-75af-4cf5-bcae-77a89f637c31",
  service: "Copywriting",
  unit_price: 10.01,
  currency: "HKD",
};
const design = {
  ...copy,
  id: "cffbcb92-f237-438a-b20d-bb0c5e31dc74",
  service: "Design",
  unit_price: 20.99,
};
const edit = {
  ...copy,
  id: "3880098e-2094-49bd-ad31-aa86f4b8f04d",
  service: "Editing",
  unit_price: 12.25,
};
const line = {
  rate_id: copy.id,
  quantity: 1,
  description: "Campaign copy",
  rights: "Owned channels",
};
const basic = {
  name: "Basic",
  summary: "One launch post",
  timeline: "One week",
  dependencies: "Client assets",
  exclusions: "Paid media",
  deliverables: [line],
};
const plus = { ...basic, name: "Plus", deliverables: [{ ...line, quantity: 2 }] };
const input = {
  opportunity_reference: "0123456789abcdef01234567",
  title: "Launch campaign",
  objective: "Grow awareness",
  audience: "Local buyers",
  kpi: "Post reach",
  template_id: "e0685da9-5ebf-4bbf-86b7-b46b12978d44",
  currency: "HKD",
  payment_terms: "Net 30",
  valid_until: "2027-01-31",
  options: [plus, basic],
};
const optionIds = ["plus-id", "basic-id"];

function withLines(...deliverables: unknown[]) {
  return { ...input, options: [{ ...plus, deliverables }, basic] };
}

describe("proposalAlternativesInput", () => {
  it.each([2, 3, 4])(
    "accepts %i options sharing a rate and defaults pricing and budget",
    (count) => {
      const options = Array.from({ length: count }, (_, index) => ({
        ...basic,
        name: `Plan ${index}`,
      }));
      const parsed = proposalAlternativesInput.parse({ ...input, options });
      expect(parsed.options).toHaveLength(count);
      expect(parsed.options[0].deliverables[0].pricing).toEqual({ mode: "standard" });
      expect(parsed.planned_budget).toBeNull();
    },
  );

  it.each([
    { options: [basic] },
    { options: [plus, basic, ...["A", "B", "C"].map((name) => ({ ...basic, name }))] },
    { opportunity_reference: "A".repeat(24) },
    { opportunity_reference: "a".repeat(23) },
    { template_id: "wrong" },
    { currency: "hkd" },
    { currency: "HK" },
    { currency: "HKD1" },
    { valid_until: "2027-02-29" },
    { valid_until: "2027-01-31T12:00:00Z" },
    { planned_budget: -1 },
    { planned_budget: 10.001 },
    { preference: "highest_total" },
    { title: undefined },
    { title: "x".repeat(201) },
    { objective: "  " },
    { audience: "x".repeat(1501) },
    { kpi: "" },
    { payment_terms: "x".repeat(801) },
    { suggestion: "Basic" },
  ])("rejects invalid or unexpected shared fields %#", (changes) => {
    expect(proposalAlternativesInput.safeParse({ ...input, ...changes }).success).toBe(false);
  });

  it.each([
    { name: " bAsIc " },
    { name: "x".repeat(81) },
    { summary: undefined },
    { summary: "x".repeat(501) },
    { timeline: "" },
    { exclusions: "x".repeat(1501) },
    { dependencies: "  " },
    { total: 1 },
    { deliverables: [] },
    { deliverables: [line, { ...line, quantity: 2 }] },
    { deliverables: [line, { ...line, rate_id: copy.id.toUpperCase() }] },
  ])("rejects invalid options and duplicate names or rates %#", (changes) => {
    const options = [{ ...plus, ...changes }, basic];
    expect(proposalAlternativesInput.safeParse({ ...input, options }).success).toBe(false);
  });

  it("accepts twenty distinct rates at the quantity limit and rejects a twenty-first", () => {
    const lines = Array.from({ length: 21 }, (_, index) => ({
      ...line,
      rate_id: copy.id.slice(0, -2) + String(index).padStart(2, "0"),
      quantity: 10000,
    }));
    expect(proposalAlternativesInput.safeParse(withLines(...lines.slice(0, 20))).success).toBe(
      true,
    );
    expect(proposalAlternativesInput.safeParse(withLines(...lines)).success).toBe(false);
  });

  it.each([
    { quantity: -1 },
    { quantity: 0 },
    { quantity: 1.5 },
    { quantity: 10001 },
    { rate_id: "missing" },
    { description: "x".repeat(501) },
    { rights: undefined },
    { rights: "x".repeat(201) },
    { service: "Unlisted service" },
    { net: 0.01 },
  ])("rejects invalid or unexpected deliverable fields %#", (changes) => {
    expect(proposalAlternativesInput.safeParse(withLines({ ...line, ...changes })).success).toBe(
      false,
    );
  });

  it.each([
    { mode: "standard", reason: "Unneeded" },
    { mode: "custom_unit_price", unit_price: 1 },
    { mode: "custom_unit_price", unit_price: 1, reason: " ab " },
    { mode: "custom_unit_price", unit_price: 0, reason: "Bundle" },
    { mode: "custom_unit_price", unit_price: 1.001, reason: "Bundle" },
    { mode: "discount", discount: 10 },
    { mode: "discount", discount: 10, reason: "Price\nmatch" },
    { mode: "discount", discount: 10, reason: "Price\u202ematch" },
    { mode: "discount", discount: 10, reason: "\u200b\u200b\u200b" },
    { mode: "discount", discount: 10, reason: "x".repeat(501) },
    { mode: "discount", discount: 100, reason: "Bundle" },
    { mode: "discount", discount: 10, unit_price: 1, reason: "Bundle" },
  ])("rejects invalid pricing or missing and unsafe reasons %#", (pricing) => {
    expect(proposalAlternativesInput.safeParse(withLines({ ...line, pricing })).success).toBe(
      false,
    );
  });
});

describe("priceProposalOptions", () => {
  it("preserves ordered scope and rounds half cents per unit before multiplying", () => {
    const parsed = proposalAlternativesInput.parse(
      withLines(
        { ...line, quantity: 2 },
        {
          ...line,
          rate_id: design.id,
          description: "Layout",
          quantity: 2,
          pricing: { mode: "custom_unit_price", unit_price: 17.49, reason: "  Reuse artwork  " },
        },
        {
          ...line,
          rate_id: edit.id,
          rights: "Internal use",
          quantity: 3,
          pricing: { mode: "discount", discount: 50, reason: "Bundle offer" },
        },
      ),
    );
    const { options } = priceProposalOptions(parsed, [edit, copy, design], optionIds);
    const { deliverables: _, ...scope } = plus;
    expect(options[0]).toEqual({
      ...scope,
      option_id: "plus-id",
      lines: [
        {
          ...line,
          service: "Copywriting",
          quantity: 2,
          standard: 10.01,
          gross: 10.01,
          discount: 0,
          reason: "",
          exception: false,
          net: 10.01,
          total: 20.02,
        },
        {
          ...line,
          rate_id: design.id,
          service: "Design",
          description: "Layout",
          quantity: 2,
          standard: 20.99,
          gross: 17.49,
          discount: 0,
          reason: "Reuse artwork",
          exception: true,
          net: 17.49,
          total: 34.98,
        },
        {
          ...line,
          rate_id: edit.id,
          service: "Editing",
          rights: "Internal use",
          quantity: 3,
          standard: 12.25,
          gross: 12.25,
          discount: 50,
          reason: "Bundle offer",
          exception: true,
          net: 6.13,
          total: 18.39,
        },
      ],
      total: 73.39,
      over_budget: false,
      budget_variance: null,
    });
    expect(options[1]).toMatchObject({ option_id: "basic-id", name: "Basic", total: 10.01 });
  });

  it("prices a fractional percentage in cents before comparing net totals", () => {
    const proposal = withLines({
      ...line,
      quantity: 3,
      pricing: { mode: "discount", discount: 33.33, reason: "Bundle" },
    });
    const parsed = proposalAlternativesInput.parse({ ...proposal, planned_budget: 20.02 });
    const { options } = priceProposalOptions(parsed, [copy], optionIds);
    expect(options[0]).toMatchObject({ total: 20.01, over_budget: false, budget_variance: 0.01 });
  });

  it.each([
    { rates: [] },
    { rates: [copy, copy] },
    { rates: [{ ...copy, active: false }] },
    { rates: [{ ...copy, currency: "USD" }] },
    { rates: [{ ...copy, service: "  " }] },
    { rates: [{ ...copy, unit_price: null }] },
    { rates: [{ ...copy, unit_price: -1 }] },
    { rates: [{ ...copy, unit_price: 1.001 }] },
  ])("requires one usable catalogue rate in the shared currency %#", ({ rates }) => {
    const parsed = proposalAlternativesInput.parse(input);
    expect(() => priceProposalOptions(parsed, rates, optionIds)).toThrow();
  });

  it("compares an exception and the budget at the same cent precision as the quote", () => {
    const pricing = {
      mode: "custom_unit_price",
      unit_price: 10.010000000000002,
      reason: "Match offer",
    };
    const fixed = proposalAlternativesInput.parse(withLines({ ...line, pricing }));
    expect(() => priceProposalOptions(fixed, [copy], optionIds)).toThrow(/differ/);
    const planned = proposalAlternativesInput.parse({
      ...input,
      planned_budget: 10.009999999999998,
      preference: "within_budget",
    });
    expect(planned.planned_budget).toBe(10.01);
    const result = priceProposalOptions(planned, [copy], optionIds);
    expect(result.options[1]).toMatchObject({ budget_variance: 0, over_budget: false });
    expect(result.suggestion?.option_id).toBe("basic-id");
  });

  it("rejects a fixed price equal to the current standard or without a standard", () => {
    const pricing = { mode: "custom_unit_price", unit_price: 10.01, reason: "Match offer" };
    const parsed = proposalAlternativesInput.parse(withLines({ ...line, pricing }));
    expect(() => priceProposalOptions(parsed, [copy], optionIds)).toThrow();
    expect(() =>
      priceProposalOptions(parsed, [{ ...copy, unit_price: null }], optionIds),
    ).toThrow();
  });

  it.each([
    { ids: ["one"] },
    { ids: ["one", "one"] },
    { ids: ["one", " "] },
    { ids: ["one", "two", "three"] },
  ])("requires exactly one distinct nonblank ID per option %#", ({ ids }) => {
    const parsed = proposalAlternativesInput.parse(input);
    expect(() => priceProposalOptions(parsed, [copy], ids)).toThrow();
  });

  it("rejects a missing ID even when the array length matches the option count", () => {
    const ids = new Array<string>(2);
    ids[1] = "basic-id";
    const parsed = proposalAlternativesInput.parse(input);
    expect(() => priceProposalOptions(parsed, [copy], ids)).toThrow();
  });

  it("enforces the quotation line and aggregate amount limits", () => {
    const costly = { ...copy, unit_price: 50000000 };
    const parsed = proposalAlternativesInput.parse(input);
    expect(() => priceProposalOptions(parsed, [costly], optionIds)).toThrow(/line total/i);
    const combined = proposalAlternativesInput.parse(
      withLines(line, { ...line, rate_id: edit.id }),
    );
    const rates = [costly, { ...edit, unit_price: 50000000 }];
    expect(() => priceProposalOptions(combined, rates, optionIds)).toThrow(/quote exceeds/i);
  });

  it("reports exact and over-budget amounts including a zero budget", () => {
    const parsed = proposalAlternativesInput.parse({ ...input, planned_budget: 10.01 });
    const { options } = priceProposalOptions(parsed, [copy], optionIds);
    expect(options[0]).toMatchObject({ total: 20.02, over_budget: true, budget_variance: -10.01 });
    expect(options[1]).toMatchObject({ total: 10.01, over_budget: false, budget_variance: 0 });
    const zero = priceProposalOptions({ ...parsed, planned_budget: 0 }, [copy], optionIds);
    expect(zero.options[1]).toMatchObject({ over_budget: true, budget_variance: -10.01 });
  });
});

describe("proposal suggestions", () => {
  it("compares discounted net amounts even when the other options tie above the winner", () => {
    const pricing = { mode: "discount", discount: 60, reason: "Campaign bundle" };
    const discounted = { ...plus, deliverables: [{ ...line, quantity: 2, pricing }] };
    const options = [discounted, basic, { ...basic, name: "Starter" }];
    const parsed = proposalAlternativesInput.parse({
      ...input,
      preference: "lowest_total",
      options,
    });
    const result = priceProposalOptions(parsed, [copy], [...optionIds, "starter-id"]);
    expect(result.suggestion?.option_id).toBe("plus-id");
  });

  it("suggests the strict lowest net total without reordering the options", () => {
    const parsed = proposalAlternativesInput.parse({ ...input, preference: "lowest_total" });
    const result = priceProposalOptions(parsed, [copy], optionIds);
    expect(result.options.map((option) => option.option_id)).toEqual(optionIds);
    expect(result.suggestion).toEqual({
      option_id: "basic-id",
      option_name: "Basic",
      basis: "lowest_total",
      explanation: "Lowest net total among the compared options.",
    });
  });

  it("withholds a suggestion on a tie for lowest even when a third option costs more", () => {
    const options = [plus, basic, { ...basic, name: "Starter" }];
    const parsed = proposalAlternativesInput.parse({
      ...input,
      preference: "lowest_total",
      options,
    });
    expect(
      priceProposalOptions(parsed, [copy], [...optionIds, "starter-id"]).suggestion,
    ).toBeNull();
  });

  it.each([10.01, 20.01])("suggests the only option at or below %s", (planned_budget) => {
    const parsed = proposalAlternativesInput.parse({
      ...input,
      preference: "within_budget",
      planned_budget,
    });
    expect(priceProposalOptions(parsed, [copy], optionIds).suggestion).toEqual({
      option_id: "basic-id",
      option_name: "Basic",
      basis: "within_budget",
      explanation: "The only option within the planned budget.",
    });
  });

  it.each([null, 0, 10, 20.02, 100])(
    "withholds a budget suggestion for budget %s",
    (planned_budget) => {
      const parsed = proposalAlternativesInput.parse({
        ...input,
        preference: "within_budget",
        planned_budget,
      });
      expect(priceProposalOptions(parsed, [copy], optionIds).suggestion).toBeNull();
    },
  );

  it.each([null, 10.01])("requires an explicit preference with budget %s", (planned_budget) => {
    const parsed = proposalAlternativesInput.parse({ ...input, planned_budget });
    expect(priceProposalOptions(parsed, [copy], optionIds).suggestion).toBeNull();
  });
});
