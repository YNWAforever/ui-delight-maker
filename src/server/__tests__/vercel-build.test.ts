import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const scriptSource = readFileSync(
  new URL("../../../scripts/vercel-build.mjs", import.meta.url),
  "utf8",
);

describe("vercel build output", () => {
  it("preserves TanStack Start SSR route match ids", () => {
    expect(scriptSource).not.toContain("fixSsrId");
    expect(scriptSource).not.toMatch(/lastMatchId:"/);
  });
});

describe("vercel static security headers", () => {
  it("sends the hardening headers on every route", () => {
    for (const header of [
      '"X-Frame-Options": "DENY"',
      '"X-Content-Type-Options": "nosniff"',
      '"Referrer-Policy": "strict-origin-when-cross-origin"',
      '"Permissions-Policy":',
      '"Cross-Origin-Opener-Policy": "same-origin"',
    ]) {
      expect(scriptSource).toContain(header);
    }
  });

  it("leaves the CSP to the SSR handler so the nonce policy is the only one", () => {
    expect(scriptSource).not.toMatch(/"Content-Security-Policy":/);
  });

  it("does not publish Vite's source-path manifest", () => {
    expect(scriptSource).toMatch(/rmSync\(resolve\(STATIC_DIR, "\.vite"\)/);
  });
});
