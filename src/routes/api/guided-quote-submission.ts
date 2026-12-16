import { createFileRoute } from "@tanstack/react-router";
import { guidedQuoteApprovalPage } from "@/server/mcp/guided-quote-approval-page.server";

const dispatch = ({ request }: { request: Request }) => guidedQuoteApprovalPage(request);

export const Route = createFileRoute("/api/guided-quote-submission")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
