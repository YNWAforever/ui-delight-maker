import { createFileRoute } from "@tanstack/react-router";
import { quotationPage } from "@/server/mcp/quotation-page.server";
const dispatch = ({ request }: { request: Request }) => quotationPage(request);
export const Route = createFileRoute("/api/quotation-review")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
