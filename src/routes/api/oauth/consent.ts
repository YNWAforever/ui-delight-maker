import { createFileRoute } from "@tanstack/react-router";
import { OAuthPageError, forwardOAuthPageAction } from "@/server/mcp/oauth-pages.server";

/**
 * Same-origin bridge for the consent page's decision.
 *
 * The browser never calls the authorization server directly: the session cookie stays on this
 * origin and is forwarded server-side, where the consent decision is recorded.
 */
export async function handleOAuthPageRequest(request: Request, action: "consent" | "continue") {
  try {
    const body = await request.json().catch(() => null);
    const sessionCookie = request.headers.get("cookie");
    const result = await forwardOAuthPageAction(action, { body, cookie: sessionCookie });
    return Response.json(result, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const status = error instanceof OAuthPageError ? error.status : 500;
    const message =
      error instanceof OAuthPageError ? error.message : "The sign-in service is unavailable";
    return Response.json({ error: message }, { status, headers: { "cache-control": "no-store" } });
  }
}

export const Route = createFileRoute("/api/oauth/consent")({
  server: { handlers: { POST: ({ request }) => handleOAuthPageRequest(request, "consent") } },
});
