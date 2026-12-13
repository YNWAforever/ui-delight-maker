import { createFileRoute } from "@tanstack/react-router";
import { campaignBriefPage } from "@/server/mcp/campaign-brief-page.server";
const dispatch = ({ request }: { request: Request }) => campaignBriefPage(request);
export const Route = createFileRoute("/api/campaign-brief-review")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
