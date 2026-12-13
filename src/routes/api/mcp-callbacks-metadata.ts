import { createFileRoute } from "@tanstack/react-router";
import { callbackProvider } from "@/server/mcp/callback-oauth.server";
import { mcpProtectedResourceMetadata } from "@/server/mcp/oauth-access.server";
export const Route = createFileRoute("/api/mcp-callbacks-metadata")({
  server: {
    handlers: {
      GET: () => {
        const provider = callbackProvider();
        if (!provider) return new Response(null, { status: 404 });
        return Response.json(
          {
            ...mcpProtectedResourceMetadata(provider),
            resource_name: "ClientOps UAT · one self-assigned consultation callback per review",
          },
          { headers: { "cache-control": "no-store" } },
        );
      },
    },
  },
});
