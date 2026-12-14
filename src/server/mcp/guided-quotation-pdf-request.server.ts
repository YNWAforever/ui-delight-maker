import { createHmac, timingSafeEqual } from "node:crypto";
import { getNeonAuthSession } from "@/lib/auth/neon-auth.server";
import { leadConfig } from "./lead-draft-access.server";
import { guidedQuotationPdfEnabled } from "@/server/commands/guided-quotation-pdf.server";

function unavailable(): never {
  throw new Error("Guided quotation PDF unavailable");
}
export async function guidedQuotationPdfRequest(
  request: Request,
  route: "conversion" | "pdf" | "issue" | "issued-pdf",
) {
  const c = leadConfig(),
    url = new URL(request.url),
    id = url.searchParams.get("id"),
    path = "/api/guided-quotation-" + route;
  if (
    !c ||
    !guidedQuotationPdfEnabled() ||
    url.origin !== c.origin ||
    url.pathname !== path ||
    !id ||
    url.searchParams.size !== 1 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
  )
    unavailable();
  const session = await getNeonAuthSession();
  if (
    !session?.session.id ||
    session.user.id !== c.owner ||
    session.profile.id !== c.owner ||
    session.profile.role !== "sales" ||
    session.profile.status !== "active"
  )
    unavailable();
  const proof = (payload: string) =>
    createHmac("sha256", Buffer.from(c.key, "hex"))
      .update(
        JSON.stringify(["guided-pdf-form-v1", path, id, c.owner, session.session.id, payload]),
      )
      .digest("hex");
  let form: URLSearchParams | undefined;
  if (request.method === "POST") {
    if (
      (route !== "conversion" && route !== "issue") ||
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
      !keys.every((key) => key === "action" || key === "csrf" || key === "expires")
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
  return { c, id, owner: c.owner, form, proof, verify };
}
