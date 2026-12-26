import { createFileRoute } from "@tanstack/react-router";
import { salesCallPage } from "@/server/mcp/sales-call-page.server";

const dispatch = ({ request }: { request: Request }) => salesCallPage(request);
export const Route = createFileRoute("/api/sales-call-review")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
