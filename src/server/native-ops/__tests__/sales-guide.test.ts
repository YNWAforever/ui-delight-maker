import { describe, expect, it } from "vitest";
import type { SalesAction } from "@/lib/sales-actions";
import {
  selectGuideTurn,
  type GuideIntent,
  type GuideRow,
  type GuideSelection,
} from "../sales-guide.server";

const hex = (id: number) => id.toString(16).padStart(24, "0");
const [A, B, C, D, X] = [1, 2, 3, 4, 9].map(hex);
const noExpiry = new Set<string>();

function row(id: number, changes: Partial<SalesAction> = {}, step = id + 100): GuideRow {
  return {
    step: hex(step),
    action: {
      reference: hex(id),
      title: id <= 2 ? "Open enquiry" : "Priority " + id,
      kind: "lead",
      reason: id === 1 ? "No recent reply" : "Follow-up needed",
      next: "Review the latest conversation.",
      group: "my_actions",
      owner: "You",
      due: null,
      age_days: 1,
      urgency: "needs_review",
      why_now: "Needs your review",
      link: { label: "Review", url: "https://example.test/review/" + id, audience: "you" },
      ...changes,
    },
  };
}

function queue(count: number) {
  return [
    ...Array.from({ length: count }, (_, index) => row(index + 1)),
    row(20, { group: "waiting_on_others", owner: "Manager", link: undefined }),
    row(21, { group: "waiting_on_others", owner: "Accounting", link: undefined }),
  ];
}

function move(
  rows: readonly GuideRow[],
  previous: GuideSelection | null,
  intent: GuideIntent,
  expired = noExpiry,
) {
  const result = selectGuideTurn(rows, previous?.state ?? null, intent, expired);
  expect(selectGuideTurn(rows, previous?.state ?? null, intent, expired)).toEqual(result);
  return result;
}

const start = (rows: GuideRow[]) => move(rows, null, { move: "start" });
const refs = (selection: GuideSelection) => selection.turn.items.map((item) => item.reference);

function walkMore(rows: GuideRow[]) {
  let selection = start(rows);
  const turns = [selection.turn];
  while (selection.turn.moves.includes("more")) {
    expect(turns.length).toBeLessThan(4);
    selection = move(rows, selection, { move: "more" });
    turns.push(selection.turn);
  }
  return turns;
}

describe("selectGuideTurn", () => {
  it.each([0, 1, 3, 4, 5, 6, 7, 8])("visits %i Sales rows once", (count) => {
    const rows = queue(count);
    const turns = walkMore(rows);
    expect(turns.flatMap((t) => t.items.map((i) => i.reference))).toEqual(
      rows.filter((r) => r.action.group === "my_actions").map((r) => r.action.reference),
    );
    expect(turns.every((t) => t.items.length <= 3 && t.waiting === 2)).toBe(true);
    if (count === 7) expect(turns.map((t) => t.items.length)).toEqual([3, 3, 1]);
  });

  it("selects the old position after insertion", () => {
    const rows = queue(4);
    const original = start(rows);
    const selected = move([row(9), ...rows], original, { move: "select", position: 2 });
    expect(refs(selected)).toEqual([B]);
    expect(selected.turn.focus).toBe(1);
    expect(selected.state.batch).toEqual([A, B, C]);
    expect(original.state.focus).toBe(A);
    expect(original.state.seen).toHaveLength(3);
  });

  it("loses a selected item safely", () => {
    const rows = queue(4);
    const lost = move(
      rows.filter((r) => r.action.reference !== B),
      start(rows),
      {
        move: "select",
        position: 2,
      },
    );
    expect(lost.turn.focus).toBeNull();
    expect(lost.turn.notice).toMatch(/choose again/i);
    expect(lost.turn.items.every((item) => !item.link)).toBe(true);
  });

  it("explains BB0CFB once and preserves the missing slot", () => {
    const rows = [
      row(1),
      row(2, { title: "Consultations · BB0CFB", kind: "consultation" }),
      row(3),
      row(4),
    ];
    const current = rows.filter((r) => r.action.reference !== B);
    const expired = new Set([B]);
    const skipped = move(current, start(rows), { move: "skip" }, expired);
    expect(refs(skipped)).toEqual([C]);
    expect(skipped.turn.notice).toMatch(/campaign access expired/i);
    expect(skipped.state.batch).toEqual([A, null, C]);
    const rechecked = move(current, skipped, { move: "recheck" }, expired);
    expect(rechecked.turn.notice).toBeUndefined();
    expect(refs(rechecked)).toEqual([C]);
    expect(move(current, skipped, { move: "select", position: 2 }, expired).turn.focus).toBeNull();
  });

  it("asks before loading D and allows a return to skipped rows", () => {
    const rows = [row(1), row(2, { kind: "consultation" }), row(3), row(4)];
    const current = rows.filter((r) => r.action.reference !== B);
    const skipped = move(current, start(rows), { move: "skip" }, new Set([B]));
    const end = move(current, skipped, { move: "skip" });
    expect(end.turn).toMatchObject({ items: [], focus: null, unseen: 1, set_aside: 2 });
    expect(end.turn.moves).toContain("more");
    const back = move(current, end, { move: "back" });
    expect(refs(back)).toEqual([A, C]);
    const resumed = move(current, back, { move: "select", position: 2 });
    expect(refs(resumed)).toEqual([C]);
    expect(resumed.turn.set_aside).toBe(1);
    expect(refs(move(current, end, { move: "more" }))).toEqual([D]);
  });

  it("offers back with all three rows skipped, without an all-clear", () => {
    const rows = queue(3);
    let selection = start(rows);
    for (let i = 0; i < 3; i++) selection = move(rows, selection, { move: "skip" });
    expect(selection.turn.moves).toContain("back");
    expect(selection.turn.sales_total).toBe(3);
    expect(selection.turn.set_aside).toBe(3);
    expect(selection.turn.items).toEqual([]);
    expect(selection.turn.notice ?? "").not.toMatch(/nothing waiting on you/i);
  });

  it("projects a single owner link and distinguishes identical titles by position", () => {
    const rows = queue(3);
    const initial = start(rows);
    const turn = initial.turn;
    expect(turn.items[0].title).toBe(turn.items[1].title);
    expect(turn.items[0].reason).not.toBe(turn.items[1].reason);
    expect(turn.items.filter((i) => i.link)).toHaveLength(1);
    expect(turn.items[turn.focus! - 1].link?.audience).toBe("you");
    expect(rows.every((r) => r.action.link || r.action.group === "waiting_on_others")).toBe(true);
    const second = move(rows, initial, { move: "select", position: 2 });
    expect(refs(second)).toEqual([B]);
    expect(second.turn.items[0].reason).toBe("Follow-up needed");
    expect(
      start([
        row(1, {
          link: { label: "Handoff", url: "https://example.test/manager", audience: "manager" },
        }),
      ]).turn.items[0].link,
    ).toBeUndefined();
  });

  it("explains a focus moving to waiting before other changes while X arrives", () => {
    const rows = queue(4);
    const original = start(rows);
    const current = [
      row(9),
      row(3),
      row(4),
      row(1, { group: "waiting_on_others", owner: "Manager" }, 201),
    ];
    const changed = move(current, original, { move: "recheck" });
    expect(changed.turn.notice).toMatch(/waiting.*other/is);
    expect(changed.turn.waiting).toBe(1);
    expect(refs(changed)).not.toContain(X);
    expect(refs(changed)).not.toContain(A);
    expect(refs(changed)).toEqual([C]);
    expect(changed.turn.focus).toBeNull();
    expect(changed.state.focus).toBeNull();
    expect(changed.turn.items.every((item) => !item.link)).toBe(true);
    expect(move(current, changed, { move: "refresh" }).turn.items[0].reference).toBe(X);
  });

  it("marks changed skipped steps unseen and refreshes only current unskipped priorities", () => {
    const rows = queue(4);
    const firstSkip = move(rows, start(rows), { move: "skip" });
    const bothSkipped = move(rows, firstSkip, { move: "skip" });
    const updated = [row(1, { reason: "New evidence" }, 201), ...rows.slice(1)];
    const refreshed = move(updated, bothSkipped, { move: "refresh" });
    expect(refs(refreshed)).toEqual([A, C, D]);
    expect(refreshed.turn.set_aside).toBe(1);
    expect(refreshed.turn.notice).toMatch(/chang/i);
    expect(move(updated, refreshed, { move: "recheck" }).turn.notice).toBeUndefined();
    expect(move(rows, bothSkipped, { move: "start" }).turn.set_aside).toBe(0);
  });

  it("asks for a fresh choice when the selected step changes", () => {
    const rows = queue(4);
    const changed = [
      rows[0],
      row(2, { reason: "New evidence", link: undefined }, 202),
      ...rows.slice(2),
    ];
    const selected = move(changed, start(rows), { move: "select", position: 2 });
    expect(selected.turn.focus).toBeNull();
    expect(selected.turn.notice).toMatch(/choose again/i);
    expect(selected.turn.items.every((i) => !i.link)).toBe(true);
  });

  it("pages earlier shown open work in ranked order", () => {
    const rows = queue(7);
    const first = start(rows);
    const second = move(rows, first, { move: "more" });
    const third = move(rows, second, { move: "more" });
    const back = move(rows, third, { move: "back" });
    expect(refs(back)).toEqual([A, B, C]);
    expect(refs(move(rows, back, { move: "back" }))).toEqual([D, hex(5), hex(6)]);
  });

  it("retains the revisit cursor through selection and recheck of the same batch", () => {
    const rows = queue(7);
    const initial = start(rows);
    const second = move(rows, initial, { move: "more" });
    const returned = move(rows, second, { move: "back" });
    const selected = move(rows, returned, { move: "select", position: 2 });
    const checked = move(rows, selected, { move: "recheck" });
    expect(refs(move(rows, checked, { move: "back" }))).toEqual([D, hex(5), hex(6)]);
  });

  it("requires an explicit choice after rechecking a changed focus", () => {
    const rows = queue(4);
    const original = start(rows);
    const changed = [row(9), row(1, { reason: "New evidence" }, 201), ...rows.slice(1)];
    const checked = move(changed, original, { move: "recheck" });
    expect(refs(checked)).toEqual([B, C]);
    expect(checked.turn.notice).toMatch(/changed.*choose again/is);
    expect(checked.turn.focus).toBeNull();
    expect(checked.state.focus).toBeNull();
    expect(checked.turn.items.every((item) => !item.link)).toBe(true);
    expect(checked.turn.moves).toContain("select");
    expect(checked.turn.moves).not.toContain("advance");
    expect(checked.turn.unseen).toBe(3);
    expect(checked.state.batch).toEqual([B, C]);
    const selected = move(changed, checked, { move: "select", position: 2 });
    expect(refs(selected)).toEqual([C]);
    expect(selected.turn.focus).toBe(1);
    expect(selected.turn.items[0].link?.audience).toBe("you");
    expect(refs(move(changed, checked, { move: "more" }))).toEqual([X, A, D]);
  });

  it("requires an explicit choice after rechecking a vanished focus", () => {
    const rows = queue(4);
    const skipped = move(rows, start(rows), { move: "skip" });
    const current = [row(9), ...rows.filter((r) => r.action.reference !== B)];
    const checked = move(current, skipped, { move: "recheck" });
    expect(refs(checked)).toEqual([C]);
    expect(checked.turn.notice).toMatch(/no longer available.*choose again/is);
    expect(checked.turn.focus).toBeNull();
    expect(checked.state.focus).toBeNull();
    expect(checked.turn.items.every((item) => !item.link)).toBe(true);
    expect(checked.turn.set_aside).toBe(1);
    expect(checked.state.batch).toEqual([C]);
    expect(checked.turn.moves).toContain("select");
    const selected = move(current, checked, { move: "select", position: 1 });
    expect(refs(selected)).toEqual([C]);
    expect(selected.turn.focus).toBe(1);
    expect(selected.turn.items[0].link?.audience).toBe("you");
  });

  it("advances past the verified step and resets the batch for an outside offer", () => {
    const rows = queue(4);
    const initial = start(rows);
    const advanced = move([row(9), ...rows], initial, { move: "advance" });
    expect(refs(advanced)).toEqual([X]);
    expect(advanced.state.batch).toEqual([X]);
    expect(advanced.turn.focus).toBe(1);
    expect(refs(move(rows, initial, { move: "advance" }))).toEqual([B]);
  });

  it("keeps skips and refuses stale numbers through skip and recheck until a new list", () => {
    const rows = queue(4);
    const skipped = move(rows, start(rows), { move: "skip" });
    const advanced = move(rows, skipped, { move: "advance" });
    expect(refs(advanced)).toEqual([C]);
    const next = move(rows, advanced, { move: "skip" });
    expect(refs(next)).toEqual([B]);
    const checked = move(rows, next, { move: "recheck" });
    const refused = move(rows, checked, { move: "select", position: 1 });
    expect(refs(refused)).toEqual([B]);
    expect(refused.turn.notice).toMatch(/refresh.*choose again/i);
    expect(refused.state.skipped).toEqual([A, C]);
    for (const { turn, state } of [advanced, next, checked, refused]) {
      expect(turn.moves).not.toContain("select");
      expect(state.stalePositions).toBe(true);
    }
    for (const [request, first] of [
      ["start", A],
      ["refresh", B],
      ["more", D],
      ["back", A],
    ] as const) {
      const list = move(rows, refused, { move: request });
      expect(list.turn.moves).toContain("select");
      expect(list.state.stalePositions).toBe(false);
      expect(refs(move(rows, list, { move: "select", position: 1 }))).toEqual([first]);
    }
  });

  it("does not revive positions when the post-advance focus vanishes on recheck", () => {
    const rows = queue(3);
    const advanced = move(rows, start(rows), { move: "advance" });
    const current = rows.filter((r) => r.action.reference !== B);
    const checked = move(current, advanced, { move: "recheck" });
    expect(checked.turn.focus).toBeNull();
    expect(checked.turn.moves).not.toContain("select");
    const refused = move(current, checked, { move: "select", position: 1 });
    expect(refused.turn).toMatchObject({
      items: [],
      focus: null,
      notice: expect.stringMatching(/refresh/i),
    });
  });

  it("advances to a changed commercial stage on the same reference", () => {
    const original = [row(1, { kind: "quote" }), row(2)];
    const current = [row(1, { kind: "quote", reason: "Ready to issue" }, 201), row(2)];
    const advanced = move(current, start(original), { move: "advance" });
    expect(refs(advanced)).toEqual([A]);
    expect(advanced.turn.items[0].reason).toBe("Ready to issue");
  });

  it("defers a rescheduled callback from the immediate offer", () => {
    const original = [row(1, { kind: "task", due: "2026-12-20" }), row(2)];
    const current = [row(1, { kind: "task", due: "2026-12-24", urgency: "upcoming" }, 201), row(2)];
    const advanced = move(current, start(original), { move: "advance" });
    expect(refs(advanced)).toEqual([B]);
    expect(advanced.turn.unseen).toBe(1);
    expect(refs(move(current, advanced, { move: "more" }))).toEqual([A]);
  });
});
