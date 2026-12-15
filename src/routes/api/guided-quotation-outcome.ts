import { createFileRoute } from "@tanstack/react-router";
import { guidedOutcomePage } from "@/server/mcp/guided-quotation-followthrough-page.server";
const dispatch = ({ request }: { request: Request }) => guidedOutcomePage(request);
export const Route = createFileRoute("/api/guided-quotation-outcome")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
