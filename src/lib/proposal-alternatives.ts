import { z } from "zod";
import { plannedBudgetVariance, renewalLinePricing } from "@/lib/renewal-draft";
import {
  calculateSalesOffer,
  money,
  type Rate,
  type SalesDraft,
  type Scope,
} from "@/lib/sales-scope";

export const proposalPreference = z.enum(["lowest_total", "within_budget"]);
export type ProposalPreference = z.output<typeof proposalPreference>;

const text = (max: number) => z.string().trim().min(1).max(max);
const serviceName = text(200);
// multipleOf accepts floating-point noise close to a cent. Keep reviewed
// prices and budgets at the same precision used by the quotation calculator.
const hundredths = (value: number) => Math.round(value * 100) / 100;
const proposalPricing = renewalLinePricing
  .overwrite((price) => {
    if (price.mode === "custom_unit_price")
      return { ...price, unit_price: hundredths(price.unit_price) };
    if (price.mode === "discount") return { ...price, discount: hundredths(price.discount) };
    return price;
  })
  .refine((price) => {
    if (price.mode === "custom_unit_price") return price.unit_price > 0;
    return price.mode === "standard" || (price.discount > 0 && price.discount < 100);
  });

const proposalDeliverable = z.strictObject({
  rate_id: z.uuid().toLowerCase(),
  quantity: z.int().min(1).max(10000),
  description: text(500),
  rights: text(200),
  pricing: proposalPricing.default({ mode: "standard" }),
});

const proposalOption = z.strictObject({
  name: text(80),
  summary: text(500),
  timeline: text(1500),
  dependencies: text(1500),
  exclusions: text(1500),
  deliverables: z
    .array(proposalDeliverable)
    .min(1)
    .max(20)
    .refine((lines) => new Set(lines.map((line) => line.rate_id)).size === lines.length, {
      message: "Select each active rate once per option",
    }),
});

export const proposalAlternativesInput = z.strictObject({
  opportunity_reference: z.string().regex(/^[a-f0-9]{24}$/),
  title: text(200),
  objective: text(1500),
  audience: text(1500),
  kpi: text(1500),
  template_id: z.uuid(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  planned_budget: money.overwrite(hundredths).nullable().default(null),
  payment_terms: text(800),
  valid_until: z.iso.date(),
  preference: proposalPreference.optional(),
  options: z
    .array(proposalOption)
    .min(2)
    .max(4)
    .refine(
      (options) =>
        new Set(options.map((option) => option.name.toLowerCase())).size === options.length,
      { message: "Give each proposal option a distinct name" },
    ),
});

export type ProposalAlternativesInput = z.output<typeof proposalAlternativesInput>;
export type ProposalOptionInput = z.output<typeof proposalOption>;
export type ProposalDeliverableInput = z.output<typeof proposalDeliverable>;
export type ProposalOptionSuggestion = {
  option_id: string;
  option_name: string;
  basis: ProposalPreference;
  explanation: string;
};

function priceProposalOption(
  input: ProposalAlternativesInput,
  option: ProposalOptionInput,
  rates: Rate[],
  option_id: string,
) {
  const { deliverables, ...details } = option;
  const scope: Scope = {
    title: input.title,
    objective: input.objective,
    audience: input.audience,
    kpi: input.kpi,
    timeline: option.timeline,
    dependencies: option.dependencies,
    exclusions: option.exclusions,
    currency: input.currency,
    budget: input.planned_budget,
    deliverables: [],
  };
  const prices: SalesDraft["prices"] = [];
  for (const { rate_id, pricing, ...deliverable } of deliverables) {
    const matches = rates.filter((rate) => rate.id.toLowerCase() === rate_id);
    const rate = matches[0];
    if (matches.length !== 1 || ("active" in rate && rate.active !== true))
      throw new Error("Select one current active catalogue rate per deliverable");
    const standard = money.parse(rate.unit_price);
    if (pricing.mode === "custom_unit_price" && pricing.unit_price === standard)
      throw new Error("A proposed fixed price must differ from the current standard rate.");

    scope.deliverables.push({
      ...deliverable,
      service: serviceName.parse(rate.service),
      kind: "priced",
    });
    prices.push({
      rateId: rate.id,
      expectedRate: standard,
      unitPrice: pricing.mode === "custom_unit_price" ? pricing.unit_price : standard,
      discount: pricing.mode === "discount" ? pricing.discount : 0,
      reason: pricing.mode === "standard" ? "" : pricing.reason,
    });
  }

  const { lines, total } = calculateSalesOffer(scope, prices, rates);
  const variance =
    input.planned_budget === null
      ? { over_budget: false, budget_variance: null }
      : plannedBudgetVariance(total, input.planned_budget);
  return {
    option_id,
    ...details,
    lines: lines.map(({ rateId, ...line }) => ({
      ...line,
      rate_id: rateId!,
      standard: line.standard!,
    })),
    total,
    ...variance,
  };
}

export type PricedProposalOption = ReturnType<typeof priceProposalOption>;
export type PricedProposalLine = PricedProposalOption["lines"][number];

function suggestOption(
  { preference, planned_budget }: ProposalAlternativesInput,
  options: PricedProposalOption[],
): ProposalOptionSuggestion | null {
  if (!preference) return null;
  const limit =
    preference === "lowest_total"
      ? Math.min(...options.map((option) => option.total))
      : planned_budget;
  if (limit === null) return null;
  const matches = options.filter((option) => option.total <= limit);
  if (matches.length !== 1) return null;
  return {
    option_id: matches[0].option_id,
    option_name: matches[0].name,
    basis: preference,
    explanation:
      preference === "lowest_total"
        ? "Lowest net total among the compared options."
        : "The only option within the planned budget.",
  };
}

export function priceProposalOptions(
  input: ProposalAlternativesInput,
  rates: Rate[],
  option_ids: string[],
) {
  const distinctIds = new Set(option_ids.filter((id) => id.trim()));
  if (option_ids.length !== input.options.length || distinctIds.size !== option_ids.length)
    throw new Error("Provide one distinct ID per proposal option");

  const options = input.options.map((option, index) =>
    priceProposalOption(input, option, rates, option_ids[index]),
  );
  return { options, suggestion: suggestOption(input, options) };
}

export type PriceProposalOptions = typeof priceProposalOptions;
