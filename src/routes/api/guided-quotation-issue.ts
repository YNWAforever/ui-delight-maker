import { createFileRoute } from "@tanstack/react-router";
import { guidedIssuePage } from "@/server/mcp/guided-quotation-issue-page.server";

const dispatch = ({ request }: { request: Request }) => guidedIssuePage(request);
export const Route = createFileRoute("/api/guided-quotation-issue")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
