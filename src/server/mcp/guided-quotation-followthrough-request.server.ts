import { createHmac, timingSafeEqual } from "node:crypto";
import { getNeonAuthSession } from "@/lib/auth/neon-auth.server";
import { followthroughEnabled } from "@/server/commands/guided-quotation-followthrough.server";
import { leadConfig } from "./lead-draft-access.server";

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function unavailable(): never {
  throw new Error("Guided quotation follow-through unavailable");
}

export async function guidedFollowthroughRequest(request: Request, route: "send" | "outcome") {
  const config = leadConfig(),
    url = new URL(request.url),
    id = url.searchParams.get("id"),
    path = "/api/guided-quotation-" + route;
  if (
    !config ||
    !followthroughEnabled() ||
    url.origin !== config.origin ||
    url.pathname !== path ||
    !id ||
    !idPattern.test(id) ||
    url.searchParams.getAll("id").length !== 1 ||
    url.searchParams.getAll("correct").length > 1 ||
    Array.from(url.searchParams.keys()).some((key) => key !== "id" && key !== "correct")
  )
    return unavailable();
  const session = await getNeonAuthSession();
  if (
    !session?.session.id ||
    session.user.id !== config.owner ||
    session.profile.id !== config.owner ||
    session.profile.role !== "sales" ||
    session.profile.status !== "active"
  )
    return unavailable();
  const correct = url.searchParams.get("correct") ?? undefined;
  if (
    correct !== undefined &&
    ((route === "send" && correct !== "1") || (route === "outcome" && !idPattern.test(correct)))
  )
    return unavailable();
  const proof = (
    quote: { versionId: string; receipt: string; reviewDigest: string },
    reviewId: string,
    expires: number,
    binding: string,
  ) =>
    createHmac("sha256", Buffer.from(config.key, "hex"))
      .update(
        JSON.stringify([
          "guided-followthrough-v2",
          path,
          id,
          config.owner,
          session.session.id,
          quote.versionId,
          quote.receipt,
          quote.reviewDigest,
          correct,
          reviewId,
          expires,
          binding,
        ]),
      )
      .digest("hex");
  let form: URLSearchParams | undefined;
  if (request.method === "POST") {
    if (
      request.headers.get("origin") !== config.origin ||
      request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded" ||
      Number(request.headers.get("content-length")) > 20000
    )
      return unavailable();
    const text = await request.text();
    if (text.length > 20000) return unavailable();
    form = new URLSearchParams(text);
    const allowed = new Set(
      route === "send"
        ? [
            "action",
            "csrf",
            "review_id",
            "expires",
            "binding",
            "channel",
            "sent_date",
            "sent_time",
            "follow_up_date",
            "reference",
          ]
        : [
            "action",
            "csrf",
            "review_id",
            "expires",
            "binding",
            "kind",
            "summary",
            "next_follow_up_date",
            "correction",
            "previous_outcome",
          ],
    );
    const keys = Array.from(form.keys());
    if (new Set(keys).size !== keys.length || !keys.every((key) => allowed.has(key)))
      return unavailable();
  } else if (request.method !== "GET") return unavailable();
  const verify = (quote: Parameters<typeof proof>[0]) => {
    const reviewId = form?.get("review_id") ?? "";
    const expires = Number(form?.get("expires"));
    const binding = form?.get("binding") ?? "";
    if (
      form?.get("action") !== "record" ||
      !idPattern.test(reviewId) ||
      !Number.isSafeInteger(expires) ||
      expires <= Date.now() ||
      !binding
    )
      return unavailable();
    const token = proof(quote, reviewId, expires, binding);
    const given = form?.get("csrf");
    if (!given || !/^[a-f0-9]{64}$/.test(given)) return unavailable();
    if (!timingSafeEqual(Buffer.from(given), Buffer.from(token))) return unavailable();
    return { reviewId, binding, expires };
  };
  return { id, owner: config.owner, correct, form, proof, verify };
}
