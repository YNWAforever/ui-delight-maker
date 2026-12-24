import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  getNeonAuthIdentity,
  getNeonAuthSession,
  sessionIsRevoked,
} from "@/lib/auth/neon-auth.server";
import { getProfileById } from "@/server/repositories/profiles";
import { leadConfig } from "./lead-draft-access.server";

function unavailable(): never {
  throw new Error("UAT quotation unavailable");
}

// A single isolated reviewer login is bound by its immutable provider identity.
// This route does not sign anyone in, link email addresses or modify workspace roles.
export async function quotationManagerIdentity(owner: string) {
  const reviewer = process.env.CLIENTOPS_QUOTATION_REVIEWER;
  const expected = process.env.CLIENTOPS_QUOTATION_SIGNER;
  const pilot = process.env.CLIENTOPS_QUOTATION_PILOT_BRIEF;
  const matches = (user: string) =>
    !!reviewer &&
    !!expected &&
    !!pilot &&
    createHash("sha256")
      .update("uat-quotation-v1:" + reviewer + ":" + user)
      .digest("hex") === expected;
  const workspace = await getNeonAuthSession();
  if (workspace) {
    if (
      workspace.profile.role !== "manager" ||
      workspace.profile.status !== "active" ||
      workspace.profile.id === owner ||
      workspace.user.id === owner ||
      !workspace.session.id
    )
      return unavailable();
    if (workspace.profile.id === reviewer) {
      if (!matches(workspace.user.id)) return unavailable();
      return { actor: reviewer, session: workspace.session.id, pilot };
    }
    return { actor: workspace.profile.id, session: workspace.session.id };
  }
  if (!reviewer || reviewer === owner || !expected || !pilot) return unavailable();
  const identity = await getNeonAuthIdentity();
  if (!identity?.session.id || !identity.user.id || identity.user.id === owner)
    return unavailable();
  if (!matches(identity.user.id)) return unavailable();
  const profile = await getProfileById(reviewer);
  if (
    !profile ||
    profile.role !== "manager" ||
    profile.status !== "active" ||
    sessionIsRevoked(identity, profile) ||
    (await getProfileById(identity.user.id))
  )
    return unavailable();
  return { actor: reviewer, session: identity.session.id, pilot };
}
export async function quotationRequest(request: Request, route: boolean | "conversion" | "pdf") {
  const manager = route === true;
  const path =
    typeof route === "string"
      ? "/api/quotation-" + route
      : manager
        ? "/api/quotation-approval"
        : "/api/quotation-review";
  const c = leadConfig(),
    url = new URL(request.url),
    id = url.searchParams.get("id");
  if (
    !c ||
    process.env.CLIENTOPS_QUOTATION_DRAFTS !== "true" ||
    url.origin !== c.origin ||
    url.pathname !== path ||
    !id ||
    url.searchParams.size !== 1 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
  )
    return unavailable();
  const user = manager ? null : await getNeonAuthSession();
  if (
    !manager &&
    (!user?.session.id ||
      user.profile.id !== c.owner ||
      user.user.id !== c.owner ||
      user.profile.role !== "sales" ||
      user.profile.status !== "active")
  )
    return unavailable();
  const identity: { actor: string; session: string; pilot?: string } = manager
    ? await quotationManagerIdentity(c.owner)
    : { actor: c.owner, session: user!.session.id! };
  const proof = (digest: string) =>
    createHmac("sha256", Buffer.from(c.key, "hex"))
      .update(
        JSON.stringify([
          "quotation-form-v1",
          url.pathname,
          id,
          identity.actor,
          identity.session,
          digest,
        ]),
      )
      .digest("hex");
  let form: URLSearchParams | undefined;
  if (request.method === "POST") {
    if (
      request.headers.get("origin") !== c.origin ||
      request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded" ||
      Number(request.headers.get("content-length")) > 12000
    )
      return unavailable();
    const text = await request.text();
    if (text.length > 12000) return unavailable();
    form = new URLSearchParams(text);
    const keys = Array.from(form.keys());
    if (
      new Set(keys).size !== keys.length ||
      !form.has("action") ||
      !form.has("csrf") ||
      !keys.every(
        (k) =>
          k === "action" ||
          k === "csrf" ||
          (manager && k === "notes") ||
          ((route === "conversion" || route === false) && k === "expires"),
      )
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
  return { c, id, actor: identity.actor, form, proof, verify, pilot: identity.pilot };
}
