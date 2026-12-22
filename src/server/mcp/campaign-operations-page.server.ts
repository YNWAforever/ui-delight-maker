import { z } from "zod";
import { getNeonAuthSession } from "@/lib/auth/neon-auth.server";
import { leadConfig } from "./lead-draft-access.server";
import { escape as esc, reviewPage as page, signIn } from "./browser-review-html.server";
import { previewKey, sealPreview, openPreview } from "@/server/commands/draft-preview.server";
import {
  rosterAccess,
  campaignOperations,
  previewRoster,
  commitRoster,
  finalizeRoster,
} from "@/server/commands/campaign-operations.server";
const denied = () =>
  page(
    403,
    "Report unavailable",
    "<p>Check your Sales sign-in, campaign access and the latest report. Reopen the session from Sasha before retrying.</p>" +
      signIn,
  );
const modes = ["registration", "attendance"] as const;
const review = z.strictObject({
  action: z.enum(["registration", "attendance", "commit", "finalize"]),
  expires: z.number(),
  reportVersion: z.int(),
  mode: z.enum(modes).optional(),
  sessionId: z.uuid().optional(),
  previewHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
const MAX = 3 * 1024 * 1024;
async function fields(request: Request) {
  const type = request.headers.get("content-type")?.split(";")[0];
  if (
    Number(request.headers.get("content-length")) > MAX ||
    !["multipart/form-data", "application/x-www-form-urlencoded"].includes(type ?? "")
  )
    throw Error("Invalid submission");
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX) throw Error("Too large");
  const form = await new Response(bytes, {
    headers: { "content-type": request.headers.get("content-type")! },
  }).formData();
  const keys = Array.from(form.keys());
  if (
    keys.length !== new Set(keys).size ||
    !keys.every((k) => ["token", "action", "complete", "file", "csv"].includes(k))
  )
    throw Error("Invalid form");
  return form;
}
export async function operationsPage(request: Request) {
  try {
    const config = leadConfig(),
      url = new URL(request.url),
      id = url.searchParams.get("id");
    if (
      !config ||
      process.env.CLIENTOPS_CAMPAIGN_OPERATIONS !== "true" ||
      url.origin !== config.origin ||
      url.pathname !== "/api/campaign-operations" ||
      url.searchParams.size !== 1 ||
      !id ||
      !z.uuid().safeParse(id).success
    )
      return denied();
    const session = await getNeonAuthSession();
    if (
      !session?.session.id ||
      session.user.id !== config.owner ||
      session.profile.id !== config.owner ||
      session.profile.status !== "active" ||
      session.profile.role !== "sales"
    )
      return denied();
    const owner = config.owner,
      { s, binding } = await rosterAccess(owner, id);
    const campaign = s.campaign_id;
    const key = previewKey(config.key, [
      "roster-v1",
      owner,
      session.session.id,
      config.client,
      binding,
      campaign,
      id,
    ]);
    const token = (a: Omit<z.infer<typeof review>, "expires" | "reportVersion">) =>
      sealPreview(key, { ...a, reportVersion: s.report_version, expires: Date.now() + 3600000 });
    const back = `<p><a href="/api/campaign-operations?id=${id}">View current session</a></p>`;
    if (request.method === "GET") {
      const result = await campaignOperations(owner, { campaign_id: campaign, session_id: id });
      if (result.status !== "ready" || !("participation" in result) || !result.participation)
        return denied();
      const p = result.participation;
      const upload = (mode: (typeof modes)[number]) => {
        const reg = mode === "registration";
        return `<form method="post" enctype="multipart/form-data"><input type="hidden" name="token" value="${token({ action: mode })}">
     <label>${reg ? "Registration" : "Attendance"} CSV<input type="file" name="file" accept=".csv,text/csv"></label>
     <details><summary>Or paste CSV text</summary><label>Report rows<textarea name="csv" rows="4"></textarea></label></details>
     <button name="action" value="${mode}">Preview ${reg ? "registrations" : "attendance"}</button></form>`;
      };
      return page(
        200,
        "Webinar reports",
        `<h2>${esc(result.campaign_name)}</h2><p>${esc(result.session ?? "")} · ${esc(result.timing ?? result.timezone)}</p>
   <dl>${[
     ["Total registrations", p.registered],
     ["Cancelled", p.cancelled],
     ["Active registrations", p.active],
     ["Attended", p.attendedRegistered],
     ["Walk-ins", p.walkIns],
     ["No-shows", p.noShow ?? "Unconfirmed"],
     ["Unresolved", p.unresolved],
     ["Consultation requests", p.consultationRequests],
     ["Report conflicts", p.openIssues],
     ["Report version", p.reportVersion],
   ]
     .map(([label, v]) => "<dt>" + label + "</dt><dd>" + v + "</dd>")
     .join("")}</dl>
   ${p.reportComplete ? "<p>Attendance finalized. A new report reopens it for review.</p>" : "<p>Do not infer no-shows from a partial report.</p>"}
   ${result.can_finalize ? `<form method="post"><input type="hidden" name="token" value="${token({ action: "finalize" })}"><label><input type="checkbox" required name="complete" value="yes"> I checked this session’s final attendance report. Unmatched entries will remain separate.</label><button name="action" value="finalize">Finalize attendance</button></form>` : ""}
   <h2>Import reports privately</h2><p>Choose the matching report below. Preview before applying. Keep contact lists out of chat.</p>
   <details><summary>CSV format</summary><p>Header row</p><code>registrant_id,email,contact_name,status,source_at,consultation</code><p>Use a stable registrant ID for new people, with email when available. Supply timestamps with a timezone, for example 2026-12-14T10:00:00+08:00. Use registered or cancelled for registration. Use attended, no_show or unknown for attendance. Mark consultation yes only for an explicit request. Leave it empty to retain the last value.</p></details>
   ${upload("registration")}${upload("attendance")}
   <p><a href="/campaigns/${campaign}">Review campaign details and correct conflicts</a></p>`,
      );
    }
    if (request.method !== "POST" || request.headers.get("origin") !== config.origin)
      return denied();
    const form = await fields(request);
    const raw = form.get("token");
    if (typeof raw !== "string" || raw.length > 1500 || !/^[-_a-z0-9]+$/i.test(raw))
      return denied();
    const a = review.parse(openPreview(key, raw));
    if (a.action !== form.get("action") || a.expires <= Date.now()) return denied();
    if (a.action === "finalize") {
      if (
        form.get("complete") !== "yes" ||
        Array.from(form.keys()).length !== 3 ||
        a.reportVersion !== s.report_version
      )
        return denied();
      await finalizeRoster(owner, campaign, id, a.reportVersion);
      return new Response(null, {
        status: 303,
        headers: { location: request.url, "cache-control": "no-store" },
      });
    }
    const confirm = (
      mode: (typeof modes)[number],
      sessionId: string,
      previewHash: string,
      label: string,
    ) =>
      `<form method="post"><input type="hidden" name="token" value="${token({ action: "commit", mode, sessionId, previewHash })}"><button class="primary" name="action" value="commit">${label}</button></form>`;
    const problems = (issues: { line: number; problem: string | null }[]) =>
      issues.length
        ? `<p>${issues.length} rows need review. Correct the source report and preview again.</p><ul>${issues
            .slice(0, 15)
            .map((r) => "<li>Line " + r.line + " · " + esc(r.problem ?? "check data") + "</li>")
            .join("")}</ul>`
        : "";
    if (a.action === "commit") {
      if (!a.mode || !a.sessionId || !a.previewHash || Array.from(form.keys()).length !== 2)
        return denied();
      const r = await commitRoster(owner, campaign, id, a.mode, a.sessionId, a.previewHash);
      const more = r.state === "paused" || r.state === "running";
      return page(
        200,
        more
          ? "Import in progress"
          : r.state === "completed"
            ? "Report processed"
            : "Report expired",
        `<p>${r.saved} saved · ${r.skipped} skipped · ${r.total} total</p>${problems(r.problems)}${more ? confirm(a.mode, a.sessionId, a.previewHash, "Continue report") : ""}${back}`,
      );
    }
    if (form.has("complete") || a.reportVersion !== s.report_version) return denied();
    const file = form.get("file"),
      text = form.get("csv");
    if ((file && typeof file === "string") || (text && typeof text !== "string")) return denied();
    const pasted = typeof text === "string" ? text.trim() : "";
    const uploaded = file && typeof file !== "string" && file.size ? await file.text() : "";
    if (!!pasted === !!uploaded)
      return page(400, "Choose one report", "<p>Upload one CSV file or paste its rows.</p>" + back);
    const p = await previewRoster(owner, campaign, id, a.action, uploaded || pasted);
    return page(
      200,
      a.action === "registration" ? "Review registrations" : "Review attendance",
      `<p>${esc(s.title)} · ${p.total} rows</p><p>${p.creates} new · ${p.updates} matched · ${p.skipped} skipped</p>${problems(p.problems)}
   ${!p.problems.length && p.creates + p.updates > 0 ? confirm(a.action, p.sessionId, p.previewHash, "Apply " + a.action + " report") : ""}
   <p>Applying a changed report requires a new attendance check. Nothing will be sent.</p>${back}`,
    );
  } catch {
    return denied();
  }
}
