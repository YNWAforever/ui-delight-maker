import { describe, expect, it } from "vitest";
import { clientSessionInput } from "../client-sessions";
import {
  bindClientSessionAfterCheck,
  reduceClientSession,
  type ClientSessionIntent,
  type ClientSessionNode,
  type ClientSessionState,
} from "../client-session-state";

const uuid = "00000000-0000-4000-8000-000000000001";
const fields = {
  selector: "Project",
  named_client: "Company",
  hint: "brief",
  continuation: "sealed",
  position: 2,
  expected_review_id: uuid,
  expected_version: 1,
  receipt: uuid,
};

describe("client session input", () => {
  it("defaults to find and trims both names", () => {
    expect(clientSessionInput.parse({ selector: " AB ", named_client: " CD " })).toEqual({
      move: "find",
      selector: "AB",
      named_client: "CD",
    });
  });

  it.each([
    ["find", ["selector"], ["named_client", "hint"]],
    ["select", ["continuation", "position"], []],
    ...["more", "back", "skip", "refresh", "recheck"].map(
      (move) => [move, ["continuation"], []] as const,
    ),
    ["verify", ["continuation", "expected_review_id"], ["expected_version", "receipt"]],
    ["verify", ["continuation", "expected_version"], ["expected_review_id", "receipt"]],
  ] as const)("accepts only the supported fields for %s", (move, required, optional) => {
    const allowed = new Set<string>([...required, ...optional]);
    const valid = Object.fromEntries(
      Object.entries(fields).filter(([k]) => required.some((r) => r === k)),
    );
    expect(clientSessionInput.safeParse({ move, ...valid }).success).toBe(true);
    for (const key of required) {
      expect(clientSessionInput.safeParse({ move, ...valid, [key]: undefined }).success).toBe(
        false,
      );
    }
    for (const [key, value] of Object.entries({ ...fields, other: true })) {
      expect(clientSessionInput.safeParse({ move, ...valid, [key]: value }).success, key).toBe(
        allowed.has(key),
      );
    }
  });

  it("rejects invalid bounds, unknown moves, bad identifiers and receipt-only verification", () => {
    const select = { move: "select", continuation: "sealed" };
    const verify = { move: "verify", continuation: "sealed" };
    for (const invalid of [
      { move: "retry" },
      { selector: "ABC", hint: "account" },
      ...[" x ", "x".repeat(161)].flatMap((name) => [
        { selector: name },
        { selector: "OK", named_client: name },
      ]),
      ...[0, 1.2, 4].map((position) => ({ ...select, position })),
      { ...select, position: 1, continuation: "" },
      { ...verify, receipt: uuid },
      { ...verify, expected_review_id: "bad" },
      { ...verify, expected_version: 1, receipt: "bad" },
      ...[0, 1.5, -1].map((expected_version) => ({ ...verify, expected_version })),
    ])
      expect(clientSessionInput.safeParse(invalid).success).toBe(false);
  });
});

const ref = (n: number) => n.toString(16).padStart(24, "0");
const [a, b, c, d, e, f, g] = [1, 2, 3, 4, 5, 6, 7].map(ref);

function snapshot(size: number) {
  const matches = Array.from({ length: size }, (_, i) => ref(i + 1));
  const nodes: Record<string, ClientSessionNode> = {};
  for (const [i, id] of matches.entries()) {
    nodes[id] = { children: [], expandable: false, step: ref(i + 101) };
  }
  return { matches, nodes };
}

function turn(
  fresh: ReturnType<typeof snapshot>,
  previous: ClientSessionState | null = null,
  move: ClientSessionIntent["move"] = "find",
  position?: number,
) {
  return reduceClientSession(previous, fresh, { move, position });
}

describe("client session navigation", () => {
  it.each([0, 1, 3, 4, 7, 96])("materializes %i rows in stable pages", (count) => {
    const fresh = snapshot(count);
    let result = turn(fresh);
    if (count === 1) {
      expect(result.focus).toBe(a);
      expect(result.page).toEqual([]);
      return;
    }
    const pages = [result.page];
    for (let i = 3; i < count; i += 3) {
      result = turn(fresh, result.state, "more");
      pages.push(result.page);
    }
    expect(result.focus).toBeNull();
    expect(pages.flat()).toEqual(fresh.matches);
    expect(pages.every((page) => page.length <= 3)).toBe(true);
    if (count === 7) expect(pages.map((page) => page.length)).toEqual([3, 3, 1]);
    if (count === 4) expect(turn(fresh, result.state, "back").page).toEqual([a, b, c]);
  });

  it("rejects overly broad, unknown and duplicate options without offering partial results", () => {
    expect(turn(snapshot(97))).toMatchObject({
      page: [],
      focus: null,
      notice: expect.stringMatching(/narrow/i),
    });
    for (const matches of [
      [a, a],
      [a, g],
    ]) {
      expect(turn({ ...snapshot(2), matches })).toMatchObject({ page: [], focus: null });
    }
  });

  it("limits expansion and refresh to 96 distinct references across the retained frames", () => {
    const fresh = snapshot(97);
    fresh.matches = [a, b];
    const children = Array.from({ length: 94 }, (_, i) => ref(i + 3));
    fresh.nodes[a] = { expandable: true, children, step: null };
    const root = turn(fresh).state;
    const expanded = turn(fresh, root, "select", 1);
    expect(expanded.page).toEqual([c, d, e]);
    for (const invalid of [
      [...children, ref(97)],
      [b, c],
    ]) {
      fresh.nodes[a] = { ...fresh.nodes[a], children: invalid };
      for (const result of [
        turn(fresh, root, "select", 1),
        turn(fresh, expanded.state, "refresh"),
      ]) {
        expect(result.page).toEqual([]);
        expect(result.state.frames).toEqual([]);
        expect(result.focus).toBeNull();
        if (invalid.length === 95) expect(result.notice).toMatch(/narrow/i);
      }
    }
  });

  it("rejects expansion beyond an already full root", () => {
    const fresh = snapshot(97);
    fresh.matches.pop();
    fresh.nodes[a] = { expandable: true, children: [ref(97)], step: null };
    const result = turn(fresh, turn(fresh).state, "select", 1);
    expect(result.focus).toBeNull();
    expect(result.notice).toMatch(/narrow/i);
  });

  it("reissues choices when removal before more would skip the first unseen row", () => {
    const fresh = snapshot(6);
    const first = turn(fresh);
    expect(first.page).toEqual([a, b, c]);
    fresh.matches.shift();
    delete fresh.nodes[a];
    const changed = turn(fresh, first.state, "more");
    expect(changed.notice).toMatch(/choose again/i);
    expect(changed.focus).toBeNull();
    expect(changed.page).toEqual([b, c, d]);
    expect(turn(fresh, changed.state, "select", 3).focus).toBe(d);
    expect(turn(fresh, changed.state, "more").page).toEqual([e, f]);
  });

  it("uses the original numbered slots through insertion and never transfers a missing slot", () => {
    const state = turn(snapshot(4)).state;
    const inserted = { ...snapshot(5), matches: [e, a, b, c, d] };
    expect(turn(inserted, state, "select", 2).focus).toBe(b);
    expect(turn(inserted, state, "more").page).toEqual([d]);
    expect(turn(inserted, state, "refresh").page).toEqual([e, a, b]);
    const removed = { ...snapshot(5), matches: [a, e, c, d] };
    delete removed.nodes[b];
    const stale = turn(removed, state, "select", 2);
    expect(stale.focus).toBeNull();
    expect(stale.notice).toMatch(/choose again/i);
    expect(turn(removed, state, "select", 3).focus).toBe(c);
    expect(state.frames[0].options).toEqual([a, b, c, d]);
  });

  it("expands dated projects, pages, selects and backs out to the original parent page", () => {
    const fresh = { ...snapshot(8), matches: [a, b, c, d] };
    fresh.nodes[d] = { expandable: true, children: [e, f, g, ref(8)], step: null };
    const parent = turn(fresh, turn(fresh).state, "more");
    const projects = turn(fresh, parent.state, "select", 1);
    expect(projects.page).toEqual([e, f, g]);
    const last = turn(fresh, projects.state, "more");
    expect(last.page).toEqual([ref(8)]);
    const child = turn(fresh, last.state, "select", 1);
    expect(child.focus).toBe(ref(8));
    const back = turn(fresh, child.state, "back");
    expect(back.state.focus).toBeNull();
    expect(back.page).toEqual([d]);
    fresh.nodes[d] = { ...fresh.nodes[d], children: [f] };
    expect(turn(fresh, parent.state, "select", 1).focus).toBe(f);
    expect(turn(fresh, projects.state, "select", 1).focus).toBeNull();
  });

  it("retires numbers on automatic offers and limits skips to this page and session", () => {
    const fresh = snapshot(4);
    const selected = turn(fresh, turn(fresh).state, "select", 1);
    const next = turn(fresh, selected.state, "skip");
    expect(next.focus).toBe(b);
    expect(next.state.skipped).toHaveLength(1);
    const stale = turn(fresh, next.state, "select", 3);
    expect(stale.notice).toMatch(/refresh/i);
    const repeated = turn(fresh, stale.state, "select", 3);
    expect(repeated.focus).toBeNull();
    for (const rejected of [stale, repeated]) {
      expect(rejected.notice).toMatch(/refresh/i);
      expect(rejected.page).toEqual([]);
      expect(rejected.state.focus).toBeNull();
      expect(rejected.state.skipped).toEqual(next.state.skipped);
    }
    const refreshed = turn(fresh, repeated.state, "refresh");
    expect(refreshed.page).toEqual([a, b, c]);
    expect(turn(fresh, refreshed.state, "select", 3).focus).toBe(c);
    const last = turn(fresh, next.state, "skip");
    expect(last.focus).toBe(c);
    const exhausted = turn(fresh, last.state, "skip");
    expect(exhausted.focus).toBeNull();
    expect(exhausted.notice).toMatch(/more/i);
    expect(turn(fresh, exhausted.state, "more").page).toEqual([d]);
    const restored = turn(fresh, turn(fresh, exhausted.state, "refresh").state, "select", 1);
    expect(restored.focus).toBe(a);
    expect(restored.state.skipped).toHaveLength(2);
    const reset = turn({ ...fresh, matches: [c, d] }, next.state);
    expect(reset.state).toEqual({
      frames: [{ options: [c, d], page: 0 }],
      skipped: [],
      focus: null,
    });
    expect(turn(fresh, reset.state, "select", 3).focus).toBeNull();
  });

  it("does not offer an unseen fourth row when a skip coincides with a removal", () => {
    const fresh = snapshot(4);
    const first = turn(fresh, turn(fresh).state, "select", 1);
    const second = turn(fresh, first.state, "skip");
    delete fresh.nodes[c];
    const exhausted = turn({ ...fresh, matches: [a, b, d] }, second.state, "skip");
    expect(exhausted.focus).toBeNull();
    expect(exhausted.page).toContain(d);
    expect(exhausted.notice).toMatch(/choose again/i);
  });

  it("cannot transfer a child selection after its parent changes or disappears", () => {
    const fresh = { ...snapshot(4), matches: [a, b] };
    fresh.nodes[a] = { expandable: true, children: [c, d], step: null };
    const projects = turn(fresh, turn(fresh).state, "select", 1);
    fresh.nodes[b] = fresh.nodes[a];
    fresh.nodes[a] = { expandable: true, children: [d], step: null };
    expect(turn(fresh, projects.state, "select", 1).focus).toBeNull();
    delete fresh.nodes[a];
    expect(turn(fresh, projects.state, "select", 1).state.frames).toEqual([]);
  });

  it("bounds single-child expansion and rejects cycles", () => {
    const fresh = { ...snapshot(9), matches: [a] };
    for (let i = 1; i < 8; i++) {
      fresh.nodes[ref(i)] = { expandable: true, children: [ref(i + 1)], step: null };
    }
    const deep = turn(fresh);
    expect(deep.focus).toBe(ref(8));
    expect(deep.state.frames).toHaveLength(8);
    fresh.nodes[ref(8)] = { expandable: true, children: [ref(9)], step: null };
    expect(turn(fresh).state.frames).toEqual([]);
    fresh.nodes[c] = { expandable: true, children: [a, d], step: null };
    expect(turn(fresh).state.frames).toEqual([]);
  });

  it("keeps the offered expectation on an unchanged recheck and copies only private fields", () => {
    const selected = turn(snapshot(1)).state;
    const checked = {
      reference: a,
      step: ref(101),
      title: "private",
      expectation: { review_id: uuid, version: 1, receipt: uuid },
    };
    const bound = bindClientSessionAfterCheck(selected, checked);
    const expected = { reference: a, step: ref(101), expectation: { review_id: uuid, version: 1 } };
    expect(bound.focus).toEqual(expected);
    expect(bindClientSessionAfterCheck(bound, { reference: a, step: ref(101) }).focus).toEqual(
      expected,
    );
  });

  it("binds only the same work, keeps stable skips and drops superseded steps and expectations", () => {
    const fresh = snapshot(3);
    const selected = turn(fresh, turn(fresh).state, "select", 1);
    const next = turn(fresh, selected.state, "skip");
    const focus = { reference: b, step: ref(102), expectation: { review_id: uuid, version: 2 } };
    const bound = bindClientSessionAfterCheck(next.state, focus);
    expect(bound.focus).toEqual(focus);
    const later = { ...fresh, as_of: "2026-12-20T12:00:00Z" };
    expect(turn(later, bound, "recheck").state).toEqual(bound);
    expect(bindClientSessionAfterCheck(bound, { reference: b, step: ref(200) }).focus).toEqual({
      reference: b,
      step: ref(200),
    });
    expect(bindClientSessionAfterCheck(bound, { ...focus, reference: c }).focus).toBeNull();
    expect(bindClientSessionAfterCheck(bound, null).frames).toEqual([]);
    fresh.nodes[b] = { ...fresh.nodes[b], step: ref(202) };
    const changed = turn(fresh, bound, "recheck");
    expect(changed.notice).toMatch(/changed/i);
    expect(changed.state.focus).toEqual({ reference: b, step: ref(202) });
    fresh.nodes[a] = { ...fresh.nodes[a], step: ref(201) };
    expect(turn(fresh, bound, "recheck").state.skipped).toEqual([]);
    expect(bound.focus).toEqual(focus);
  });
});
