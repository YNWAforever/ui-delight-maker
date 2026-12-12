import { createFileRoute } from "@tanstack/react-router";
import { timingSafeEqual } from "node:crypto";
import { runDueJobs, scheduleReady } from "@/server/native-ops/worker.server";
export async function tick(request: Request) {
  if (!scheduleReady()) return new Response(null, { status: 404 });
  const expected = Buffer.from("Bearer " + process.env.CLIENTOPS_OPS_TICK_SECRET);
  const got = Buffer.from(request.headers.get("authorization") ?? "");
  if (got.length !== expected.length || !timingSafeEqual(got, expected))
    return new Response(null, { status: 401 });
  try {
    return Response.json(await runDueJobs(5, Date.now()), {
      headers: { "cache-control": "no-store" },
    });
  } catch {
    return Response.json({ error: "Check could not finish" }, { status: 503 });
  }
}
export const Route = createFileRoute("/api/native-ops/tick")({
  server: { handlers: { GET: ({ request }) => tick(request) } },
});
