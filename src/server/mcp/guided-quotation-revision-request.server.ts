import type { RevisionDraft } from "@/lib/guided-quotation-revision";
import { createHmac, timingSafeEqual } from "node:crypto";
import { getNeonAuthSession } from "@/lib/auth/neon-auth.server";
import { revisionEnabled } from "@/server/commands/guided-quotation-revision.server";
import { leadConfig } from "./lead-draft-access.server";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function unavailable(): never {
  throw new Error("Guided quotation revision unavailable");
}

export async function guidedRevisionRequest(request: Request) {
  const config = leadConfig(),
    url = new URL(request.url),
    id = url.searchParams.get("id"),
    path = "/api/guided-quotation-revision";
  if (
    !config ||
    !revisionEnabled() ||
    url.origin !== config.origin ||
    url.pathname !== path ||
    !id ||
    !uuid.test(id) ||
    url.searchParams.size !== 1 ||
    url.searchParams.getAll("id").length !== 1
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
  const proof = (reviewId: string, expires: number, binding: string, action: string) =>
    createHmac("sha256", Buffer.from(config.key, "hex"))
      .update(
        JSON.stringify([
          "guided-revision-v1",
          path,
          id,
          config.owner,
          session.session.id,
          reviewId,
          expires,
          binding,
          action,
        ]),
      )
      .digest("hex");
  let form: URLSearchParams | undefined;
  if (request.method === "POST") {
    if (
      request.headers.get("origin") !== config.origin ||
      request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded" ||
      Number(request.headers.get("content-length")) > 60000
    )
      return unavailable();
    const raw = await request.text();
    if (raw.length > 60000) return unavailable();
    form = new URLSearchParams(raw);
    const keys = Array.from(form.keys());
    if (
      new Set(keys).size !== keys.length ||
      keys.some((key) => !/^[a-z][a-z0-9_]{0,48}$/.test(key))
    )
      return unavailable();
  } else if (request.method !== "GET") return unavailable();
  const verify = (
    action: "review" | "save" | "request",
    values: { reviewId: string; expires: number; binding: string },
    draft?: RevisionDraft,
  ) => {
    if (
      !form ||
      !uuid.test(values.reviewId) ||
      !Number.isSafeInteger(values.expires) ||
      values.expires <= Date.now() ||
      !/^[a-f0-9]{64}$/.test(values.binding)
    )
      return unavailable();
    const given = form.get("csrf");
    if (!given || !/^[a-f0-9]{64}$/.test(given)) return unavailable();
    const signedAction = action === "save" ? JSON.stringify([action, draft]) : action;
    const expected = proof(values.reviewId, values.expires, values.binding, signedAction);
    if (!timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return unavailable();
    return action;
  };
  return { id, owner: config.owner, sessionId: session.session.id, form, proof, verify };
}
