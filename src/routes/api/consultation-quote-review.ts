import { createFileRoute } from "@tanstack/react-router";
import { consultationQuotePage } from "@/server/mcp/consultation-quote-page.server";

const dispatch = ({ request }: { request: Request }) => consultationQuotePage(request);
export const Route = createFileRoute("/api/consultation-quote-review")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
