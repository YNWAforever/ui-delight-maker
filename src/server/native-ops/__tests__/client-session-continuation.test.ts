import { describe, expect, it } from "vitest";
import type { ClientSessionState } from "@/lib/client-session-state";
import type { ClientSessionStep } from "@/lib/client-sessions";
import { previewKey, sealPreview } from "@/server/commands/draft-preview.server";
import { openGuide, sealGuide } from "../sales-guide-continuation.server";
import {
  clientSessionStepKey,
  openClientSession,
  sealClientSession,
  type ClientSessionBinding,
} from "../client-session-continuation.server";

const binding: ClientSessionBinding = {
  owner: "owner",
  client: "client",
  consent: "consent",
  key: "ab".repeat(32),
  date: "2026-12-20",
  zone: "Asia/Hong_Kong",
};
const a = "a".repeat(24);
const b = "b".repeat(24);
const c = "c".repeat(24);
const review_id = "00000000-0000-4000-8000-000000000001";
const focus = { reference: b, step: c, expectation: { review_id, version: 1 } };
const state: ClientSessionState = {
  frames: [{ options: [a, b], page: 0 }],
  skipped: [a + ":" + c],
  focus,
};

function payload(value: unknown, purpose = "client-session-v1", v = 1) {
  const { key, owner, client, consent, date, zone } = binding;
  return sealPreview(previewKey(key, [purpose, owner, client, consent, date, zone]), {
    v,
    state: value,
  });
}

describe("sealed client session", () => {
  it("uses only the sealed original even after the previous object is modified", () => {
    const previous = structuredClone(state);
    const token = sealClientSession(binding, previous)!;
    previous.frames[0].options.reverse();
    previous.focus!.expectation!.version = 2;
    previous.skipped.length = 0;
    expect(openClientSession(binding, token)).toEqual(state);
    expect(openClientSession(binding, payload(state))).toEqual(state);
  });

  it.each([
    ["owner", "other"],
    ["client", "other"],
    ["consent", "changed"],
    ["date", "2026-12-21"],
    ["zone", "Asia/Singapore"],
    ["key", "cd".repeat(32)],
    ["key", binding.key + "!"],
  ])("rejects a changed %s", (key, value) => {
    const token = sealClientSession(binding, state)!;
    expect(openClientSession({ ...binding, [key]: value }, token)).toBeNull();
  });

  it("isolates both directions from Daily Guide, other purposes and versions", () => {
    const guide = sealGuide(binding, {
      seen: [[a, b]],
      batch: [a],
      skipped: [],
      focus: a,
      backThrough: null,
      stalePositions: false,
    })!;
    expect(openGuide(binding, guide)).toBeTruthy();
    expect(openClientSession(binding, guide)).toBeNull();
    expect(openGuide(binding, sealClientSession(binding, state)!)).toBeNull();
    expect(openClientSession(binding, payload(state, "other"))).toBeNull();
    expect(openClientSession(binding, payload(state, undefined, 2))).toBeNull();
  });

  it("rejects noncanonical pad bits even when they decode to the same sealed bytes", () => {
    const token = [payload(state), payload({ ...state, focus: null })].find(
      (value) => value.length % 4,
    )!;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const alias = token.slice(0, -1) + alphabet[alphabet.indexOf(token.at(-1)!) + 1];
    expect(Buffer.from(alias, "base64url")).toEqual(Buffer.from(token, "base64url"));
    expect(openClientSession(binding, token)).toBeTruthy();
    expect(openClientSession(binding, alias)).toBeNull();
  });

  it("rejects alteration, alternative encodings and oversized tokens", () => {
    const token = sealClientSession(binding, state)!;
    const changed = (token[0] === "A" ? "B" : "A") + token.slice(1);
    for (const invalid of [changed, token.slice(1), token + "=", token + "\n", "A".repeat(16385)]) {
      expect(openClientSession(binding, invalid)).toBeNull();
    }
    const frames = Array.from({ length: 8 }, (_, level) => ({
      options: Array.from({ length: 96 }, (_, i) =>
        (level * 96 + i).toString(16).padStart(24, "0"),
      ),
      page: 0,
      parent: level ? ((level - 1) * 96).toString(16).padStart(24, "0") : undefined,
    }));
    const bounded = { frames: frames.slice(0, 1), focus: null, skipped: [] };
    expect(openClientSession(binding, sealClientSession(binding, bounded)!)).toEqual(bounded);
    const deep = {
      ...bounded,
      frames: frames.map((f) => ({ ...f, options: f.options.slice(0, 1) })),
    };
    expect(openClientSession(binding, sealClientSession(binding, deep)!)).toEqual(deep);
    const large = { frames, focus: null, skipped: [] };
    expect(payload(large).length).toBeGreaterThan(16_384);
    expect(sealClientSession(binding, large)).toBeNull();
    expect(openClientSession(binding, payload(large))).toBeNull();
  });

  it("round-trips the refresh requirement without allowing a simultaneous focus", () => {
    const stale = { ...state, focus: null, stalePositions: true as const };
    const token = sealClientSession(binding, stale);
    expect(token).toBeTypeOf("string");
    expect(openClientSession(binding, token!)).toEqual(stale);
    const invalid = { ...stale, focus };
    expect(sealClientSession(binding, invalid)).toBeNull();
    expect(openClientSession(binding, payload(invalid))).toBeNull();
  });

  it.each(["seal", "open"])("enforces aggregate size and uniqueness on %s", (boundary) => {
    const nested = (options: string[]) => ({
      frames: [
        { options: [a, b], page: 0 },
        { parent: a, options, page: 0 },
      ],
      focus: null,
      skipped: [],
    });
    const children = Array.from({ length: 94 }, (_, i) => i.toString(16).padStart(24, "0"));
    const full = nested(children);
    expect(openClientSession(binding, sealClientSession(binding, full)!)).toEqual(full);
    for (const invalid of [nested([b, c]), nested([...children, c])]) {
      const token = payload(invalid);
      expect(token.length).toBeLessThan(16_384);
      const rejected =
        boundary === "seal"
          ? sealClientSession(binding, invalid) === null
          : openClientSession(binding, token) === null;
      expect.soft(rejected, "invalid child count " + invalid.frames[1].options.length).toBe(true);
    }
  });

  it("rejects invalid or extra private state at both boundaries", () => {
    const frame = state.frames[0];
    for (const invalid of [
      { ...state, query: "private" },
      { ...state, frames: Array(9).fill(frame) },
      { ...state, frames: [{ ...frame, page: 1 }] },
      { ...state, frames: [{ options: [a, b, b], page: 0 }] },
      { ...state, frames: [{ ...frame, title: "private" }] },
      { ...state, skipped: [c + ":" + a] },
      { ...state, skipped: [a + ":" + c, a + ":" + b] },
      { ...state, skipped: [b + ":" + c] },
      ...[
        { reference: c },
        { step: "bad" },
        { url: "private" },
        { expectation: {} },
        { expectation: { review_id: "bad" } },
        { expectation: { version: 0 } },
        { expectation: { version: 1.1 } },
        { expectation: { version: Number.MAX_SAFE_INTEGER + 1 } },
        { expectation: { version: 1, receipt: review_id } },
      ].map((extra) => ({ ...state, focus: { ...focus, ...extra } })),
    ]) {
      expect(sealClientSession(binding, invalid)).toBeNull();
      expect(openClientSession(binding, payload(invalid))).toBeNull();
    }
  });
});

describe("client session step identity", () => {
  const link = {
    label: "Review",
    url: "https://example.test/review",
    audience: "you",
    expires_at: "2026-12-21",
  } as const;
  const step = {
    action: "quotation_submission",
    owner: "Sales",
    label: "Submit",
    reason: "Ready",
    amount: { currency: "HKD", value: 10 },
    due: "2026-12-20",
    link,
    expectation: { version: 1 },
  } as const;
  const key = (value: Omit<ClientSessionStep, "key">) => clientSessionStepKey("owner", a, value);

  it("includes identity and meaningful terms but ignores age and check time", () => {
    const original = key(step);
    expect(original).toMatch(/^[a-f0-9]{24}$/);
    const later = { ...step, age: 3, as_of: "2026-12-20T13:00:00Z" };
    expect(key(later)).toBe(original);
    expect(clientSessionStepKey("other", a, step)).not.toBe(original);
    expect(clientSessionStepKey("owner", b, step)).not.toBe(original);
    for (const change of [
      { action: "quotation_issue" as const },
      { owner: "Manager" },
      { reason: "Updated" },
      { label: "Send" },
      { due: null },
      { amount: { ...step.amount, value: 11 } },
      { link: { ...link, url: "https://example.test/other" } },
      { link: { ...link, audience: "manager" as const } },
      { link: { ...link, expires_at: "2026-12-22" } },
      { expectation: { version: 2 } },
    ])
      expect(key({ ...step, ...change })).not.toBe(original);
  });

  it("canonicalizes nested arguments while binding the call and review expectation", () => {
    const call = { name: "prepare_campaign_brief", arguments: { work: { a: 1, b: 2 } } } as const;
    const prepare = { ...step, link: undefined, call };
    const original = key(prepare);
    expect(key({ ...prepare, call: { ...call, arguments: { work: { b: 2, a: 1 } } } })).toBe(
      original,
    );
    expect(key({ ...prepare, call: { ...call, arguments: { work: { a: 1, b: 3 } } } })).not.toBe(
      original,
    );
    expect(key({ ...prepare, expectation: { review_id } })).not.toBe(original);
  });
});
