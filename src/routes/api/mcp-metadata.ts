import { createFileRoute } from "@tanstack/react-router";
import { mcpProtectedResourceMetadata, readOAuthMcpConfig } from "@/server/mcp/oauth-access.server";

/**
 * RFC 9728 protected-resource metadata for the MCP endpoint.
 *
 * The `401` from `/api/mcp` names this URL in `WWW-Authenticate`, so an MCP client discovers the
 * authorization server from here. When the deployment has not configured OAuth, the route is
 * simply absent (404) rather than advertising an issuer that cannot issue these tokens.
 */
export const Route = createFileRoute("/api/mcp-metadata")({
  server: {
    handlers: {
      GET: () => {
        const config = readOAuthMcpConfig();
        if (!config) {
          return new Response(JSON.stringify({ error: "OAuth is not configured" }), {
            status: 404,
            headers: { "content-type": "application/json", "cache-control": "no-store" },
          });
        }
        return new Response(JSON.stringify(mcpProtectedResourceMetadata(config)), {
          status: 200,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      },
    },
  },
});
