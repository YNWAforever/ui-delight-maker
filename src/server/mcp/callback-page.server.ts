import { browserSaveKey } from "./callback-browser-mode.server";
import { createHmac, timingSafeEqual } from "node:crypto";
import { getNeonAuthSession } from "@/lib/auth/neon-auth.server";
import { browserReview } from "@/server/commands/callback-review.server";
import { callbackProvider, CALLBACK_RESOURCE } from "./callback-oauth.server";

const origin = new URL(CALLBACK_RESOURCE).origin;
const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
function page(status: number, title: string, body: string) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · ClientOps UAT</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f4f6f8;color:#182f32;font:16px/1.5 system-ui,sans-serif;padding:clamp(12px,6vh,72px) 14px}
main{max-width:34rem;margin:auto;background:#fff;border:1px solid #d8e1e1;border-radius:18px;padding:clamp(20px,5vw,36px);box-shadow:0 8px 26px #1739330a;overflow-wrap:anywhere}
header{display:flex;align-items:center;gap:10px;font-weight:700;color:#135e52}
span{font-size:12px;background:#e2f5ed;border-radius:5px;padding:3px 7px}
h1{font-size:1.55rem;line-height:1.22;letter-spacing:-.025em;margin:24px 0 8px}
p{color:#47605f;margin:8px 0}
dl{display:grid;grid-template-columns:auto 1fr;gap:9px 20px;border-block:1px solid #dee6e5;padding:18px 0}
dt{color:#506765}dd{font-weight:550;margin:0}
form{display:flex;gap:10px;flex-wrap:wrap;margin-top:24px}
button{font:inherit;font-weight:600;color:inherit;padding:11px 18px;background:white;border:1px solid #b7c6c6;border-radius:9px;cursor:pointer}
button:first-child{color:white;background:#006654;border-color:#006654;flex:auto}
button:hover{box-shadow:0 0 0 3px #00665426}button:focus-visible{outline:3px solid #267bbf;outline-offset:3px}
</style></head><body><main><header>ClientOps <span>UAT · ${browserSaveKey() ? "Sales" : "Test only"}</span></header><h1>${title}</h1>${body}</main></body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "private, no-store",
        // A no-referrer HTML form sends Origin: null. Retain the origin only
        // for our own POST and withhold the review URL from external sites.
        "referrer-policy": "same-origin",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "x-robots-tag": "noindex, nofollow",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
      },
    },
  );
}
const denied = () =>
  page(
    403,
    "Review unavailable",
    "<p>Use the browser signed in to your UAT sales account. If you already submitted this review, check your tasks before asking Sasha for a fresh link.</p>",
  );

export async function callbackPage(request: Request) {
  try {
    const url = new URL(request.url);
    const id = url.searchParams.get("id");
    const saveKey = browserSaveKey();
    const key = saveKey ?? process.env.CLIENTOPS_CALLBACK_REHEARSAL_KEY;
    if (
      url.origin !== origin ||
      url.pathname !== "/api/callback-review" ||
      !id ||
      url.searchParams.size !== 1 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) ||
      !key ||
      !/^[a-f0-9]{64}$/i.test(key) ||
      (!saveKey && process.env.CLIENTOPS_CALLBACK_SAVES !== "false") ||
      process.env.CLIENTOPS_CALLBACK_HOST_PROMPT !== "true" ||
      !callbackProvider()
    )
      return denied();
    const session = await getNeonAuthSession();
    if (
      !session?.session.id ||
      session.user.id !== session.profile.id ||
      session.profile.role !== "sales" ||
      session.profile.status !== "active" ||
      session.profile.id !== process.env.CLIENTOPS_CALLBACK_PILOT_OWNER
    )
      return denied();
    const owner = session.profile.id;
    const csrf = createHmac("sha256", Buffer.from(key, "hex"))
      .update(
        JSON.stringify([
          saveKey ? "callback-page-create-v1" : "callback-page-test-v1",
          owner,
          session.session.id,
          id,
        ]),
      )
      .digest("hex");
    let action: "confirm" | "create" | "cancel" | "receipt" | undefined;
    if (request.method === "POST") {
      if (
        request.headers.get("origin") !== origin ||
        request.headers.get("content-type")?.split(";")[0] !==
          "application/x-www-form-urlencoded" ||
        Number(request.headers.get("content-length")) > 256
      )
        return denied();
      const raw = await request.text();
      if (raw.length > 256) return denied();
      const form = new URLSearchParams(raw);
      const proof = form.get("csrf"),
        choice = form.get("action");
      if (
        form.size !== 2 ||
        !proof ||
        !/^[a-f0-9]{64}$/.test(proof) ||
        (choice !== (saveKey ? "create" : "confirm") && choice !== "cancel")
      )
        return denied();
      if (!timingSafeEqual(Buffer.from(csrf), Buffer.from(proof))) {
        // A stale page cannot make any decision. It may only recover an
        // existing receipt under the current authenticated browser session.
        if (!saveKey || choice !== "create") return denied();
        action = "receipt";
      } else action = choice === "cancel" ? "cancel" : saveKey ? "create" : "confirm";
    } else if (request.method !== "GET") return denied();
    const { fields: f, expires, receipt } = await browserReview(owner, id, action);
    if (saveKey && receipt && /^[0-9a-f-]{36}$/.test(receipt)) {
      // Post/Redirect/Get keeps refresh and Back from submitting a second decision.
      if (request.method === "POST")
        return new Response(null, {
          status: 303,
          headers: {
            location: origin + "/api/callback-review?id=" + id,
            "cache-control": "private, no-store",
            "referrer-policy": "same-origin",
          },
        });
      return page(
        200,
        "Callback task created",
        `<p>One internal task was assigned to you. No client was contacted.</p><dl><dt>Audit receipt</dt><dd>${escape(receipt)}</dd></dl><p>Reopen this link to view the same receipt. No further action is needed.</p>`,
      );
    }
    if (action === "create" || action === "receipt") return denied();
    if (action)
      return page(
        200,
        action === "confirm"
          ? "Test confirmed. No task was created."
          : "Cancelled. Nothing was saved.",
        "<p>You can close this page and return to Sasha.</p>",
      );
    if (!f) return denied();
    const rows = [
      ["Campaign", f.campaign],
      ["Session", f.session],
      ["Event date", f.session_date],
      ["Owner", "You"],
      ["Due", f.due_date + " · " + f.timezone],
      ["Priority", f.priority],
      ["Request", f.code],
    ];
    const time = new Date(expires).toLocaleTimeString("en-GB", { timeZone: f.timezone });
    return page(
      200,
      "Review one callback",
      `<p>${escape(f.title)}</p><dl>${rows.map(([label, value]) => "<dt>" + label + "</dt><dd>" + escape(value) + "</dd>").join("")}</dl>
  <p><strong>${saveKey ? "Create one internal task assigned to you. No client will be contacted." : "No task will be created."}</strong> The deadline to confirm is ${escape(time)} (${escape(f.timezone)}). For a different date, ask Sasha for a new preview.</p>
  <form method="post"><button type="submit" name="action" value="${saveKey ? "create" : "confirm"}">${saveKey ? "Create one task" : "Test confirmation"}</button><button type="submit" name="action" value="cancel">Cancel</button><input type="hidden" name="csrf" value="${csrf}"></form>`,
    );
  } catch {
    return denied();
  }
}
