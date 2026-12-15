import { createFileRoute } from "@tanstack/react-router";
import { guidedSendPage } from "@/server/mcp/guided-quotation-followthrough-page.server";
const dispatch = ({ request }: { request: Request }) => guidedSendPage(request);
export const Route = createFileRoute("/api/guided-quotation-send")({
  server: { handlers: { GET: dispatch, POST: dispatch } },
});
