import { createFileRoute } from "@tanstack/react-router";
import { acceptancePage } from "@/server/mcp/quotation-acceptance-page.server";
const dispatch = ({ request }: { request: Request }) => acceptancePage(request);
export const Route = createFileRoute("/api/quotation-acceptance")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
