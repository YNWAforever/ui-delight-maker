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
export function missingScope(s: Scope) {
  const gaps: string[] = [];
  for (const key of ["objective", "timeline", "audience", "kpi"] as const)
    if (!s[key]) gaps.push(key.charAt(0).toUpperCase() + key.slice(1));
  if (s.budget === null) gaps.push("Budget");
  if (!s.deliverables.some((d) => d.kind === "priced")) gaps.push("Priced deliverable");
  s.deliverables.forEach((d, i) => {
    if (!d.service || !d.description) gaps.push("Details for deliverable " + (i + 1));
  });
  return gaps;
}
