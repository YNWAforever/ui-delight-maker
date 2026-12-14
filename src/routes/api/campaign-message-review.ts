import { createFileRoute } from "@tanstack/react-router";
import { messagePage } from "@/server/mcp/campaign-message-page.server";
const dispatch = ({ request }: { request: Request }) => messagePage(request);
export const Route = createFileRoute("/api/campaign-message-review")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
