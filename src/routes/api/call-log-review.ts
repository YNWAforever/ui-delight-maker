import { createFileRoute } from "@tanstack/react-router";
import { callLogPage } from "@/server/mcp/call-log.server";

const dispatch = ({ request }: { request: Request }) => callLogPage(request);

export const Route = createFileRoute("/api/call-log-review")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
