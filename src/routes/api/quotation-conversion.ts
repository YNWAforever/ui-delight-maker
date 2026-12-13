import { createFileRoute } from "@tanstack/react-router";
import { conversionPage } from "@/server/mcp/quotation-conversion-page.server";
const dispatch = ({ request }: { request: Request }) => conversionPage(request);
export const Route = createFileRoute("/api/quotation-conversion")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
