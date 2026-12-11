import { describe, expect, it } from "vitest";

import {
  MCP_METADATA_PATH,
  createOAuthMcpAccess,
  mcpOAuthChallenge,
  mcpProtectedResourceMetadata,
  readOAuthMcpConfig,
} from "@/server/mcp/oauth-access.server";
import { OAuthTokenError } from "@/server/mcp/oauth-verifier.server";

const CONFIG = {
  issuer: "https://probe.neonauth.example.test/neondb/auth",
  resource: "https://app.example.test/api/mcp",
  baseUrl: "https://app.example.test",
};

function profileStub(overrides: Record<string, unknown> = {}) {
  return { id: "user-1", status: "active", ...overrides } as never;
}

function authorizationStub() {
  return {
    actor: { profileId: "user-1" },
    session: { profile: { id: "user-1" } },
  } as never;
}

describe("OAuth MCP access", () => {
  it("reads configuration only when both env values exist", () => {
    expect(readOAuthMcpConfig({})).toBeNull();
    expect(readOAuthMcpConfig({ NEON_AUTH_URL: CONFIG.issuer })).toBeNull();
    expect(readOAuthMcpConfig({ APP_BASE_URL: CONFIG.baseUrl })).toBeNull();
    // Both env values but no explicit opt-in: the path must stay inert on deployments that have
    // not enabled the provider (production currently has both variables set).
    expect(
      readOAuthMcpConfig({ NEON_AUTH_URL: CONFIG.issuer, APP_BASE_URL: CONFIG.baseUrl }),
    ).toBeNull();
    expect(
      readOAuthMcpConfig({
        NEON_AUTH_URL: `${CONFIG.issuer}/`,
        CLIENTOPS_MCP_OAUTH: "true",
        APP_BASE_URL: `${CONFIG.baseUrl}/`,
      }),
    ).toEqual(CONFIG);
  });

  it("advertises the resource and its authorization server", () => {
    expect(mcpProtectedResourceMetadata(CONFIG)).toMatchObject({
      resource: CONFIG.resource,
      authorization_servers: [CONFIG.issuer],
      bearer_methods_supported: ["header"],
    });
  });

  it("points the challenge at the metadata document", () => {
    const challenge = mcpOAuthChallenge(CONFIG);
    expect(challenge).toContain("resource_metadata=");
    expect(challenge).toContain(`${CONFIG.baseUrl}${MCP_METADATA_PATH}`);
  });

  it("does not exist without configuration", () => {
    expect(createOAuthMcpAccess(null)).toBeNull();
  });

  it("resolves an access token to the same context shape, read-only", async () => {
    const access = createOAuthMcpAccess(CONFIG, {
      verify: async () => ({ profileId: "user-1", clientId: "client-9" }),
      getProfileById: async () => profileStub(),
      loadAuthorization: async () => authorizationStub(),
    });

    const context = await access!.resolveOAuthToken!("token");
    expect(context?.token).toEqual({
      credential: { kind: "oauth", clientId: "client-9" },
      tokenName: "OAuth client",
      profileId: "user-1",
      scopes: ["read"],
    });
    expect(context?.authorization).toBeDefined();
  });

  it("refuses an inactive profile", async () => {
    const access = createOAuthMcpAccess(CONFIG, {
      verify: async () => ({ profileId: "user-1", clientId: null }),
      getProfileById: async () => profileStub({ status: "deactivated" }),
      loadAuthorization: async () => authorizationStub(),
    });
    await expect(access!.resolveOAuthToken!("token")).resolves.toBeNull();
  });

  it("treats an invalid token as unauthenticated", async () => {
    const access = createOAuthMcpAccess(CONFIG, {
      verify: async () => {
        throw new OAuthTokenError("invalid_token", "Signature is invalid");
      },
      getProfileById: async () => profileStub(),
      loadAuthorization: async () => authorizationStub(),
    });
    await expect(access!.resolveOAuthToken!("token")).resolves.toBeNull();
  });

  it("surfaces a key-set outage instead of pretending the token is bad", async () => {
    const access = createOAuthMcpAccess(CONFIG, {
      verify: async () => {
        throw new OAuthTokenError("unavailable", "Keys are unavailable");
      },
      getProfileById: async () => profileStub(),
      loadAuthorization: async () => authorizationStub(),
    });
    await expect(access!.resolveOAuthToken!("token")).rejects.toBeInstanceOf(OAuthTokenError);
  });
});
