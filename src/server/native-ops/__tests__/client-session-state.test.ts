import { describe, expect, it } from "vitest";
import { bindClientSessionAfterCheck, reduceClientSession } from "@/lib/client-session-state";

describe("session turns after an automatic offer", () => {
  const ref = "a".repeat(24);
  const step = "b".repeat(24);
  const other = "c".repeat(24);
  const expectation = { version: 3 };
  const state = {
    frames: [{ options: [ref, other], page: 0 }],
    skipped: [],
    focus: { reference: ref, step, expectation },
  };
  const snapshot = (key: string) => ({
    matches: [other, ref],
    nodes: {
      [ref]: { step: key, expandable: false, children: [] },
      [other]: { step, expandable: false, children: [] },
    },
  });

  it("drops the offered expectation when the stage changes, even on skip", () => {
    for (const move of ["recheck", "refresh", "skip"] as const) {
      const turn = reduceClientSession(state, snapshot(other), { move });
      expect(turn.state.focus).toEqual({ reference: ref, step: other });
      expect(turn.state.skipped).toEqual([]);
      expect(turn.notice).toMatch(/changed/i);
    }
  });

  it("retires a displayed number and cannot bind its evidence to a sibling", () => {
    const bound = bindClientSessionAfterCheck(state, { reference: ref, step: other });
    const stale = reduceClientSession(bound, snapshot(other), { move: "select", position: 2 });
    expect(stale.state.stalePositions).toBe(true);
    expect(stale.page).toEqual([]);
    expect(
      bindClientSessionAfterCheck(bound, { reference: other, step, expectation }).focus,
    ).toBeNull();
  });
});
