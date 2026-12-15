import { z } from "zod";
import { salesPrice, scopeSchema, type Scope } from "./sales-scope";

export const revisionKeyPattern = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
export const revisionDraftSchema = z
  .strictObject({
    templateId: z.uuid(),
    validUntil: z.iso.date(),
    paymentTerms: z.string().trim().min(1).max(800),
    overBudget: z.boolean(),
    scope: scopeSchema,
    prices: z.array(salesPrice).min(1).max(40),
    deliverableKeys: z.array(z.string().regex(revisionKeyPattern)).min(1).max(40),
  })
  .superRefine((value, issue) => {
    if (value.deliverableKeys.length !== value.scope.deliverables.length)
      issue.addIssue({
        code: "custom",
        message: "Deliverable identities do not match",
        path: ["deliverableKeys"],
      });
    if (new Set(value.deliverableKeys).size !== value.deliverableKeys.length)
      issue.addIssue({
        code: "custom",
        message: "Deliverable identities must be unique",
        path: ["deliverableKeys"],
      });
  });
export type RevisionDraft = z.infer<typeof revisionDraftSchema>;
export type RevisionLine = ReturnType<
  typeof import("./sales-scope").calculateSalesOffer
>["lines"][number] & { key: string };

export function storedScope(raw: unknown): Scope | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { customer_name: _customer, ...rest } = raw as Record<string, unknown>;
  const parsed = scopeSchema.safeParse(rest);
  return parsed.success ? parsed.data : null;
}

export function normalizedScope(scope: Scope) {
  return JSON.stringify(scopeSchema.parse(scope));
}

export function scopeChanged(before: Scope, after: Scope) {
  return normalizedScope(before) !== normalizedScope(after);
}

export function revisionBasisIssues(original: Scope, proposed: Scope) {
  const issues: string[] = [];
  if (original.currency !== proposed.currency)
    issues.push("Currency stays fixed for this revision.");
  if (original.budget !== proposed.budget)
    issues.push(
      "The original confirmed budget stays fixed. Record an over-budget acknowledgement instead.",
    );
  return issues;
}

export function tagRevisionLines(
  scope: Scope,
  lines: readonly unknown[],
  keys: readonly string[],
): RevisionLine[] {
  const priced = scope.deliverables
    .map((deliverable, index) => ({ deliverable, key: keys[index] }))
    .filter(({ deliverable }) => deliverable.kind === "priced");
  return lines.slice(0, priced.length).map((raw, index) => {
    const line = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const deliverable = priced[index]?.deliverable;
    return {
      key: priced[index]?.key ?? "orig-" + index,
      service: String(line.service ?? ""),
      quantity: Number(line.quantity ?? 0),
      description: String(line.description ?? ""),
      rights: String(line.rights ?? deliverable?.rights ?? ""),
      rateId: line.rateId == null ? null : String(line.rateId),
      standard: line.standard == null ? null : Number(line.standard),
      gross: Number(line.gross ?? 0),
      discount: Number(line.discount ?? 0),
      reason: String(line.reason ?? ""),
      exception: Boolean(line.exception),
      net: Number(line.net ?? 0),
      total: Number(line.total ?? 0),
    };
  });
}

export function revisionDelta(
  originalScope: Scope,
  originalLines: readonly unknown[],
  originalKeys: readonly string[],
  proposedScope: Scope,
  proposedLines: readonly unknown[],
  proposedKeys: readonly string[],
) {
  const baselineTotal = tagRevisionLines(originalScope, originalLines, originalKeys).reduce(
    (sum, line) => sum + Math.round(line.total * 100),
    0,
  );
  const proposedCents = tagRevisionLines(proposedScope, proposedLines, proposedKeys).reduce(
    (sum, line) => sum + Math.round(line.total * 100),
    0,
  );
  const baseline = new Map(
    tagRevisionLines(originalScope, originalLines, originalKeys).map((line) => [line.key, line]),
  );
  const proposed = new Map(
    tagRevisionLines(proposedScope, proposedLines, proposedKeys).map((line) => [line.key, line]),
  );
  const added = [...proposed.values()].filter((line) => !baseline.has(line.key));
  const removed = [...baseline.values()].filter((line) => !proposed.has(line.key));
  const changed = [...proposed.values()].flatMap((line) => {
    const previous = baseline.get(line.key);
    if (!previous || JSON.stringify(previous) === JSON.stringify(line)) return [];
    return [{ before: previous, after: line }];
  });

  const beforeDeliverables = new Map(
    originalScope.deliverables.map((item, index) => [originalKeys[index], item]),
  );
  const afterDeliverables = new Map(
    proposedScope.deliverables.map((item, index) => [proposedKeys[index], item]),
  );
  const addedDeliverables = [...afterDeliverables.entries()]
    .filter(([key]) => !beforeDeliverables.has(key))
    .map(([, value]) => value);
  const removedDeliverables = [...beforeDeliverables.entries()]
    .filter(([key]) => !afterDeliverables.has(key))
    .map(([, value]) => value);
  const changedDeliverables = [...afterDeliverables.entries()].flatMap(([key, after]) => {
    const before = beforeDeliverables.get(key);
    if (!before || JSON.stringify(before) === JSON.stringify(after)) return [];
    return [{ key, before, after }];
  });
  const total = proposedCents / 100;
  const change = (proposedCents - baselineTotal) / 100;
  const percent =
    baselineTotal === 0 ? null : Math.round((change / (baselineTotal / 100)) * 10000) / 100;
  const budget = proposedScope.budget;
  return {
    currency: proposedScope.currency,
    baseline_total: baselineTotal / 100,
    proposed_total: total,
    change,
    percent_change: percent,
    budget,
    over_budget: budget !== null && proposedCents > Math.round(budget * 100),
    overage: budget !== null ? Math.max(0, (proposedCents - Math.round(budget * 100)) / 100) : 0,
    deliverables: {
      added: addedDeliverables,
      removed: removedDeliverables,
      changed: changedDeliverables,
    },
    lines: { added, removed, changed },
    scope_changed_fields: changedScopeLabels(originalScope, proposedScope),
  };
}

export function changedScopeLabels(before: Scope, after: Scope) {
  const labels: string[] = [];
  for (const key of [
    "title",
    "objective",
    "audience",
    "kpi",
    "timeline",
    "exclusions",
    "dependencies",
    "budget",
    "currency",
  ] as const) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) labels.push(key);
  }
  if (JSON.stringify(before.deliverables) !== JSON.stringify(after.deliverables))
    labels.push("deliverables");
  return labels;
}
