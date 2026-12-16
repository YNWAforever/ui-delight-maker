import { createFileRoute } from "@tanstack/react-router";
import { renewalAcceptancePage } from "@/server/mcp/renewal-acceptance-page.server";

const dispatch = ({ request }: { request: Request }) => renewalAcceptancePage(request);
export const Route = createFileRoute("/api/renewal-acceptance")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
