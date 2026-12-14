import { createFileRoute } from "@tanstack/react-router";
import { operationsPage } from "@/server/mcp/campaign-operations-page.server";
const dispatch = ({ request }: { request: Request }) => operationsPage(request);
export const Route = createFileRoute("/api/campaign-operations")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
