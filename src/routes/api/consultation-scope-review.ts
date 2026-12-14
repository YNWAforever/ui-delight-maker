import { createFileRoute } from "@tanstack/react-router";
import { consultationScopePage } from "@/server/mcp/consultation-scope-page.server";

const dispatch = ({ request }: { request: Request }) => consultationScopePage(request);
export const Route = createFileRoute("/api/consultation-scope-review")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
