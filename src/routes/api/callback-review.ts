import { createFileRoute } from "@tanstack/react-router";
import { callbackPage } from "@/server/mcp/callback-page.server";

const dispatch = ({ request }: { request: Request }) => callbackPage(request);
export const Route = createFileRoute("/api/callback-review")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
