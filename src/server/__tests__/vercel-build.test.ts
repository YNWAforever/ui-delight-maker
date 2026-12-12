import { createHash } from "node:crypto";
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
it("registers one native wake only on the explicitly opted-in isolated UAT build", async () => {
  const { nativeCrons } = await import("../../../scripts/native-ops-cron.mjs");
  const env = {
    VERCEL_PROJECT_ID: "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ",
    VERCEL_ENV: "production",
    CLIENTOPS_OPS_SCHEDULE: "true",
    CLIENTOPS_NATIVE_OPS: "true",
    CRON_SECRET: "a".repeat(64),
    CLIENTOPS_OPS_OWNER_IDS: "00000000-0000-4000-8000-000000000001",
    CLIENTOPS_OPS_OWNER_SHA256: createHash("sha256")
      .update("00000000-0000-4000-8000-000000000001")
      .digest("hex"),
    APP_BASE_URL: "https://clientops-uat-20260930.vercel.app",
  };
  expect(nativeCrons(env)).toEqual([{ path: "/api/native-ops/tick", schedule: "* * * * *" }]);
  for (const key of Object.keys(env)) expect(nativeCrons({ ...env, [key]: "" })).toEqual([]);
  expect(
    nativeCrons({ ...env, CLIENTOPS_OPS_OWNER_IDS: "00000000-0000-4000-8000-000000000002" }),
  ).toEqual([]);
  expect(scriptSource).toContain("crons: nativeCrons(process.env)");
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
