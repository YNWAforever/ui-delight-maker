import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  getNeonAuthIdentity,
  getNeonAuthSession,
  sessionIsRevoked,
} from "@/lib/auth/neon-auth.server";
import { getProfileById } from "@/server/repositories/profiles";
import { leadConfig } from "./lead-draft-access.server";
import { guidedQuoteDecisionEnabled } from "@/server/commands/guided-quote-decision.server";

function unavailable(): never {
  throw new Error("Guided quotation review unavailable");
}
function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
async function managerIdentity(reviewer: string, signer: string) {
  const matches = (user: string) => {
    const expected = digest("uat-guided-quote-v1:" + reviewer + ":" + user);
    return timingSafeEqual(Buffer.from(expected), Buffer.from(signer));
  };
  const workspace = await getNeonAuthSession();
  if (workspace) {
    if (
      workspace.profile.id !== reviewer ||
      workspace.profile.role !== "manager" ||
      workspace.profile.status !== "active" ||
      !workspace.session.id ||
      !matches(workspace.user.id)
    )
      unavailable();
    return { actor: reviewer, session: workspace.session.id };
  }
  const identity = await getNeonAuthIdentity();
  if (!identity?.session.id || !identity.user.id) unavailable();
  if (!matches(identity.user.id)) unavailable();
  const profile = await getProfileById(reviewer);
  if (
    !profile ||
    profile.role !== "manager" ||
    profile.status !== "active" ||
    sessionIsRevoked(identity, profile) ||
    (await getProfileById(identity.user.id))
  )
    unavailable();
  return { actor: reviewer, session: identity.session.id };
}

export function guidedDecisionBrowserConfig() {
  const c = leadConfig();
  const reviewer = process.env.CLIENTOPS_GUIDED_QUOTE_REVIEWER;
  const signer = process.env.CLIENTOPS_GUIDED_QUOTE_SIGNER;
  return c && guidedQuoteDecisionEnabled() && reviewer && signer && /^[a-f0-9]{64}$/.test(signer)
    ? { c, reviewer, signer }
    : null;
}

export async function guidedDecisionRequest(request: Request) {
  const config = guidedDecisionBrowserConfig();
  if (!config) return unavailable();
  const { c, reviewer, signer } = config;
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  if (
    url.origin !== c.origin ||
    url.pathname !== "/api/guided-quote-approval" ||
    !id ||
    url.searchParams.size !== 1 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
  )
    unavailable();
  const identity = await managerIdentity(reviewer, signer);
  const proof = (commercialDigest: string, rowVersion: number) =>
    createHmac("sha256", Buffer.from(c.key, "hex"))
      .update(
        JSON.stringify([
          "guided-quote-decision-v1",
          url.pathname,
          id,
          identity.actor,
          identity.session,
          commercialDigest,
          rowVersion,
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
      unavailable();
    const text = await request.text();
    if (text.length > 12000) unavailable();
    form = new URLSearchParams(text);
    const keys = Array.from(form.keys());
    if (
      new Set(keys).size !== keys.length ||
      !form.has("action") ||
      !form.has("csrf") ||
      !keys.every((key) => key === "action" || key === "csrf" || key === "notes")
    )
      unavailable();
  } else if (request.method !== "GET") unavailable();
  const verify = (token: string) => {
    const given = form?.get("csrf");
    if (
      !given ||
      !/^[a-f0-9]{64}$/.test(given) ||
      !timingSafeEqual(Buffer.from(given), Buffer.from(token))
    )
      unavailable();
  };
  return { c, id, actor: identity.actor, form, proof, verify };
}
