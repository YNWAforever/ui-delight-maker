import { createFileRoute } from "@tanstack/react-router";
import { guidedRevisionPage } from "@/server/mcp/guided-quotation-revision-page.server";

const dispatch = ({ request }: { request: Request }) => guidedRevisionPage(request);
export const Route = createFileRoute("/api/guided-quotation-revision")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
