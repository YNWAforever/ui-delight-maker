import { createFileRoute } from "@tanstack/react-router";
import { quotationDownload } from "@/server/mcp/quotation-conversion-page.server";
const dispatch = ({ request }: { request: Request }) => quotationDownload(request);
export const Route = createFileRoute("/api/quotation-pdf")({
  server: { handlers: { GET: dispatch } },
});
