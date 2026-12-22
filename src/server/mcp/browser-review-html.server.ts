export const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
export const signIn = `<p><a href="/login" target="_blank" rel="noreferrer">Sign in to ClientOps UAT</a>, then open this link again.</p>`;
export function confirmBy(expires: number | string, next = "") {
  const deadline = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Singapore",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(expires));
  return `<p>Confirm by <strong>${deadline} Singapore time</strong>.${next && " " + escape(next)}</p>`;
}
export function reviewPage(status: number, title: string, body: string, label = "Sales") {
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
h2{font-size:1.1rem;line-height:1.35;margin:22px 0 9px}.message{white-space:pre-wrap;background:#f4f8f7;padding:16px;border-left:3px solid #357e70;border-radius:0 9px 9px 0}dd{white-space:pre-wrap}
p{color:#47605f;margin:8px 0}
dl{display:grid;grid-template-columns:auto 1fr;gap:9px 20px;border-block:1px solid #dee6e5;padding:18px 0}dl+dl{border-top:0;padding-top:0}
dt{color:#506765}dd{font-weight:550;margin:0}
section.message{white-space:normal}section.message p{white-space:pre-wrap}.message+.message{margin-top:12px}details{width:100%;margin:8px 0}summary{cursor:pointer;color:#006654}form label{display:block;width:100%}select,input[type="file"],input[type="date"],input[type="time"],input[name="reference"],textarea{width:100%;display:block;font:inherit;padding:9px;border:1px solid #b7c6c6;border-radius:8px;margin:6px 0 12px}a{color:#006654;font-weight:600}
form{display:flex;gap:10px;flex-wrap:wrap;margin-top:24px}
button{font:inherit;font-weight:600;color:inherit;padding:11px 18px;background:white;border:1px solid #b7c6c6;border-radius:9px;cursor:pointer}
button:first-child,button.primary{color:white;background:#006654;border-color:#006654;flex:auto}
button:hover{box-shadow:0 0 0 3px #00665426}button:focus-visible{outline:3px solid #267bbf;outline-offset:3px}
</style></head><body><main><header>ClientOps <span>UAT · ${escape(label)}</span></header><h1>${title}</h1>${body}</main></body></html>`,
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
