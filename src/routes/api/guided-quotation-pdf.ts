import { createFileRoute } from "@tanstack/react-router";
import { guidedQuotationDownload } from "@/server/mcp/guided-quotation-pdf-page.server";
const dispatch = ({ request }: { request: Request }) => guidedQuotationDownload(request);
export const Route = createFileRoute("/api/guided-quotation-pdf")({
  server: { handlers: { GET: dispatch } },
});
