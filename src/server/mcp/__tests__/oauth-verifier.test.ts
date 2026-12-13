import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  OAuthTokenError,
  createOAuthAccessTokenVerifier,
} from "@/server/mcp/oauth-verifier.server";

const ISSUER = "https://probe.neonauth.example.test/neondb/auth";
const RESOURCE = "https://app.example.test/api/mcp";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const jwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string };
const JWKS = { keys: [{ ...jwk, kid: "test-key" }] };

function base64url(value: Buffer | string) {
  return Buffer.from(value)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function makeToken(
  claims: Record<string, unknown>,
  options: { header?: Record<string, unknown>; key?: typeof privateKey } = {},
) {
  const header = { alg: "EdDSA", typ: "JWT", kid: "test-key", ...(options.header ?? {}) };
  const encodedHeader = base64url(JSON.stringify(header));
  const encodedPayload = base64url(JSON.stringify(claims));
  const signature = sign(
    null,
    Buffer.from(`${encodedHeader}.${encodedPayload}`),
    options.key ?? privateKey,
  );
  return `${encodedHeader}.${encodedPayload}.${base64url(signature)}`;
}

function validClaims(overrides: Record<string, unknown> = {}) {
  return {
    iss: ISSUER,
    aud: RESOURCE,
    sub: "profile-1",
    client_id: "client-1",
    scope: "openid profile offline_access",
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  };
}

function verifier(overrides: Partial<Parameters<typeof createOAuthAccessTokenVerifier>[0]> = {}) {
  return createOAuthAccessTokenVerifier({
    issuer: ISSUER,
    resource: RESOURCE,
    fetchJson: async () => JWKS,
    ...overrides,
  });
}

describe("OAuth access token verifier", () => {
  it("requires a callback-only audience for the confirmation resource", async () => {
    const strict = verifier({ exclusiveAudience: true });
    await expect(
      strict.verify(
        makeToken(validClaims({ aud: [RESOURCE, "https://app.example.test/api/mcp"] })),
      ),
    ).rejects.toThrow();
    await expect(strict.verify(makeToken(validClaims({ aud: [RESOURCE] })))).resolves.toMatchObject(
      { profileId: "profile-1" },
    );
  });
  it("accepts only this issuer's UserInfo alongside the dedicated resource for openid", async () => {
    const strict = verifier({ exclusiveAudience: true });
    const userinfo = ISSUER + "/oauth2/userinfo";
    for (const aud of [
      [userinfo, RESOURCE],
      [RESOURCE, userinfo],
    ]) {
      await expect(strict.verify(makeToken(validClaims({ aud })))).resolves.toMatchObject({
        clientId: "client-1",
        profileId: "profile-1",
      });
    }
    for (const aud of [
      [userinfo],
      [userinfo, RESOURCE, RESOURCE],
      [RESOURCE, RESOURCE],
      [RESOURCE, userinfo + "/"],
      [RESOURCE, "https://another.neon.tech/clientops_uat/auth/oauth2/userinfo"],
      [RESOURCE, userinfo, "https://app.example.test/api/mcp"],
    ]) {
      await expect(strict.verify(makeToken(validClaims({ aud })))).rejects.toMatchObject({
        code: "invalid_token",
      });
    }
    for (const scope of ["profile email offline_access", "openid-extra", "", undefined]) {
      await expect(
        strict.verify(makeToken(validClaims({ aud: [userinfo, RESOURCE], scope }))),
      ).rejects.toMatchObject({ code: "invalid_token" });
    }
  });
  it("accepts a valid EdDSA token and reports identity and scopes", async () => {
    const claims = await verifier().verify(makeToken(validClaims()));
    expect(claims).toMatchObject({
      profileId: "profile-1",
      clientId: "client-1",
      scopes: ["openid", "profile", "offline_access"],
    });
    expect(claims.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it("accepts an audience array that contains the resource", async () => {
    const claims = await verifier().verify(
      makeToken(validClaims({ aud: [`${ISSUER}/oauth2/userinfo`, RESOURCE] })),
    );
    expect(claims.profileId).toBe("profile-1");
  });

  it("rejects a token minted for another resource", async () => {
    await expect(
      verifier().verify(makeToken(validClaims({ aud: "https://other.example.test/api" }))),
    ).rejects.toThrow(/not for this resource/);
  });

  it("rejects a sibling branch issuer even though the signature is valid", async () => {
    // Signing keys are shared across branches, so only the issuer check separates them.
    const sibling = makeToken(
      validClaims({ iss: "https://sibling.neonauth.example.test/neondb/auth" }),
    );
    await expect(verifier().verify(sibling)).rejects.toThrow(/Issuer is not trusted/);
  });

  it("rejects an expired token", async () => {
    const token = makeToken(validClaims({ exp: Math.floor(Date.now() / 1000) - 3600 }));
    await expect(verifier().verify(token)).rejects.toMatchObject({ code: "expired_token" });
  });

  it("rejects a tampered payload", async () => {
    const token = makeToken(validClaims());
    const [header, , signature] = token.split(".");
    const forged = `${header}.${base64url(JSON.stringify(validClaims({ sub: "profile-2" })))}.${signature}`;
    await expect(verifier().verify(forged)).rejects.toThrow(/Signature is invalid/);
  });

  it("rejects an unsupported algorithm before touching keys", async () => {
    const token = makeToken(validClaims(), { header: { alg: "HS256" } });
    await expect(verifier().verify(token)).rejects.toThrow(/Unsupported token algorithm/);
  });

  it("rejects an unknown key id", async () => {
    const token = makeToken(validClaims(), { header: { kid: "retired-key" } });
    await expect(verifier().verify(token)).rejects.toThrow(/key is not published/);
  });

  it("rejects a token without a subject", async () => {
    await expect(verifier().verify(makeToken(validClaims({ sub: "" })))).rejects.toThrow(
      /no subject/,
    );
  });

  it("reports an unavailable key set as a distinct error", async () => {
    const unavailable = createOAuthAccessTokenVerifier({
      issuer: ISSUER,
      resource: RESOURCE,
      fetchJson: async () => {
        throw new Error("network down");
      },
    });
    await expect(unavailable.verify(makeToken(validClaims()))).rejects.toBeInstanceOf(
      OAuthTokenError,
    );
    await expect(unavailable.verify(makeToken(validClaims()))).rejects.toMatchObject({
      code: "unavailable",
    });
  });

  it("caches the key set between calls", async () => {
    let fetches = 0;
    const cached = createOAuthAccessTokenVerifier({
      issuer: ISSUER,
      resource: RESOURCE,
      fetchJson: async () => {
        fetches += 1;
        return JWKS;
      },
    });
    await cached.verify(makeToken(validClaims()));
    await cached.verify(makeToken(validClaims()));
    expect(fetches).toBe(1);
  });
});
