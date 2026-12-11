import type { McpTokenResolution } from "@/lib/mcp/types";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import { getProfileById } from "@/server/repositories/profiles";
import {
  createOAuthAccessTokenVerifier,
  OAuthTokenError,
} from "@/server/mcp/oauth-verifier.server";
import type { McpProtocolDeps, McpTokenContext } from "@/server/mcp/protocol.server";

/**
 * OAuth 2.1 access for the MCP endpoint, as a second verifier next to `fmcp_?圳 personal tokens.
 *
 * The access token identifies a user (`sub` is the profile id); it never carries a scope that lets
 * a hosted client propose governed writes, so OAuth sessions are read-only in v1. Personal tokens
 * remain the way to opt into proposals.
 */
export type OAuthMcpConfig = {
  issuer: string;
  resource: string;
  baseUrl: string;
};

export const MCP_METADATA_PATH = "/api/mcp-metadata";

export function readOAuthMcpConfig(
  env: Record<string, string | undefined> = process.env,
): OAuthMcpConfig | null {
  // Fail closed: the OAuth path stays inert until an operator opts in, so a deployment that merely
  // has the auth URL and base URL configured cannot advertise an issuer it has not enabled.
  if ((env.CLIENTOPS_MCP_OAUTH ?? "").trim().toLowerCase() !== "true") return null;
  const issuer = (env.NEON_AUTH_URL ?? "").trim().replace(/\/+$/, "");
  const baseUrl = (env.APP_BASE_URL ?? "").trim().replace(/\/+$/, "");
  if (!issuer || !baseUrl) return null;
  const resource = (env.CLIENTOPS_MCP_OAUTH_RESOURCE ?? `${baseUrl}/api/mcp`).trim();
  if (!resource) return null;
  return { issuer, resource, baseUrl };
}

/** RFC 9728 document: what this resource is and which authorization server issues its tokens. */
export function mcpProtectedResourceMetadata(config: OAuthMcpConfig) {
  return {
    resource: config.resource,
    authorization_servers: [config.issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: ["openid", "profile", "email", "offline_access"],
  };
}

/**
 * The `WWW-Authenticate` challenge that starts OAuth discovery.
 *
 * It points at the metadata document instead of relying on the well-known path, because the
 * deployment origin is shared with the app and the metadata route is explicit.
 */
export function mcpOAuthChallenge(config: OAuthMcpConfig) {
  return `Bearer realm="fimmick-clientops", resource_metadata="${config.baseUrl}${MCP_METADATA_PATH}"`;
}

type ProfileLookup = (profileId: string) => Promise<{ id: string; status: string } | null>;
type AuthorizationLookup = typeof loadAuthorizationForProfile;

export function createOAuthMcpAccess(
  config: OAuthMcpConfig | null = readOAuthMcpConfig(),
  deps: {
    verify?: (token: string) => Promise<{ profileId: string; clientId: string | null }>;
    getProfileById?: ProfileLookup;
    loadAuthorization?: AuthorizationLookup;
  } = {},
): Pick<McpProtocolDeps, "resolveOAuthToken"> | null {
  if (!config) return null;
  const verify =
    deps.verify ??
    ((token: string) =>
      createOAuthAccessTokenVerifier({
        issuer: config.issuer,
        resource: config.resource,
      }).verify(token));
  const findProfile = deps.getProfileById ?? getProfileById;
  const loadAuthorization = deps.loadAuthorization ?? loadAuthorizationForProfile;

  return {
    async resolveOAuthToken(rawToken: string): Promise<McpTokenContext | null> {
      let claims: { profileId: string; clientId: string | null };
      try {
        claims = await verify(rawToken);
      } catch (error) {
        // Key-set outages are a service problem, not a bad credential: surface them as 503.
        if (error instanceof OAuthTokenError && error.code === "unavailable") throw error;
        return null;
      }

      const profile = await findProfile(claims.profileId);
      if (!profile || profile.status !== "active") return null;

      const token: McpTokenResolution = {
        credential: { kind: "oauth", clientId: claims.clientId },
        tokenName: "OAuth client",
        profileId: profile.id,
        scopes: ["read"],
      };
      return { token, authorization: await loadAuthorization(profile as never) };
    },
  };
}
