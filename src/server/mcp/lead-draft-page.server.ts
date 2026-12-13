import { createHmac, timingSafeEqual } from "node:crypto";
import { getNeonAuthSession } from "@/lib/auth/neon-auth.server";
import { reviewLeadDraft } from "@/server/commands/lead-draft.server";
import { leadConfig } from "./lead-draft-access.server";
import { escape, reviewPage as page } from "./browser-review-html.server";
const denied = () =>
  page(
    403,
    "Draft unavailable",
    "<p>Use your signed-in UAT sales browser. Check your saved drafts before requesting a fresh review from Sasha.</p>",
  );
export async function leadPage(request: Request) {
  try {
    const c = leadConfig(),
      url = new URL(request.url),
      id = url.searchParams.get("id");
    if (
      !c ||
      url.origin !== c.origin ||
      url.pathname !== "/api/lead-draft-review" ||
      !id ||
      url.searchParams.size !== 1 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
    )
      return denied();
    const session = await getNeonAuthSession();
    if (
      !session?.session.id ||
      session.user.id !== c.owner ||
      session.profile.id !== c.owner ||
      session.profile.role !== "sales" ||
      session.profile.status !== "active"
    )
      return denied();
    const csrf = createHmac("sha256", Buffer.from(c.key, "hex"))
      .update(JSON.stringify(["lead-draft-page-v1", c.owner, session.session.id, id]))
      .digest("hex");
    let action: "save" | "cancel" | "receipt" | undefined;
    if (request.method === "POST") {
      if (
        request.headers.get("origin") !== c.origin ||
        request.headers.get("content-type")?.split(";")[0] !==
          "application/x-www-form-urlencoded" ||
        Number(request.headers.get("content-length")) > 256
      )
        return denied();
      const raw = await request.text();
      if (raw.length > 256) return denied();
      const form = new URLSearchParams(raw),
        proof = form.get("csrf"),
        choice = form.get("action");
      if (
        form.size !== 2 ||
        !proof ||
        !/^[0-9a-f]{64}$/.test(proof) ||
        (choice !== "save" && choice !== "cancel")
      )
        return denied();
      action = timingSafeEqual(Buffer.from(proof), Buffer.from(csrf)) ? choice : "receipt";
    } else if (request.method !== "GET") return denied();
    const { fields: f, receipt, expires, cancelled } = await reviewLeadDraft(c.owner, id, action);
    if (receipt && /^[a-f0-9-]{36}$/.test(receipt)) {
      if (request.method === "POST")
        return new Response(null, {
          status: 303,
          headers: {
            location: c.origin + "/api/lead-draft-review?id=" + id,
            "cache-control": "private, no-store",
            "referrer-policy": "same-origin",
          },
        });
      return page(
        200,
        "Lead draft saved",
        `<p>This is a private draft. No active lead was created and nobody was contacted.</p><dl><dt>Audit receipt</dt><dd>${escape(receipt)}</dd></dl><p>Ask Sasha to list your saved lead drafts. This link will show the same receipt.</p>`,
      );
    }
    if (action === "cancel" && cancelled)
      return page(200, "Review cancelled", "<p>No draft was saved.</p>");
    if (action || !f || !expires) return denied();
    const rows = [
      ["Company", f.company],
      ["Source", f.source],
      ["Enquiry", f.enquiry],
      ["Next step", f.next_step],
      ["Contact", f.contact_name],
      ["Email", f.contact_email],
      ["Phone", f.contact_phone],
      ["Owner", "You"],
    ];
    return page(
      200,
      "Review lead draft",
      `<p>Save a private draft for later. This won’t create an active lead or send a message.</p>
  <dl>${rows.map(([k, v]) => (k && v ? "<dt>" + escape(k) + "</dt><dd>" + escape(v) + "</dd>" : "")).join("")}</dl>
  <p>Confirm by ${escape(new Date(expires).toLocaleTimeString("en-GB", { timeZone: "Asia/Singapore" }))} Singapore time. For changes, ask Sasha for a new preview.</p>
  <form method="post"><button type="submit" name="action" value="save">Save lead draft</button><button type="submit" name="action" value="cancel">Cancel</button><input type="hidden" name="csrf" value="${csrf}"></form>`,
    );
  } catch {
    return denied();
  }
}
