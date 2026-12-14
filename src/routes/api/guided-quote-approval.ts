import { createFileRoute } from "@tanstack/react-router";
import { guidedQuotePage } from "@/server/mcp/guided-quote-page.server";
const dispatch = ({ request }: { request: Request }) => guidedQuotePage(request);
export const Route = createFileRoute("/api/guided-quote-approval")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
