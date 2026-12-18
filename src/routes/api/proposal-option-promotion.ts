import { createFileRoute } from "@tanstack/react-router";
import { proposalOptionPromotionPage } from "@/server/mcp/proposal-alternatives-page.server";

const dispatch = ({ request }: { request: Request }) => proposalOptionPromotionPage(request);

export const Route = createFileRoute("/api/proposal-option-promotion")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
