import { createHmac, timingSafeEqual } from "node:crypto";
import { getNeonAuthSession } from "@/lib/auth/neon-auth.server";
import { guidedApprovalSubmissionEnabled } from "@/server/commands/guided-quote-approval.server";
import { leadConfig } from "./lead-draft-access.server";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const tokenPattern = /^[a-f0-9]{64}$/;

export class GuidedApprovalRequestRefusal extends Error {}

function unavailable(): never {
  throw new GuidedApprovalRequestRefusal("Guided approval unavailable");
}

export async function guidedQuoteApprovalRequest(request: Request) {
  const c = leadConfig();
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  if (
    !c ||
    url.origin !== c.origin ||
    url.pathname !== "/api/guided-quote-submission" ||
    !id ||
    url.searchParams.size !== 1 ||
    !uuidPattern.test(id)
  )
    return unavailable();

  const session = await getNeonAuthSession();
  if (
    !session?.session.id ||
    session.profile.id !== c.owner ||
    session.user.id !== c.owner ||
    session.profile.role !== "sales" ||
    session.profile.status !== "active"
  )
    return unavailable();

  if (request.method !== "GET" && request.method !== "POST") return unavailable();
  const enabled = guidedApprovalSubmissionEnabled();
  if (request.method === "POST" && !enabled) return unavailable();

  const actor = c.owner;
  const proof = (digest: string, reviewerId: string) => {
    if (!enabled || !digest || !reviewerId) return unavailable();
    return createHmac("sha256", Buffer.from(c.key, "hex"))
      .update(
        JSON.stringify([
          "guided-quote-approval-page-v1",
          url.pathname,
          id,
          actor,
          session.session.id,
          digest,
          reviewerId,
        ]),
      )
      .digest("hex");
  };

  let form: URLSearchParams | undefined;
  if (request.method === "POST") {
    if (
      request.headers.get("origin") !== c.origin ||
      request.headers.get("content-type")?.split(";")[0].trim() !==
        "application/x-www-form-urlencoded" ||
      Number(request.headers.get("content-length")) > 8000
    )
      return unavailable();
    const text = await request.text();
    if (text.length > 8000) return unavailable();
    form = new URLSearchParams(text);
    const keys = Array.from(form.keys());
    if (
      form.size !== 2 ||
      new Set(keys).size !== keys.length ||
      !form.has("action") ||
      form.get("action") !== "submit" ||
      !form.has("csrf") ||
      !keys.every((key) => key === "action" || key === "csrf")
    )
      return unavailable();
  }

  const verify = (token: string) => {
    const given = form?.get("csrf");
    if (
      !given ||
      !tokenPattern.test(given) ||
      !tokenPattern.test(token) ||
      !timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(token, "hex"))
    )
      return unavailable();
  };

  return { c, id, actor, enabled, form, proof, verify };
}
