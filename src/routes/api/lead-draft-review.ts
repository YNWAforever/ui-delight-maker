import { createFileRoute } from "@tanstack/react-router";
import { leadPage } from "@/server/mcp/lead-draft-page.server";
const dispatch = ({ request }: { request: Request }) => leadPage(request);
export const Route = createFileRoute("/api/lead-draft-review")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
