import { describe, expect, it } from "vitest";
import { briefingDay } from "@/lib/sales-briefing";
import { previewKey, sealPreview } from "@/server/commands/draft-preview.server";
import type { GuideState } from "../sales-guide.server";
import { openGuide, sealGuide, type GuideBinding } from "../sales-guide-continuation.server";

const zone = "Asia/Hong_Kong";
const identity = {
  owner: "fixture-owner",
  client: "fixture-client",
  consent: "fixture-consent",
  key: "ab".repeat(32),
};

function at(now: string): GuideBinding {
  const day = briefingDay(now, zone);
  return { ...identity, date: day.date, zone: day.zone };
}

const morning = at("2026-12-20T01:00:00Z");
const evening = at("2026-12-20T15:59:00Z");
const tomorrow = at("2026-12-20T16:00:00Z");
const hex = (id: number) => id.toString(16).padStart(24, "0");
const [a, b, c, absent] = [1, 2, 3, 4].map(hex);
const state: GuideState = {
  seen: [
    [a, hex(101)],
    [b, hex(102)],
    [c, hex(103)],
  ],
  skipped: [a],
  batch: [a, null, c],
  focus: c,
  backThrough: c,
  stalePositions: false,
};

function history(count: number): GuideState {
  const seen: GuideState["seen"] = Array.from({ length: count }, (_, index) => [
    hex(index + 1),
    hex(index + 1001),
  ]);
  return { ...state, seen };
}

function sealedPayload(payload: object, purpose = "sales-guide-v1") {
  return sealPreview(
    previewKey(morning.key, [
      purpose,
      morning.owner,
      morning.client,
      morning.consent,
      morning.date,
      morning.zone,
    ]),
    payload,
  );
}

describe("Sales guide continuation", () => {
  it("resumes through idle time at local 11:59 pm and expires at midnight", () => {
    expect(morning.date).toBe("2026-12-20");
    expect(evening.date).toBe("2026-12-20");
    expect(tomorrow.date).toBe("2026-12-21");
    const token = sealGuide(morning, state);
    expect(token).toBeTypeOf("string");
    expect(openGuide(evening, token!)).toEqual(state);
    expect(openGuide(tomorrow, token!)).toBeNull();
  });

  it.each([
    ["key", "cd".repeat(32)],
    ["owner", "another-owner"],
    ["client", "another-client"],
    ["consent", "another-consent"],
    ["zone", "Asia/Singapore"],
    ["date", "2026-12-19"],
  ] as const)("rejects a changed %s", (field, value) => {
    const token = sealGuide(morning, state)!;
    expect(openGuide({ ...morning, [field]: value }, token)).toBeNull();
  });

  it("rejects a truncated, tampered, non-ASCII or noncanonical token", () => {
    const token = sealGuide(morning, state)!;
    expect(token).toMatch(/^[\w-]+$/);
    const changed = (token[0] === "A" ? "B" : "A") + token.slice(1);
    for (const invalid of [
      token.slice(1),
      changed,
      "",
      "invalid",
      token + "=",
      token + "\n",
      token + "é",
    ]) {
      expect(openGuide(evening, invalid)).toBeNull();
    }
  });

  it("accepts the current authenticated payload shape", () => {
    expect(openGuide(morning, sealedPayload({ v: 2, state }))).toEqual(state);
  });

  it("preserves the need for a fresh numbered list and rejects legacy progress", () => {
    const advanced = { ...state, stalePositions: true };
    expect(openGuide(evening, sealGuide(morning, advanced)!)).toEqual(advanced);
    const legacy = { ...state, stalePositions: undefined };
    expect(openGuide(morning, sealedPayload({ v: 1, state: legacy }))).toBeNull();
  });

  it("rejects a malformed key that has the valid key as a prefix", () => {
    const invalidBinding = { ...morning, key: morning.key + "!" };
    expect(sealGuide(invalidBinding, state)).toBeNull();
    expect(openGuide(invalidBinding, sealGuide(morning, state)!)).toBeNull();
  });

  it("rejects tokens from another preview purpose", () => {
    expect(openGuide(morning, sealedPayload({ v: 2, state }, "other-preview-v1"))).toBeNull();
  });

  it("rejects unknown versions and extra fields on the authenticated read boundary", () => {
    expect(openGuide(morning, sealedPayload({ v: 3, state }))).toBeNull();
    expect(openGuide(morning, sealedPayload({ v: 2, state, note: "fixture note" }))).toBeNull();
    expect(
      openGuide(
        morning,
        sealedPayload({ v: 2, state: { ...state, url: "https://example.test/" } }),
      ),
    ).toBeNull();
  });

  it.each<{ label: string; invalid: unknown }>([
    { label: "extra note", invalid: { ...state, note: "fixture note" } },
    { label: "extra URL", invalid: { ...state, url: "https://example.test/" } },
    { label: "invalid reference", invalid: { ...state, seen: [["not-a-reference", hex(101)]] } },
    {
      label: "invalid fingerprint",
      invalid: { ...state, seen: [[a, "fixture note"], ...state.seen.slice(1)] },
    },
    {
      label: "duplicate seen reference",
      invalid: { ...state, seen: [...state.seen, [a, hex(999)]] },
    },
    { label: "duplicate skip", invalid: { ...state, skipped: [a, a] } },
    { label: "unseen skip", invalid: { ...state, skipped: [absent] } },
    { label: "duplicate batch reference", invalid: { ...state, batch: [a, a, c] } },
    { label: "unseen slot", invalid: { ...state, batch: [a, absent, c] } },
    { label: "too many slots", invalid: { ...state, batch: [a, null, b, c] } },
    { label: "unseen focus", invalid: { ...state, focus: absent } },
    { label: "focus outside the slots", invalid: { ...state, focus: b } },
    { label: "skipped focus", invalid: { ...state, focus: a } },
    { label: "unseen cursor", invalid: { ...state, backThrough: absent } },
    { label: "cursor outside the slots", invalid: { ...state, backThrough: b } },
    { label: "cursor disagrees with the last slot", invalid: { ...state, backThrough: a } },
    { label: "missing position state", invalid: { ...state, stalePositions: undefined } },
    { label: "invalid position state", invalid: { ...state, stalePositions: "false" } },
    { label: "missing field", invalid: { ...state, backThrough: undefined } },
  ])("rejects $label on both boundaries", ({ invalid }) => {
    expect(sealGuide(morning, invalid as GuideState)).toBeNull();
    expect(openGuide(morning, sealedPayload({ v: 2, state: invalid }))).toBeNull();
  });

  it("round-trips empty and all-vanished batches without moving slots", () => {
    const empty: GuideState = {
      seen: [],
      skipped: [],
      batch: [],
      focus: null,
      backThrough: null,
      stalePositions: false,
    };
    const vanished: GuideState = { ...empty, batch: [null, null, null] };
    for (const current of [empty, vanished, history(50)]) {
      const token = sealGuide(morning, current)!;
      expect(token.length).toBeLessThanOrEqual(16_384);
      expect(openGuide(evening, token)).toEqual(current);
    }
  });

  it("requests a restart on overflow without dropping history", () => {
    const oversizedState = history(500);
    expect(sealGuide(morning, oversizedState)).toBeNull();
    expect(openGuide(morning, "x".repeat(16_385))).toBeNull();
    expect(openGuide(morning, sealedPayload({ v: 2, state: oversizedState }))).toBeNull();
  });
});
