import { createHmac, timingSafeEqual } from "node:crypto";
import { getNeonAuthSession } from "@/lib/auth/neon-auth.server";
import { leadConfig } from "./lead-draft-access.server";

const maxFormBytes = 8000;
const reviewId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function unavailable(): never {
  throw new Error("Proposal review unavailable");
}

async function readForm(request: Request) {
  const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (
    contentType !== "application/x-www-form-urlencoded" ||
    Number(request.headers.get("content-length")) > maxFormBytes ||
    !request.body
  )
    return unavailable();

  const reader = request.body.getReader();
  const bytes = new Uint8Array(maxFormBytes);
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (length + chunk.value.byteLength > maxFormBytes) {
        await reader.cancel();
        return unavailable();
      }
      bytes.set(chunk.value, length);
      length += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const form = new URLSearchParams(new TextDecoder().decode(bytes.subarray(0, length)));
  if (form.size !== 2 || !form.has("action") || !form.has("csrf")) return unavailable();
  return form;
}

export async function proposalReviewRequest(
  request: Request,
  path: "/api/proposal-options" | "/api/proposal-option-promotion",
) {
  const c = leadConfig();
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  const origin = request.headers.get("origin");
  if (
    !c ||
    url.origin !== c.origin ||
    ((request.method === "POST" || origin !== null) && origin !== c.origin) ||
    url.pathname !== path ||
    url.searchParams.size !== 1 ||
    !id ||
    !reviewId.test(id) ||
    (request.method !== "GET" && request.method !== "POST")
  )
    return unavailable();

  const session = await getNeonAuthSession();
  if (
    !session?.session.id ||
    session.user.id !== c.owner ||
    session.profile.id !== c.owner ||
    session.profile.role !== "sales" ||
    session.profile.status !== "active"
  )
    return unavailable();

  const actor = c.owner;
  const form = request.method === "POST" ? await readForm(request) : undefined;
  const proof = (digest: string) =>
    createHmac("sha256", Buffer.from(c.key, "hex"))
      .update(JSON.stringify(["proposal-form-v1", path, id, actor, session.session.id, digest]))
      .digest("hex");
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
