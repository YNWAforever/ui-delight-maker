/**
 * OAuth login hand-off.
 *
 * When an MCP client starts an OAuth flow, the authorization server sends the browser to the login
 * page with the signed request in `oauth_query`. Two things then have to happen:
 *
 * - an anonymous visitor signs in with that query in the sign-in body, and the auth server resumes
 *   the flow by returning the URL to visit next;
 * - a visitor who already has a session skips the form and resumes through `/api/oauth/continue`.
 *
 * The query is opaque here: it is read from the URL and handed back unchanged.
 */
export function readOAuthQuery(): string | null {
  if (typeof window === "undefined") return null;
  const query = new URLSearchParams(window.location.search).get("oauth_query");
  return query && query.trim().length > 0 ? query : null;
}

export function oauthSignInBody(query: string | null): Record<string, string> {
  return query ? { oauth_query: query } : {};
}

/** Resume a pending authorization; resolves to the URL to visit, or null when unavailable. */
export async function resumeOAuthAuthorization(query: string): Promise<string | null> {
  try {
    const response = await fetch("/api/oauth/continue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ oauth_query: query }),
    });
    if (!response.ok) return null;
    const payload = (await response.json().catch(() => null)) as { url?: unknown } | null;
    return typeof payload?.url === "string" && payload.url ? payload.url : null;
  } catch {
    return null;
  }
}

/** The auth server returns the client's URL after it resumes; only a string is trusted. */
export function authorizationUrlFrom(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const url = (payload as { url?: unknown }).url;
  return typeof url === "string" && url.trim().length > 0 ? url : null;
}
