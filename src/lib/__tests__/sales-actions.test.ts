import { describe, expect, it } from "vitest";
import { projectAndRankSalesActions, type ActionCandidate } from "../sales-actions";
import {
  salesActionBriefingInput,
  salesEnabledBriefingInput,
  salesGuideInput,
} from "../sales-briefing";

it("keeps guide moves separate from detailed briefing pagination", () => {
  const guide = { view: "guide" };
  expect(salesEnabledBriefingInput.parse({})).toEqual({});
  expect(salesEnabledBriefingInput.parse(guide)).toEqual(guide);
  expect(salesGuideInput.parse(guide)).toEqual({ ...guide, move: "start" });
  for (const move of ["refresh", "skip", "back", "more", "recheck", "advance"]) {
    const input = { ...guide, move, continuation: "opaque" };
    expect(salesGuideInput.parse(input)).toEqual(input);
    expect(salesGuideInput.parse({ ...guide, move })).toEqual({ ...guide, move });
  }
  for (const position of [1, 2, 3]) {
    const input = { ...guide, move: "select", position, continuation: "opaque" };
    expect(salesGuideInput.parse(input)).toEqual(input);
  }
  for (const invalid of [
    {},
    { view: "actions" },
    { ...guide, page: 1 },
    { ...guide, reference: "a".repeat(24) },
    { ...guide, continuation: "opaque" },
    { ...guide, move: "start", continuation: "opaque" },
    { ...guide, move: "retry" },
    { ...guide, move: "advance", position: 1 },
    { ...guide, move: "select" },
    ...[0, 4, 1.5, "2"].map((position) => ({ ...guide, move: "select", position })),
  ])
    expect(salesGuideInput.safeParse(invalid).success).toBe(false);
});

it("parses only the exact actions view and the briefing pagination bounds", () => {
  const reference = "0".repeat(24);
  expect(salesActionBriefingInput.parse({ view: "actions" })).toEqual({ view: "actions", page: 1 });
  expect(salesActionBriefingInput.parse({ view: "actions", page: 10000, reference })).toEqual({
    view: "actions",
    page: 10000,
    reference,
  });
  for (const input of [
    {},
    { view: "deals" },
    { view: " actions " },
    { view: "ACTIONS" },
    { view: "actions", page: 0 },
    { view: "actions", page: 10001 },
    { view: "actions", page: "2" },
    { view: "actions", page: 1.5 },
    { view: "actions", reference: "F".repeat(24) },
    { view: "actions", reference: reference + " " },
    { view: "actions", campaign_name: "test" },
    { view: "actions", deal_id: "test" },
    { view: "actions", owner: "test" },
  ])
    expect(salesActionBriefingInput.safeParse(input).success).toBe(false);
});

const calendar = { as_of: "2026-12-18T16:00:00Z", timezone: "Asia/Singapore" };
const old = "2026-12-16T03:00:00Z";
const recent = "2026-12-18T03:00:00Z";
const ref = (n: number) => n.toString(16).padStart(24, "0");
const money = (value: number, currency = "HKD") => ({ currency, value });

function candidate(n: number, fields: Partial<ActionCandidate> = {}): ActionCandidate {
  return {
    reference: ref(n),
    title: "Maple Quay",
    kind: "task",
    reason: "Recorded reason",
    next: "Review the record",
    group: "my_actions",
    owner: "Sales",
    due: null,
    age_days: 0,
    urgency: "ready_now",
    source_key: `private-source-${n}`,
    stage_order: 1,
    evidence_at: recent,
    ...fields,
  };
}

const ordered = (items: ActionCandidate[]) =>
  projectAndRankSalesActions(items).map(({ reference }) => reference);

describe("public sales actions", () => {
  it("projects a proposal reminder as a text-only public action", () => {
    const [item] = projectAndRankSalesActions([
      candidate(1, { kind: "proposal", urgency: "needs_review", family: "private-family" }),
    ]);
    expect(item).toMatchObject({ kind: "proposal", why_now: "Needs your review", due: null });
    expect(item).not.toHaveProperty("link");
    expect(item).not.toHaveProperty("amount");
    expect(item).not.toHaveProperty("family");
  });

  it("projects only public fields including nested link and amount fields", () => {
    const amount = { ...money(100), source_key: "private amount metadata" };
    const link = {
      label: "Open review",
      url: "/review?reference=opaque",
      audience: "you" as const,
      family: "private link metadata",
    };
    const action = candidate(1, { family: "private-family", amount, link, age_days: 2 });
    expect(projectAndRankSalesActions([action])).toStrictEqual([
      {
        reference: ref(1),
        title: "Maple Quay",
        kind: "task",
        reason: "Recorded reason",
        next: "Review the record",
        group: "my_actions",
        owner: "Sales",
        due: null,
        age_days: 2,
        urgency: "ready_now",
        why_now: "Ready for your next step",
        amount: money(100),
        link: { label: "Open review", url: "/review?reference=opaque", audience: "you" },
      },
    ]);
    const [textOnly] = projectAndRankSalesActions([candidate(2)]);
    expect(textOnly).not.toHaveProperty("amount");
    expect(textOnly).not.toHaveProperty("link");
  });

  it.each([
    ["2026-12-18T15:59:59Z", "Asia/Singapore", 0],
    ["2026-12-18T16:00:00Z", "Asia/Singapore", 1],
    ["2026-12-18T16:00:00Z", "UTC", 0],
    ["2026-12-18T16:00:00Z", "Invalid/Zone", 1],
    ["2026-12-18T16:00:00Z", null, 1],
    ["2026-03-09T04:00:00Z", "America/New_York", 1],
  ])("calculates calendar age at %s in %s", (as_of, timezone, age) => {
    const evidence_at = as_of.startsWith("2026-03")
      ? "2026-03-08T05:01:00Z"
      : "2026-12-18T15:59:58Z";
    const [item] = projectAndRankSalesActions([candidate(1, { evidence_at })], {
      as_of,
      timezone,
    });
    expect(item.age_days).toBe(age);
  });

  it.each([
    ["due_now", "2026-12-17", "Overdue by 2 days"],
    ["due_now", "2026-12-18", "Overdue by 1 day"],
    ["due_now", "2026-12-19", "Due today"],
    ["ready_now", null, "Ready for your next step"],
    ["needs_review", null, "Needs your review"],
    ["upcoming", "2026-12-21", "Upcoming on 2026-12-21"],
    ["waiting", "2026-12-21", "Waiting until 2026-12-21"],
    ["waiting", null, "Waiting on others"],
  ] as const)("explains %s with recorded date %s", (urgency, due, why_now) => {
    const [item] = projectAndRankSalesActions(
      [candidate(1, { urgency, due, reason: "Unrestricted internal reason" })],
      calendar,
    );
    expect(item.why_now).toBe(why_now);
  });
});

describe("sales action ranking", () => {
  it("places every Sales band before waiting work", () => {
    const waiting = candidate(1, {
      group: "waiting_on_others",
      urgency: "waiting",
      due: "2026-12-01",
    });
    const upcoming = candidate(2, { urgency: "upcoming", due: "2026-12-21" });
    expect(ordered([waiting, upcoming])).toEqual([ref(2), ref(1)]);
  });

  it("orders urgency bands and sorts recorded dates earliest within a band", () => {
    const items = [
      candidate(1, { urgency: "upcoming", due: "2026-12-21" }),
      candidate(2, { urgency: "due_now", due: "2026-12-19" }),
      candidate(3, { urgency: "needs_review" }),
      candidate(4),
      candidate(5, { urgency: "upcoming", due: "2026-12-20" }),
      candidate(6, { urgency: "due_now", due: "2026-12-17" }),
    ];
    expect(ordered(items)).toEqual([6, 2, 4, 3, 5, 1].map(ref));
  });

  it("puts a large undated amount below an overdue low-value action", () => {
    expect(
      ordered([
        candidate(1, { amount: money(1_000_000) }),
        candidate(2, { urgency: "due_now", due: "2026-12-17", amount: money(1) }),
      ]),
    ).toEqual([ref(2), ref(1)]);
  });

  it("compares homogeneous values only within the same urgency and date", () => {
    const items = [
      candidate(1, { due: "2026-12-18", amount: money(10), evidence_at: old }),
      candidate(2, { due: "2026-12-18", amount: money(20) }),
      candidate(3, { due: "2026-12-17", amount: money(1) }),
      candidate(4, { due: "2026-12-18", amount: money(1_000), urgency: "needs_review" }),
      candidate(5, { due: "2026-12-19", amount: money(900) }),
    ];
    expect(ordered(items)).toEqual([3, 2, 1, 5, 4].map(ref));
  });

  it.each([money(1_000, "USD"), undefined])(
    "uses evidence age and stable reference for the entire tie with amount %j",
    (amount) => {
      const items = [
        candidate(1, { amount: money(100) }),
        candidate(2, { amount, evidence_at: old }),
        candidate(3, { amount: money(10), evidence_at: old }),
      ];
      expect(ordered(items)).toEqual([2, 3, 1].map(ref));
      expect(ordered([...items].reverse())).toEqual([2, 3, 1].map(ref));
    },
  );

  it("sorts waiting work by date then age, ignoring even homogeneous values", () => {
    const waiting = { group: "waiting_on_others", urgency: "waiting" } as const;
    const items = [
      candidate(1, { ...waiting, evidence_at: old, amount: money(999) }),
      candidate(2, { ...waiting, due: "2026-12-22", amount: money(999) }),
      candidate(3, { ...waiting, due: "2026-12-20", amount: money(999) }),
      candidate(4, { ...waiting, due: "2026-12-20", evidence_at: old, amount: money(1) }),
    ];
    expect(ordered(items)).toEqual([4, 3, 2, 1].map(ref));
  });

  it("breaks exact ties by the supplied opaque reference independently of input order", () => {
    const items = [candidate(2, { source_key: "a" }), candidate(1, { source_key: "z" })];
    const ranked = projectAndRankSalesActions(items);
    expect(ranked.map(({ reference }) => reference)).toEqual([ref(1), ref(2)]);
    expect(projectAndRankSalesActions([...items].reverse())).toEqual(ranked);
  });
});

describe("quotation families", () => {
  it("selects lifecycle precedence before ranking and retains unrelated same-customer work", () => {
    const obsolete = candidate(1, {
      family: "quote-family",
      stage_order: 8,
      urgency: "due_now",
      due: "2026-12-17",
      amount: money(1_000_000),
      link: { label: "Earlier review", url: "/old-review", audience: "you" },
    });
    const current = candidate(2, {
      family: "quote-family",
      stage_order: 2,
      evidence_at: old,
      group: "waiting_on_others",
      urgency: "waiting",
    });
    const independent = candidate(3);
    const ranked = projectAndRankSalesActions([obsolete, current, independent]);
    expect(ranked.map(({ reference }) => reference)).toEqual([ref(3), ref(2)]);
    expect(ranked[1]).not.toHaveProperty("link");
  });

  it("uses newer evidence then stable source key for equal stages independent of input order", () => {
    const family = { family: "quote-family", stage_order: 2 };
    const items = [
      candidate(1, { ...family, source_key: "a", evidence_at: old }),
      candidate(2, { ...family, source_key: "z" }),
      candidate(3, { ...family, source_key: "b" }),
    ];
    expect(ordered(items)).toEqual([ref(3)]);
    expect(ordered([...items].reverse())).toEqual([ref(3)]);
  });
});
