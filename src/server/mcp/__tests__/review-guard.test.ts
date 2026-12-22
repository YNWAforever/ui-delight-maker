import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  openReviewGuard,
  commercialReviewTarget,
  reviewGuardDecision,
  sealReviewGuard,
  type ReviewGuardClaims,
} from "@/server/commands/review-guard.server";
import { sealClientSession } from "@/server/native-ops/client-session-continuation.server";

describe("guided review decisions under the parent lock", () => {
  const old = randomUUID(),
    current = randomUUID();
  it.each([
    [null, null, undefined, false, "create"],
    [null, current, undefined, true, "reuse"],
    [current, current, undefined, true, "reuse"],
    [current, current, current, true, "reuse"],
    [null, current, undefined, false, "conflict"],
    [current, current, undefined, false, "conflict"],
    [null, current, current, false, "replace"],
    [current, current, current, false, "replace"],
    [current, current, old, false, "conflict"],
    [old, null, undefined, false, "gone"],
    [null, null, old, false, "gone"],
    [old, current, undefined, true, "conflict"],
    [old, current, current, false, "conflict"],
    [null, current, old, false, "conflict"],
  ] as const)(
    "expected %s current %s replacement %s identical %s → %s",
    (expectedReviewId, currentReviewId, replaceReviewId, identical, decision) => {
      expect(
        reviewGuardDecision({ expectedReviewId, currentReviewId, replaceReviewId, identical }),
      ).toBe(decision);
    },
  );
  it("never treats a past receipt as authority to replace the winner", () => {
    const replay = {
      expectedReviewId: null,
      currentReviewId: current,
      receipt: old,
      identical: false,
    };
    expect(reviewGuardDecision(replay)).toBe("conflict");
  });
});

describe("sealed review expectation", () => {
  it("separates commercial slots sharing a physical parent and pins each purpose", () => {
    const id = randomUUID();
    const kinds = [
      "comparison",
      "promotion",
      "outcome",
      "conversion",
      "scope",
      "revision",
      "pricing",
    ] as const;
    const keys = kinds.map((kind) => commercialReviewTarget(kind, id).purposeKey);
    expect(new Set(keys).size).toBe(kinds.length);
    for (const kind of kinds) {
      const target = commercialReviewTarget(kind, id);
      expect(target.purposeKey).toMatch(/^[a-f0-9]{64}$/);
      expect(commercialReviewTarget(kind, id)).toEqual(target);
      expect(commercialReviewTarget(kind, randomUUID()).purposeKey).not.toEqual(target.purposeKey);
    }
  });
  const identity = { owner: randomUUID(), client: "a".repeat(64), consent: "b".repeat(64) };
  const binding = { ...identity, key: "0f".repeat(32) };
  const claims: ReviewGuardClaims = {
    ...identity,
    purpose: "client-session-preview",
    parentKind: "campaign",
    parentId: randomUUID(),
    sessionId: randomUUID(),
    purposeKey: "invitation",
    step: "c".repeat(24),
    expectedReviewId: randomUUID(),
  };
  it("requires the issuing owner, client, consent and key and canonical encoding", () => {
    const token = sealReviewGuard(binding, claims)!;
    expect(openReviewGuard(binding, token)).toEqual(claims);
    for (const change of [
      { owner: randomUUID() },
      { client: "d".repeat(64) },
      { consent: "e".repeat(64) },
      { key: "f".repeat(64) },
    ])
      expect(openReviewGuard({ ...binding, ...change }, token)).toBeNull();
    for (const bad of [
      token + "=",
      "!",
      (token[0] === "a" ? "b" : "a") + token.slice(1),
      "a".repeat(16385),
    ])
      expect(openReviewGuard(binding, bad)).toBeNull();
  });
  it("I5 expires machine guards even if the closed row has already aged out", () => {
    const token = sealReviewGuard(binding, claims)!;
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 61 * 60_000);
    try {
      expect(openReviewGuard(binding, token) === null).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });
  it("rejects foreign purposes, malformed claims and session continuations", () => {
    for (const change of [
      { owner: randomUUID() },
      { purpose: "client-session" },
      { step: "campaign" },
      { parentKind: "other" },
      { extra: "claim" },
      { expectedReviewId: "receipt" },
    ])
      expect(sealReviewGuard(binding, { ...claims, ...change } as ReviewGuardClaims)).toBeNull();
    const token = sealClientSession(
      { ...binding, date: "2026-12-20", zone: "Asia/Singapore" },
      { frames: [], skipped: [], focus: null },
    );
    expect(token).toBeTruthy();
    expect(openReviewGuard(binding, token!)).toBeNull();
  });
});
