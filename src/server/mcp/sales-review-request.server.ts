import { createHmac, timingSafeEqual } from "node:crypto";
import { getNeonAuthSession } from "@/lib/auth/neon-auth.server";
import { leadConfig } from "./lead-draft-access.server";

export async function signedReview(
  request: Request,
  kind:
    | "lead-draft"
    | "campaign-brief"
    | "campaign-message"
    | "callback-outcome"
    | "consultation-conversion"
    | "consultation-scope"
    | "consultation-quote"
    | "call-log"
    | "sales-call",
) {
  const c = leadConfig(),
    url = new URL(request.url),
    id = url.searchParams.get("id");
  if (
    !c ||
    url.origin !== c.origin ||
    url.pathname !== "/api/" + kind + "-review" ||
    !id ||
    url.searchParams.size !== 1 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
  )
    throw new Error("Unavailable");
  const session = await getNeonAuthSession();
  if (
    !session?.session.id ||
    session.user.id !== c.owner ||
    session.profile.id !== c.owner ||
    session.profile.role !== "sales" ||
    session.profile.status !== "active"
  )
    throw new Error("Unavailable");
  const csrf = createHmac("sha256", Buffer.from(c.key, "hex"))
    .update(JSON.stringify([kind + "-page-v1", c.owner, session.session.id, id]))
    .digest("hex");
  let action: "save" | "cancel" | "receipt" | undefined;
  if (request.method === "POST") {
    if (
      request.headers.get("origin") !== c.origin ||
      request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded" ||
      Number(request.headers.get("content-length")) > 256
    )
      throw new Error("Unavailable");
    const raw = await request.text();
    if (raw.length > 256) throw new Error("Unavailable");
    const form = new URLSearchParams(raw),
      proof = form.get("csrf"),
      choice = form.get("action");
    if (
      form.size !== 2 ||
      !proof ||
      !/^[0-9a-f]{64}$/.test(proof) ||
      (choice !== "save" && choice !== "cancel")
    )
      throw new Error("Unavailable");
    action = timingSafeEqual(Buffer.from(proof), Buffer.from(csrf)) ? choice : "receipt";
  } else if (request.method !== "GET") throw new Error("Unavailable");

  return { owner: c.owner, id, csrf, action };
}
export function receiptRedirect(request: Request, location = request.url) {
  return new Response(null, {
    status: 303,
    headers: {
      location,
      "cache-control": "private, no-store",
      "referrer-policy": "same-origin",
    },
  });
}
