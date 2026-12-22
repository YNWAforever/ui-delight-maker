import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { getNeonAuthSession } from "@/lib/auth/neon-auth.server";
import { loadRequestAuthorization } from "@/server/auth/authorization.server";
import { accountingReview, handoffEnabled } from "@/server/commands/quotation-handoff.server";
import { leadConfig } from "./lead-draft-access.server";
import { escape as esc, reviewPage, signIn } from "./browser-review-html.server";

const page = (status: number, title: string, body: string) =>
  reviewPage(status, title, body, "Accounting");
const denied = () =>
  page(
    403,
    "Acceptance unavailable",
    "<p>Use the Accounting account and the current issued quotation. Check for an existing job sheet before trying again.</p>" +
      signIn,
  );
const evidenceForm = z.strictObject({
  kind: z.enum(["signed_document", "client_email", "purchase_order"]),
  reference: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^[^\r\n]+$/),
  verified: z.literal("yes"),
  csrf: z.string().regex(/^[a-f0-9]{64}$/),
  expires: z.string().regex(/^\d{13}$/),
});
export async function acceptancePage(request: Request) {
  try {
    const c = leadConfig(),
      url = new URL(request.url);
    const id = url.searchParams.get("id"),
      version = url.searchParams.get("version");
    if (
      !c ||
      !handoffEnabled() ||
      url.origin !== c.origin ||
      url.pathname !== "/api/quotation-acceptance" ||
      url.searchParams.size !== 2 ||
      !id ||
      !version ||
      !z.uuid().safeParse(id).success ||
      !z.uuid().safeParse(version).success
    )
      return denied();
    const user = await getNeonAuthSession();
    if (
      !user?.session.id ||
      user.profile.role !== "accounting" ||
      user.profile.status !== "active" ||
      user.profile.id === c.owner ||
      user.user.id === c.owner
    )
      return denied();
    const session = user.session.id;
    const proof = (until: number) =>
      createHmac("sha256", Buffer.from(c.key, "hex"))
        .update(
          JSON.stringify(["quotation-acceptance-v1", id, version, user.profile.id, session, until]),
        )
        .digest("hex");
    let evidence: Parameters<typeof accountingReview>[3];
    if (request.method === "POST") {
      if (
        request.headers.get("origin") !== c.origin ||
        request.headers.get("content-type")?.split(";")[0] !==
          "application/x-www-form-urlencoded" ||
        Number(request.headers.get("content-length")) > 4096
      )
        return denied();
      const raw = await request.text();
      if (raw.length > 4096) return denied();
      const params = new URLSearchParams(raw);
      if (params.size !== 5) return denied();
      const form = evidenceForm.parse(Object.fromEntries(params));
      const expiry = Number(form.expires);
      if (
        expiry <= Date.now() ||
        expiry > Date.now() + 3600000 ||
        !timingSafeEqual(Buffer.from(form.csrf), Buffer.from(proof(expiry)))
      )
        return denied();
      evidence = { reference: form.reference, kind: form.kind, verified: true };
    } else if (request.method !== "GET") return denied();
    const auth = await loadRequestAuthorization(user);
    const result = await accountingReview(auth, id, version, evidence);
    if (result.job_id && result.job_number && result.receipt) {
      if (evidence)
        return new Response(null, {
          status: 303,
          headers: {
            location: request.url,
            "cache-control": "private, no-store",
            "referrer-policy": "same-origin",
          },
        });
      return page(
        200,
        "Client acceptance recorded",
        `<p>Job sheet <strong>${esc(result.job_number)}</strong> · ${esc(result.status.replaceAll("_", " "))}</p>
     <dl><dt>Quotation</dt><dd>${esc(result.quote_number)} · v${result.version}</dd><dt>Receipt</dt><dd>${esc(result.receipt)}</dd></dl>
     <p>Check the owner, purchase order or exception, billing instructions, allocation and invoice dates. Accounting sign-off is separate.</p>
     <a href="/job-sheets/${encodeURIComponent(result.job_id)}">Open job sheet</a>`,
      );
    }
    if (evidence || result.status !== "awaiting_evidence") return denied();
    const until = Date.now() + 3600000;
    const amount = (value: number) =>
      value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return page(
      200,
      "Verify client acceptance",
      `<p><strong>${esc(result.quote_number)} · Issued version ${result.version}</strong></p>
   <h2>${esc(result.title)}</h2>
   <dl>${result.lines.map((l) => "<dt>" + esc(l.service) + "</dt><dd>" + esc(l.description) + "<br>" + l.qty + " × " + amount(l.unit_price) + "</dd>").join("")}
   <dt>Total</dt><dd>${esc(result.currency)} ${amount(result.total)}</dd></dl>
   <p>Check the original client evidence outside chat. If the scope, amount or version differs, stop and refer it to Sales.</p>
   <form method="post">
    <label>Evidence type<select name="kind" required><option value="">Choose a source</option><option value="signed_document">Signed quotation</option><option value="client_email">Written client confirmation</option><option value="purchase_order">Purchase order</option></select></label>
    <label>Evidence reference<input name="reference" maxlength="255" required placeholder="Document or message reference" autocomplete="off"></label>
    <label><input type="checkbox" name="verified" value="yes" required> I verified that the client accepted this issued version, scope and amount. I will own the Accounting review.</label>
    <p>This creates one job sheet and its billing portions. No invoice is issued and the sheet remains open for Accounting sign-off.</p>
    <input type="hidden" name="csrf" value="${proof(until)}"><input type="hidden" name="expires" value="${until}">
    <button class="primary">Record acceptance and create job sheet</button>
   </form>`,
    );
  } catch {
    return denied();
  }
}
