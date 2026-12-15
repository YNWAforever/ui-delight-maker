import { createHmac, timingSafeEqual } from "node:crypto";
import { getNeonAuthSession } from "@/lib/auth/neon-auth.server";
import { renewalDraftEnabled } from "@/server/commands/renewal-draft.server";
import { leadConfig } from "./lead-draft-access.server";

function unavailable(): never {
  throw new Error("Renewal review unavailable");
}

export async function renewalDraftRequest(request: Request) {
  const c = leadConfig();
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  if (
    !c ||
    !renewalDraftEnabled() ||
    url.origin !== c.origin ||
    url.pathname !== "/api/renewal-review" ||
    !id ||
    url.searchParams.size !== 1 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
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
  const actor = c.owner;
  const proof = (digest: string) =>
    createHmac("sha256", Buffer.from(c.key, "hex"))
      .update(
        JSON.stringify(["renewal-form-v1", url.pathname, id, actor, session.session.id, digest]),
      )
      .digest("hex");
  let form: URLSearchParams | undefined;
  if (request.method === "POST") {
    if (
      request.headers.get("origin") !== c.origin ||
      request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded" ||
      Number(request.headers.get("content-length")) > 8000
    )
      return unavailable();
    const text = await request.text();
    if (text.length > 8000) return unavailable();
    form = new URLSearchParams(text);
    const keys = Array.from(form.keys());
    if (
      new Set(keys).size !== keys.length ||
      !form.has("action") ||
      !form.has("csrf") ||
      !keys.every((key) => key === "action" || key === "csrf")
    )
      return unavailable();
  } else if (request.method !== "GET") return unavailable();
  const verify = (token: string) => {
    const given = form?.get("csrf");
    if (
      !given ||
      !/^[a-f0-9]{64}$/.test(given) ||
      !timingSafeEqual(Buffer.from(given), Buffer.from(token))
    )
      return unavailable();
  };
  return { c, id, actor, form, proof, verify };
}
