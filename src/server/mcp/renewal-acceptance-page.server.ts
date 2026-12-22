import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { getNeonAuthSession } from "@/lib/auth/neon-auth.server";
import { loadRequestAuthorization } from "@/server/auth/authorization.server";
import {
  acceptVerifiedRenewal,
  getRenewalAcceptanceReview,
} from "@/server/commands/renewal-acceptance.server";
import { renewalEvidenceKind, renewalEvidenceReference } from "@/lib/renewal-acceptance";
import { renewalDraftEnabled } from "@/server/commands/renewal-draft.server";
import { renewalFollowthroughEnabled } from "@/server/commands/guided-quote-subject.server";
import { escape as esc, reviewPage, signIn } from "./browser-review-html.server";
import { leadConfig } from "./lead-draft-access.server";

const origin = "https://clientops-uat-20260930.vercel.app";
export const renewalAcceptancePath = (quoteId: string, issuedVersionId: string) =>
  `/api/renewal-acceptance?id=${quoteId}&version=${issuedVersionId}`;

const page = (code: number, title: string, body: string) =>
  reviewPage(code, title, body, "Renewal · Accounting");
const denied = () =>
  page(
    403,
    "Renewal verification unavailable",
    "<p>Sign in as the separate authorized Accounting user and open the current renewal review link again.</p>" +
      signIn,
  );
const formSchema = z.strictObject({
  kind: renewalEvidenceKind,
  reference: renewalEvidenceReference,
  verified: z.literal("yes"),
  csrf: z.string().regex(/^[a-f0-9]{64}$/),
  expires: z.string().regex(/^\d{13}$/),
});
const money = (value: number) =>
  value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export async function renewalAcceptancePage(request: Request): Promise<Response> {
  try {
    const c = leadConfig();
    const url = new URL(request.url);
    const quoteId = url.searchParams.get("id");
    const issuedVersionId = url.searchParams.get("version");
    if (
      !c ||
      !renewalFollowthroughEnabled() ||
      !renewalDraftEnabled() ||
      url.origin !== origin ||
      url.pathname !== "/api/renewal-acceptance" ||
      url.searchParams.size !== 2 ||
      !z.uuid().safeParse(quoteId).success ||
      !z.uuid().safeParse(issuedVersionId).success
    )
      return denied();
    const user = await getNeonAuthSession();
    if (
      !user?.session.id ||
      user.profile.role !== "accounting" ||
      user.profile.status !== "active" ||
      user.user.id !== user.profile.id ||
      user.profile.id === c.owner
    )
      return denied();
    const proof = (until: number) =>
      createHmac("sha256", Buffer.from(c.key, "hex"))
        .update(
          JSON.stringify([
            "renewal-acceptance-v1",
            quoteId,
            issuedVersionId,
            user.profile.id,
            user.session.id,
            until,
          ]),
        )
        .digest("hex");
    const auth = await loadRequestAuthorization(user);
    if (request.method === "POST") {
      if (
        request.headers.get("origin") !== origin ||
        request.headers.get("content-type")?.split(";")[0] !==
          "application/x-www-form-urlencoded" ||
        Number(request.headers.get("content-length")) > 4096
      )
        return denied();
      const text = await request.text();
      if (text.length > 4096) return denied();
      const params = new URLSearchParams(text);
      if (params.size !== 5) return denied();
      const input = formSchema.safeParse(Object.fromEntries(params));
      if (!input.success) return denied();
      const expiry = Number(input.data.expires);
      if (
        expiry <= Date.now() ||
        expiry > Date.now() + 3600000 ||
        !timingSafeEqual(Buffer.from(input.data.csrf), Buffer.from(proof(expiry)))
      )
        return denied();
      const accepted = await acceptVerifiedRenewal(auth, {
        quoteId: quoteId!,
        issuedVersionId: issuedVersionId!,
        evidence: { kind: input.data.kind, reference: input.data.reference },
      });
      if (accepted.status !== "accepted") return denied();
      return new Response(null, {
        status: 303,
        headers: {
          location: request.url,
          "cache-control": "private, no-store",
          "referrer-policy": "same-origin",
        },
      });
    }
    if (request.method !== "GET") return denied();
    const review = await getRenewalAcceptanceReview(auth, quoteId!, issuedVersionId!);
    if (!review) return denied();
    if (review.status === "accepted")
      return page(
        200,
        "Client acceptance recorded",
        `<p>Renewal acceptance was already verified. The original receipt is unchanged.</p>
         <dl><dt>Job sheet</dt><dd>${esc(review.jobNumber ?? "")}</dd>
         <dt>Receipt</dt><dd>${esc(review.existingReceipt ?? "")}</dd></dl>
         <p>Accounting sign-off remains a separate existing job-sheet action.</p>`,
      );
    if (review.status !== "ready")
      return page(
        409,
        "Renewal verification not ready",
        review.status === "awaiting_indication"
          ? "<p>The salesperson must first record the client’s indicated acceptance for this issued version. Nothing was changed.</p>"
          : "<p>The current issue, client indication, ownership, opportunity or validity no longer matches. Refer the change to Sales. Nothing was changed.</p>",
      );
    const until = Date.now() + 3600000;
    return page(
      200,
      "Verify client acceptance",
      `<p><strong>${esc(review.number)} · Issued version ${esc(String(review.version))} · ${esc(review.company)}</strong></p>
       <p>Check the original client evidence outside ClientOps. It must accept this exact issued renewal version, scope and amount.</p>
       <dl>${review.lines.map((line) => `<dt>${esc(line.service)}</dt><dd>${esc(line.description)}<br>${esc(String(line.quantity))} × ${esc(review.currency)} ${money(line.unitPrice)}</dd>`).join("")}
       <dt>Total</dt><dd>${esc(review.currency)} ${money(review.total)}</dd></dl>
       <form method="post">
        <label>Evidence type<select name="kind" required><option value="">Choose a source</option><option value="signed_document">Signed quotation</option><option value="client_email">Written client confirmation</option><option value="purchase_order">Purchase order</option></select></label>
        <label>Evidence reference<input name="reference" maxlength="255" required placeholder="Document or message reference" autocomplete="off"></label>
        <label><input type="checkbox" name="verified" value="yes" required> I verified that the client accepted this issued renewal version, scope and amount.</label>
        <p>This records acceptance and creates one new job sheet in Accounting review. It does not issue an invoice or change the original job.</p>
        <input type="hidden" name="csrf" value="${proof(until)}"><input type="hidden" name="expires" value="${until}">
        <button class="primary">Record verified acceptance and create renewal job</button>
       </form>`,
    );
  } catch {
    return denied();
  }
}
