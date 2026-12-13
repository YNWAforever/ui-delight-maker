import { createFileRoute } from "@tanstack/react-router";
import { handleMcpRequest, type McpProtocolDeps } from "@/server/mcp/protocol.server";
import {
  callbackProvider,
  CALLBACK_METADATA,
  resolveCallbackOAuth,
} from "@/server/mcp/callback-oauth.server";
import { OAuthTokenError } from "@/server/mcp/oauth-verifier.server";
import { recordMcpToolCallTrace } from "@/server/mcp/tool-call-trace.server";
const deps: McpProtocolDeps = {
  resolveToken: async () => null,
  async resolveOAuthToken(raw) {
    try {
      return await resolveCallbackOAuth(raw);
    } catch (error) {
      if (error instanceof OAuthTokenError && error.code !== "unavailable") return null;
      throw error;
    }
  },
  oauthChallenge: () =>
    'Bearer realm="clientops-callbacks", resource_metadata="' + CALLBACK_METADATA + '"',
  recordToolCall: recordMcpToolCallTrace,
};
function dispatch({ request }: { request: Request }) {
  if (!callbackProvider()) return new Response(null, { status: 404 });
  return handleMcpRequest(request, deps);
}
export const Route = createFileRoute("/api/mcp-callbacks")({
  server: { handlers: { POST: dispatch, GET: dispatch, DELETE: dispatch, OPTIONS: dispatch } },
});
