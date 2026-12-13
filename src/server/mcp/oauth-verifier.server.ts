import { createPublicKey, verify as verifySignature } from "node:crypto";

/**
 * Access-token verification for the Managed Better Auth OAuth provider.
 *
 * The provider issues EdDSA (Ed25519) JWTs whose `aud` is this MCP server's resource URL. Two
 * checks carry the security weight, and neither is optional:
 *
 * - `iss` must equal the branch issuer exactly. Every branch of a Neon project shares signing
 *   keys, so a valid signature from a sibling branch would pass a signature-only check.
 * - `aud` must contain the resource. A token minted for a different API must not open this one.
 *
 * The module is dependency-free on purpose: `node:crypto` verifies Ed25519, the JWKS fetch is
 * injected (and cached), and nothing here touches the database or reads env directly, so the
 * whole contract is testable with a locally generated key.
 */

export const OAUTH_ALGORITHM = "EdDSA";
const CLOCK_SKEW_SECONDS = 60;
const JKWS_CACHE_MS = 10 * 60 * 1000;

export type OAuthClaims = {
  profileId: string;
  clientId: string | null;
  scopes: string[];
  expiresAt: number;
};

export type OAuthVerifierConfig = {
  issuer: string;
  resource: string;
  /** No second application resource. OpenID tokens may also designate the issuer's UserInfo endpoint. */
  exclusiveAudience?: boolean;
  jwksUrl?: string;
  fetchJson?: (url: string) => Promise<unknown>;
  now?: () => number;
};

export class OAuthTokenError extends Error {
  readonly code: "invalid_token" | "expired_token" | "unavailable";

  constructor(code: OAuthTokenError["code"], message: string) {
    super(message);
    this.name = "OAuthTokenError";
    this.code = code;
  }
}

type Jwk = { kty?: string; crv?: string; kid?: string; x?: string };

function decodeSegment(segment: string) {
  const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

function parseJsonObject(buffer: Buffer): Record<string, unknown> | null {
  try {
    const value = JSON.parse(buffer.toString("utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function audienceIncludes(audience: unknown, resource: string) {
  if (typeof audience === "string") return audience === resource;
  if (Array.isArray(audience)) return audience.some((entry) => entry === resource);
  return false;
}

export function createOAuthAccessTokenVerifier(config: OAuthVerifierConfig) {
  const { issuer, resource } = config;
  if (!issuer.trim() || !resource.trim()) {
    throw new Error("OAuth verifier requires an issuer and a resource");
  }
  const jwksUrl = config.jwksUrl ?? `${issuer.replace(/\/$/, "")}/.well-known/jwks.json`;
  const fetchJson =
    config.fetchJson ??
    (async (url: string) => {
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new OAuthTokenError("unavailable", "Keys are unavailable");
      return response.json();
    });
  const now = config.now ?? (() => Date.now());

  let keys: Jwk[] = [];
  let keysFetchedAt = 0;

  async function loadKeys(force = false): Promise<Jwk[]> {
    const fresh = Date.now() - keysFetchedAt < JKWS_CACHE_MS;
    if (!force && keys.length > 0 && fresh) return keys;
    let payload: unknown;
    try {
      payload = await fetchJson(jwksUrl);
    } catch (error) {
      if (error instanceof OAuthTokenError) throw error;
      throw new OAuthTokenError("unavailable", "Keys are unavailable");
    }
    const candidates = (payload as { keys?: unknown })?.keys;
    if (!Array.isArray(candidates)) {
      throw new OAuthTokenError("unavailable", "Keys are malformed");
    }
    keys = candidates.filter((candidate): candidate is Jwk => {
      const key = candidate as Jwk;
      return key?.kty === "OKP" && key.crv === "Ed25519" && typeof key.x === "string";
    });
    keysFetchedAt = Date.now();
    if (keys.length === 0) throw new OAuthTokenError("unavailable", "No Ed25519 keys published");
    return keys;
  }

  async function verify(
    token: string,
    options: { forceRefresh?: boolean } = {},
  ): Promise<OAuthClaims> {
    const segments = token.split(".");
    if (segments.length !== 3) throw new OAuthTokenError("invalid_token", "Malformed token");
    const [encodedHeader, encodedPayload, encodedSignature] = segments;
    if (!encodedHeader || !encodedPayload || !encodedSignature) {
      throw new OAuthTokenError("invalid_token", "Malformed token");
    }

    const header = parseJsonObject(decodeSegment(encodedHeader));
    if (!header || header.alg !== OAUTH_ALGORITHM) {
      throw new OAuthTokenError("invalid_token", "Unsupported token algorithm");
    }
    const kid = typeof header.kid === "string" ? header.kid : null;

    const available = await loadKeys(options.forceRefresh === true);
    const candidates = kid ? available.filter((key) => key.kid === kid) : available;
    if (candidates.length === 0) {
      throw new OAuthTokenError("invalid_token", "Token key is not published");
    }

    const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, "utf8");
    const signature = decodeSegment(encodedSignature);
    const verified = candidates.some((candidate) => {
      try {
        const publicKey = createPublicKey({ key: candidate, format: "jwk" });
        return verifySignature(null, signingInput, publicKey, signature);
      } catch {
        return false;
      }
    });
    if (!verified) throw new OAuthTokenError("invalid_token", "Signature is invalid");

    const payload = parseJsonObject(decodeSegment(encodedPayload));
    if (!payload) throw new OAuthTokenError("invalid_token", "Malformed claims");
    if (payload.iss !== issuer) throw new OAuthTokenError("invalid_token", "Issuer is not trusted");
    const scopes =
      typeof payload.scope === "string"
        ? payload.scope
            .split(" ")
            .map((scope) => scope.trim())
            .filter(Boolean)
        : [];
    const aud = payload.aud;
    // Better Auth includes the issuer's UserInfo endpoint in an OpenID access token.
    // Require the exact application audience even when this one companion is present.
    const withUserInfo =
      Array.isArray(aud) &&
      aud.length === 2 &&
      scopes.includes("openid") &&
      aud.includes(issuer + "/oauth2/userinfo") &&
      resource !== issuer + "/oauth2/userinfo";
    if (
      !audienceIncludes(aud, resource) ||
      (config.exclusiveAudience && Array.isArray(aud) && aud.length !== 1 && !withUserInfo)
    ) {
      throw new OAuthTokenError("invalid_token", "Token is not for this resource");
    }
    if (typeof payload.exp !== "number") {
      throw new OAuthTokenError("invalid_token", "Token has no expiry");
    }
    const nowSeconds = Math.floor(now() / 1000);
    if (payload.exp + CLOCK_SKEW_SECONDS <= nowSeconds) {
      throw new OAuthTokenError("expired_token", "Token has expired");
    }
    const profileId = typeof payload.sub === "string" ? payload.sub.trim() : "";
    if (!profileId) throw new OAuthTokenError("invalid_token", "Token has no subject");

    return {
      profileId,
      clientId: typeof payload.client_id === "string" ? payload.client_id : null,
      scopes,
      expiresAt: payload.exp,
    };
  }

  return { verify, jwksUrl };
}
