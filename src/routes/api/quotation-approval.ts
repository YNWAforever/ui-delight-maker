import { createFileRoute } from "@tanstack/react-router";
import { managerPage } from "@/server/mcp/quotation-page.server";
const dispatch = ({ request }: { request: Request }) => managerPage(request);
export const Route = createFileRoute("/api/quotation-approval")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
