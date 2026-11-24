import { createFileRoute } from "@tanstack/react-router";
import { handleOAuthPageRequest } from "./consent";

/**
 * Same-origin bridge that resumes a pending authorization when the login page already has a
 * session: the browser posts the query it received, the server forwards it with the cookie.
 */
export const Route = createFileRoute("/api/oauth/continue")({
  server: { handlers: { POST: ({ request }) => handleOAuthPageRequest(request, "continue") } },
});
