import { createFileRoute } from "@tanstack/react-router";
import { renewalDraftPage } from "@/server/mcp/renewal-draft-page.server";

const dispatch = ({ request }: { request: Request }) => renewalDraftPage(request);

export const Route = createFileRoute("/api/renewal-review")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
