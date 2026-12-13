import { readOAuthMcpConfig, type OAuthMcpConfig } from "@/server/mcp/oauth-access.server";
import { callbackProvider, CALLBACK_RESOURCE, isGrokCallback } from "./callback-oauth.server";

/**
 * Browser-facing OAuth page transitions.
 *
 * The login and consent pages live on the app origin, while the authorization server lives on the
 * Neon Auth origin. Proxying the two calls here keeps the browser same-origin (no CORS dependency)
 * and forwards the user's session cookie server-side, which is what the auth server needs to know
 * who is approving the client.
 *
 * `oauth_query` is the signed, expiring authorization request the auth server put in the page URL.
 * It is passed back exactly as received; nothing here parses or rewrites it.
 */
export type OAuthPageAction = "consent" | "continue";

export type OAuthPageResponse = { redirect?: boolean; url?: string };

export class OAuthPageError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "OAuthPageError";
    this.status = status;
  }
}

function issuerFor(config: OAuthMcpConfig | null) {
  if (!config) throw new OAuthPageError(404, "OAuth is not configured");
  return config.issuer;
}

function requireQuery(value: unknown) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new OAuthPageError(400, "The authorization request is missing");
  }
  return value;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Forward one page transition to the authorization server.
 *
 * Returns the JSON body (`{ redirect, url }`) so the page can navigate; a non-2xx response or a
 * body without a URL becomes an `OAuthPageError` rather than a silent no-op.
 */
export async function forwardOAuthPageAction(
  action: OAuthPageAction,
  input: {
    body: unknown;
    cookie: string | null;
    config?: OAuthMcpConfig | null;
    fetch?: FetchLike;
  },
): Promise<OAuthPageResponse> {
  const config = input.config === undefined ? readOAuthMcpConfig() : input.config;
  const issuer = issuerFor(config);
  const payload = (input.body ?? {}) as Record<string, unknown>;
  const oauthQuery = requireQuery(payload.oauth_query);
  if (action === "consent" && payload.accept === true) {
    const query = new URLSearchParams(oauthQuery);
    const clients = query.getAll("client_id"),
      resources = query.getAll("resource"),
      redirects = query.getAll("redirect_uri");
    const dedicated = process.env.CLIENTOPS_CALLBACK_WRITE_CLIENT;
    if (resources.includes(CALLBACK_RESOURCE) || (dedicated && clients.includes(dedicated))) {
      if (
        !callbackProvider() ||
        clients.length !== 1 ||
        clients[0] !== dedicated ||
        resources.length !== 1 ||
        resources[0] !== CALLBACK_RESOURCE ||
        redirects.length !== 1 ||
        !isGrokCallback(redirects[0])
      ) {
        throw new OAuthPageError(400, "Start again from the dedicated callback connection.");
      }
    }
  }

  const body: Record<string, unknown> =
    action === "continue"
      ? { selected: true, oauth_query: oauthQuery }
      : { accept: payload.accept === true, oauth_query: oauthQuery };

  const doFetch = input.fetch ?? fetch;
  const response = await doFetch(`${issuer}/oauth2/${action}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // The authorization server answers MISSING_OR_NULL_ORIGIN to server-to-server calls that
      // omit the page origin, so the bridge presents the app origin it is acting for.
      origin: config?.baseUrl ?? "",
      ...(input.cookie ? { cookie: input.cookie } : {}),
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new OAuthPageError(
      response.status >= 500 ? 502 : response.status,
      response.status >= 500
        ? "The sign-in service is temporarily unavailable"
        : "The authorization request was rejected",
    );
  }

  const result = (await response.json().catch(() => null)) as OAuthPageResponse | null;
  if (!result || typeof result.url !== "string" || result.url.trim().length === 0) {
    throw new OAuthPageError(502, "The sign-in service returned no redirect");
  }
  return { redirect: result.redirect === true, url: result.url };
}
