import { createFileRoute } from "@tanstack/react-router";
import { conversionPage } from "@/server/mcp/consultation-conversion-page.server";

const dispatch = ({ request }: { request: Request }) => conversionPage(request);
export const Route = createFileRoute("/api/consultation-conversion-review")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
