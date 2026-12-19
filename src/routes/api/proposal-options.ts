import { createFileRoute } from "@tanstack/react-router";
import { proposalOptionsPage } from "@/server/mcp/proposal-alternatives-page.server";

const dispatch = ({ request }: { request: Request }) => proposalOptionsPage(request);

export const Route = createFileRoute("/api/proposal-options")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
