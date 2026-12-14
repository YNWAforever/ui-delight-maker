import { createFileRoute } from "@tanstack/react-router";
import { guidedIssuedDownload } from "@/server/mcp/guided-quotation-issue-page.server";

export const Route = createFileRoute("/api/guided-quotation-issued-pdf")({
  server: { handlers: { GET: ({ request }) => guidedIssuedDownload(request) } },
});
