import { createFileRoute } from "@tanstack/react-router";
import { guidedConversionPage } from "@/server/mcp/guided-quotation-pdf-page.server";
const dispatch = ({ request }: { request: Request }) => guidedConversionPage(request);
export const Route = createFileRoute("/api/guided-quotation-conversion")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
