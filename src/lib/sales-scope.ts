import { z } from "zod";
const short = z.string().trim().max(200);
const text = z.string().trim().max(1500);
export const money = z.number().finite().nonnegative().max(99999999.99).multipleOf(0.01);
export const scopeSchema = z.strictObject({
  title: short.min(1),
  objective: text,
  audience: text,
  kpi: text,
  timeline: text,
  exclusions: text,
  dependencies: text,
  currency: z.string().regex(/^[A-Z]{3}$/),
  budget: money.nullable(),
  deliverables: z
    .array(
      z.strictObject({
        service: short,
        description: text,
        quantity: z.int().positive().max(10000),
        rights: short,
        kind: z.enum(["priced", "included", "excluded"]),
      }),
    )
    .max(40),
});
export type Scope = z.infer<typeof scopeSchema>;
export const targetSchema = z.strictObject({
  leadId: z.uuid().optional(),
  clientId: z.uuid().optional(),
  briefId: z.uuid().optional(),
});
export type Target = z.infer<typeof targetSchema>;
export const briefInput = targetSchema.extend({
  scope: scopeSchema,
  version: z.int().nonnegative(),
  receiptId: z.uuid(),
});
export const intakeInput = z.strictObject({
  sessionId: z.uuid(),
  memberId: z.uuid(),
  company: short.min(1),
  enquiry: text.min(1),
  existingLeadId: z.uuid().optional(),
});
export function missingScope(s: Scope, { requireBudget = true } = {}) {
  const gaps: string[] = [];
  for (const key of ["objective", "timeline", "audience", "kpi"] as const)
    if (!s[key]) gaps.push(key.charAt(0).toUpperCase() + key.slice(1));
  if (requireBudget && s.budget === null) gaps.push("Budget");
  if (!s.deliverables.some((d) => d.kind === "priced")) gaps.push("Priced deliverable");
  s.deliverables.forEach((d, i) => {
    if (!d.service || !d.description) gaps.push("Details for deliverable " + (i + 1));
  });
  return gaps;
}
export const salesPrice = z.strictObject({
  rateId: z.uuid().nullable(),
  expectedRate: money.nullable().optional(),
  unitPrice: money.nullable(),
  discount: z.number().min(0).max(100).multipleOf(0.01),
  reason: z.string().trim().max(500),
});
export const draftInput = z.strictObject({
  briefId: z.uuid(),
  version: z.int().positive(),
  templateId: z.uuid(),
  previousId: z.uuid().optional(),
  previousDigest: z.string().length(64).optional(),
  prices: z.array(salesPrice).min(1).max(40),
  paymentTerms: z.string().trim().min(1).max(800),
  validUntil: z.iso.date(),
  overBudget: z.boolean(),
  receiptId: z.uuid(),
});
export type SalesDraft = z.infer<typeof draftInput>;
export type Rate = { id: string; service: string; unit_price: number | null; currency: string };
// The save command and the guided session must accept the same catalogue rate.
export function matchingRate(rates: Rate[], id: string, service: string, currency: string) {
  const same = (value: string) => value.trim().toLowerCase();
  return rates.find(
    (rate) => rate.id === id && rate.currency === currency && same(rate.service) === same(service),
  );
}
export function calculateSalesOffer(scope: Scope, prices: SalesDraft["prices"], rates: Rate[]) {
  const priced = scope.deliverables.filter((d) => d.kind === "priced");
  if (!priced.length || priced.length !== prices.length)
    throw new Error("Price every billable deliverable");
  const lines = priced.map((d, i) => {
    const p = prices[i];
    const rate = p.rateId ? matchingRate(rates, p.rateId, d.service, scope.currency) : null;
    if (p.rateId && !rate)
      throw new Error("Select an active rate for the matching service and currency");
    const standard = rate?.unit_price == null ? null : Number(rate.unit_price);
    if (rate && p.expectedRate !== standard)
      throw new Error("The standard rate changed. Review the current price.");
    const gross = p.unitPrice ?? standard;
    if (gross === null) throw new Error("Enter a price or choose a standard rate");
    const exception = standard === null || p.discount !== 0 || gross !== standard;
    if (exception && !p.reason.trim())
      throw new Error("Explain each custom rate or discount for the manager");
    const unitCents = Math.round(
      (Math.round(gross * 100) * (10000 - Math.round(p.discount * 100))) / 10000,
    );
    const cents = unitCents * d.quantity;
    if (!Number.isSafeInteger(cents) || cents > 9999999999)
      throw new Error("Line total exceeds the quote limit");
    return {
      service: d.service,
      quantity: d.quantity,
      description: d.description,
      rights: d.rights,
      rateId: p.rateId,
      standard,
      gross,
      discount: p.discount,
      reason: p.reason,
      exception,
      net: unitCents / 100,
      total: cents / 100,
    };
  });
  const total = lines.reduce((acc, l) => acc + Math.round(l.total * 100), 0) / 100;
  if (total > 99999999.99) throw new Error("Quote exceeds the amount limit");
  return { lines, total, aboveBudget: scope.budget !== null && total > scope.budget };
}
