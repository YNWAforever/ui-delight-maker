import { z } from "zod";
import { money } from "./sales-scope";

const reviewText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      (value) =>
        ![...value].some((character) => {
          const code = character.charCodeAt(0);
          return (
            (code < 32 && ![9, 10, 13].includes(code)) ||
            code === 127 ||
            (code >= 0x202a && code <= 0x202e) ||
            (code >= 0x2066 && code <= 0x2069)
          );
        }),
    );

export const renewalGoal = z.enum(["renew", "expand", "reduce", "re_engage"]);
export type RenewalGoal = z.infer<typeof renewalGoal>;

const pricingReason = z
  .string()
  .refine((value) => !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value), {
    message: "Keep the pricing reason on one line without control characters",
  })
  .pipe(z.string().trim().min(3).max(500))
  .refine(
    (value) =>
      [
        ...value
          .normalize("NFC")
          .replace(/[\p{Default_Ignorable_Code_Point}\p{M}]/gu, "")
          .trim(),
      ].length >= 3,
    {
      message: "Provide at least three visible characters for the manager",
    },
  );
const proposedUnitPrice = money.gt(0);
const proposedDiscount = z.number().finite().gt(0).lt(100).multipleOf(0.01);

export const renewalLinePricing = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("standard") }),
  z.strictObject({
    mode: z.literal("custom_unit_price"),
    unit_price: proposedUnitPrice,
    reason: pricingReason,
  }),
  z.strictObject({
    mode: z.literal("discount"),
    discount: proposedDiscount,
    reason: pricingReason,
  }),
]);
export type RenewalLinePricing = z.output<typeof renewalLinePricing>;

export const renewalDraftLine = z.strictObject({
  rate_id: z.uuid(),
  quantity: z.int().positive().max(10000),
  description: reviewText(500),
  pricing: renewalLinePricing.default({ mode: "standard" }),
});

export const renewalDraftInput = z
  .strictObject({
    engagement_id: z.uuid(),
    baseline_quote_id: z.uuid().optional(),
    goal: renewalGoal,
    business_unit: reviewText(80).optional(),
    title: reviewText(200),
    objective: reviewText(1500),
    audience: reviewText(1500),
    kpi: reviewText(1500),
    timeline: reviewText(1500),
    exclusions: reviewText(1500),
    dependencies: reviewText(1500),
    rights: reviewText(200),
    payment_terms: reviewText(500),
    valid_days: z.int().min(1).max(365).default(30),
    lines: z.array(renewalDraftLine).min(1).max(40).optional(),
    planned_budget: money,
  })
  .superRefine((input, issue) => {
    if (input.goal !== "renew" && !input.lines?.length) {
      issue.addIssue({
        code: "custom",
        path: ["lines"],
        message: "Select at least one current active rate for this renewal goal",
      });
    }
    if (
      input.lines &&
      new Set(input.lines.map((line) => line.rate_id)).size !== input.lines.length
    ) {
      issue.addIssue({
        code: "custom",
        path: ["lines"],
        message: "Select each active rate once",
      });
    }
  });

export type RenewalDraftInput = z.output<typeof renewalDraftInput>;

export function hasRenewalPricingExceptions(input: Pick<RenewalDraftInput, "lines">): boolean {
  return !!input.lines?.some((line) => line.pricing.mode !== "standard");
}

export function renewalGoalLabel(goal: RenewalGoal) {
  return (
    {
      renew: "Renew similar scope",
      expand: "Expand the relationship",
      reduce: "Right-size the scope",
      re_engage: "Re-engage the relationship",
    } satisfies Record<RenewalGoal, string>
  )[goal];
}

export function addLocalDays(localDate: string, days: number) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate) || !Number.isInteger(days) || days < 0)
    throw new Error("Invalid local renewal date input");
  const date = new Date(localDate + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function renewalExpiryMillis(value: Date | string) {
  const millis = new Date(value).getTime();
  if (!Number.isFinite(millis)) throw new Error("Invalid renewal review expiry");
  return millis;
}

export function plannedBudgetVariance(total: number, plannedBudget: number) {
  const cents = Math.round(plannedBudget * 100) - Math.round(total * 100);
  return {
    budget_variance: cents / 100,
    over_budget: cents < 0,
  };
}
