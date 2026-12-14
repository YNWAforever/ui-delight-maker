import { createFileRoute } from "@tanstack/react-router";
import { outcomePage } from "@/server/mcp/callback-outcome-page.server";

const dispatch = ({ request }: { request: Request }) => outcomePage(request);
export const Route = createFileRoute("/api/callback-outcome-review")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
