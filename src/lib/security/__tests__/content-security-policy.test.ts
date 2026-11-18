import { describe, expect, it } from "vitest";
import { buildContentSecurityPolicy, createCspNonce } from "../content-security-policy";

const directives = (policy: string) =>
  new Map(
    policy.split(";").map((part) => {
      const [name, ...values] = part.trim().split(/\s+/);
      return [name, values] as const;
    }),
  );

describe("buildContentSecurityPolicy", () => {
  it("allows only same-origin and nonce'd scripts", () => {
    const script = directives(buildContentSecurityPolicy("abc123=="))?.get("script-src");
    expect(script).toEqual(["'self'", "'nonce-abc123=='"]);
    expect(script).not.toContain("'unsafe-inline'");
    expect(script).not.toContain("'unsafe-eval'");
  });

  it("blocks plugins, base hijacking, foreign form posts and framing", () => {
    const policy = directives(buildContentSecurityPolicy("n"));
    expect(policy.get("object-src")).toEqual(["'none'"]);
    expect(policy.get("base-uri")).toEqual(["'self'"]);
    expect(policy.get("form-action")).toEqual(["'self'"]);
    expect(policy.get("frame-ancestors")).toEqual(["'none'"]);
    expect(policy.get("connect-src")).toEqual(["'self'"]);
  });
});

describe("createCspNonce", () => {
  it("returns 128 random bits as base64, fresh each call", () => {
    const nonces = new Set(Array.from({ length: 50 }, createCspNonce));
    expect(nonces.size).toBe(50);
    for (const nonce of nonces) {
      expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(atob(nonce)).toHaveLength(16);
    }
  });
});
