import { describe, expect, it } from "vitest";
import { calculateSalesOffer, type Scope } from "@/lib/sales-scope";
import {
  changedScopeLabels,
  normalizedScope,
  revisionBasisIssues,
  revisionDelta,
  revisionDraftSchema,
  scopeChanged,
  storedScope,
} from "@/lib/guided-quotation-revision";

const workshop = {
  service: "Workshop",
  description: "Two facilitated sessions",
  quantity: 2,
  rights: "30 days",
  kind: "priced" as const,
};
const handout = {
  service: "Handout",
  description: "Participant workbook",
  quantity: 1,
  rights: "Internal use",
  kind: "included" as const,
};
const followUp = {
  service: "Follow-up clinic",
  description: "One online review",
  quantity: 1,
  rights: "30 days",
  kind: "priced" as const,
};
const scope: Scope = {
  title: "Webinar workshop",
  objective: "Raise attendance",
  audience: "Retail teams",
  kpi: "80 attendees",
  timeline: "Two weeks",
  exclusions: "Paid media",
  dependencies: "Client assets",
  currency: "HKD",
  budget: 5000,
  deliverables: [workshop, handout],
};
const prices = [
  {
    rateId: null,
    expectedRate: null,
    unitPrice: 1000,
    discount: 0,
    reason: "UAT custom workshop rate",
  },
];
const lines = calculateSalesOffer(scope, prices, []).lines;
const keys = ["orig-0", "orig-1"];

describe("guided quotation revision basis", () => {
  it("keeps the confirmed original budget and currency fixed", () => {
    expect(revisionBasisIssues(scope, { ...scope, budget: 6000, currency: "USD" })).toEqual([
      "Currency stays fixed for this revision.",
      "The original confirmed budget stays fixed. Record an over-budget acknowledgement instead.",
    ]);
    expect(revisionBasisIssues(scope, structuredClone(scope))).toEqual([]);
  });

  it("detects real scope edits and ignores stored customer-name decoration", () => {
    expect(storedScope({ ...scope, customer_name: "Example Studio" })).toEqual(scope);
    expect(scopeChanged(scope, { ...scope })).toBe(false);
    expect(scopeChanged(scope, { ...scope, timeline: "Three weeks" })).toBe(true);
    expect(normalizedScope(scope)).toBe(normalizedScope({ ...scope }));
    expect(changedScopeLabels(scope, { ...scope, timeline: "Three weeks" })).toEqual(["timeline"]);
  });
});

describe("guided quotation revision delta", () => {
  it("shows added deliverable and line, exact total change and remaining budget", () => {
    const proposed = { ...scope, deliverables: [workshop, handout, followUp] };
    const delta = revisionDelta(
      scope,
      lines,
      keys,
      proposed,
      calculateSalesOffer(
        proposed,
        [...prices, { ...prices[0], unitPrice: 500, reason: "Added clinic" }],
        [],
      ).lines,
      ["orig-0", "orig-1", "new-1"],
    );
    expect(delta).toMatchObject({
      baseline_total: 2000,
      proposed_total: 2500,
      change: 500,
      percent_change: 25,
      budget: 5000,
      over_budget: false,
      overage: 0,
      scope_changed_fields: ["deliverables"],
    });
    expect(delta.lines.added.map((line) => line.service)).toEqual(["Follow-up clinic"]);
    expect(delta.lines.removed).toEqual([]);
    expect(delta.lines.changed).toEqual([]);
    expect(delta.deliverables.added.map((item) => item.service)).toEqual(["Follow-up clinic"]);
  });

  it("shows removed included item and changed priced line without matching by position", () => {
    const proposed = {
      ...scope,
      budget: 1800,
      deliverables: [workshop, { ...followUp, kind: "included" as const }],
    };
    const proposedPrices = [
      { ...prices[0], unitPrice: 1200, discount: 5, reason: "Reduced workshop fee" },
    ];
    const delta = revisionDelta(
      scope,
      lines,
      keys,
      proposed,
      calculateSalesOffer(proposed, proposedPrices, []).lines,
      ["orig-0", "new-1"],
    );
    expect(delta.proposed_total).toBe(2280);
    expect(delta.change).toBe(280);
    expect(delta.over_budget).toBe(true);
    expect(delta.overage).toBe(480);
    expect(delta.deliverables.removed.map((item) => item.service)).toEqual(["Handout"]);
    expect(delta.deliverables.added.map((item) => item.service)).toEqual(["Follow-up clinic"]);
    expect(delta.lines.changed).toHaveLength(1);
    expect(delta.lines.changed[0]).toMatchObject({
      before: { service: "Workshop", gross: 1000, net: 1000, total: 2000 },
      after: { service: "Workshop", gross: 1200, discount: 5, net: 1140, total: 2280 },
    });
  });

  it("requires unique deliverable identities in a revision draft", () => {
    const draft = {
      templateId: "b4ed2c69-5d18-4fa1-bdb6-28d77f4209c2",
      validUntil: "2026-12-31",
      paymentTerms: "50% deposit",
      overBudget: false,
      scope,
      prices,
      deliverableKeys: ["orig-0", "orig-0"],
    };
    expect(revisionDraftSchema.safeParse(draft).success).toBe(false);
    expect(revisionDraftSchema.safeParse({ ...draft, deliverableKeys: keys }).success).toBe(true);
  });
  it("does not report an unchanged line when an older stored price omitted its rights field", () => {
    const legacyLines = lines.map(({ rights: _rights, ...line }) => line);
    const delta = revisionDelta(scope, legacyLines, keys, scope, lines, keys);
    expect(delta).toMatchObject({ baseline_total: 2000, proposed_total: 2000, change: 0 });
    expect(delta.lines).toEqual({ added: [], removed: [], changed: [] });
  });
});
