import { z } from "zod";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { requireResolvedCapability } from "@/server/auth/authorization.server";
import { transaction, queryOne, query, type Queryable } from "@/server/db/neon.server";
import {
  campaignPilotEnabled,
  requirePilotCampaign,
  readSession,
  getParticipationSummary,
  unavailable,
} from "@/server/repositories/campaign-sessions";
import { campaignPlan } from "@/server/native-ops/campaign.server";
import { canUseWorkforce, workChoices } from "@/server/native-ops/workforce.server";
import { readCallback } from "@/server/native-ops/callback-preview.server";
import { callbackPreviewEnabled } from "@/server/native-ops/callback-code.server";
import { draftAccess } from "./lead-draft.server";
import { createImportService, type ImportResult } from "@/server/imports/import-session.server";
import { productionImportHandler } from "@/server/imports/import-actions.server";
import { finalizeAttendance } from "@/server/imports/webinar.server";
import type { previewAudience } from "./campaign-outreach.server";

export const operationsEnabled = (auth: RequestAuthorization) =>
  process.env.CLIENTOPS_CAMPAIGN_OPERATIONS === "true" &&
  campaignPilotEnabled() &&
  canUseWorkforce(auth, "campaign");
export const operationsInput = z.strictObject({
  campaign_name: z.string().trim().min(1).max(160).optional(),
  session: z.string().trim().min(1).max(160).optional(),
  campaign_id: z.uuid().optional(),
  session_id: z.uuid().optional(),
  page: z.int().positive().max(1000).optional(),
});
export async function operationsAccess(owner: string, db: Queryable) {
  const a = await draftAccess(owner, db);
  if (!operationsEnabled(a.auth)) return unavailable();
  return a;
}
type Access = Awaited<ReturnType<typeof operationsAccess>>;
type Input = z.infer<typeof operationsInput>;
const authorizeSession = (auth: RequestAuthorization, id: string) =>
  requireResolvedCapability(auth, "campaigns.view", {
    resourceType: "campaign_session",
    resourceId: id,
    ownerProfileId: auth.actor.profileId,
  });
export async function pickCampaign(a: Access, db: Queryable, raw: Input) {
  const x = operationsInput.parse(raw);
  if (x.session_id && !x.campaign_id) return unavailable();
  const who = a.auth.actor.profileId;
  const choices = (await workChoices(a.auth, "campaign", db)).filter(
    (row) =>
      (!x.campaign_name || row.name.toLowerCase().includes(x.campaign_name.toLowerCase())) &&
      (!x.session ||
        row.localDate === x.session ||
        row.sessionTitle?.toLowerCase().includes(x.session.toLowerCase())) &&
      (!x.campaign_id || row.id === x.campaign_id) &&
      (!x.session_id || row.sessionId === x.session_id),
  );
  const page = x.page ?? 1;
  if (!choices.length || (page - 1) * 12 >= choices.length) return unavailable();
  for (const row of choices) if (row.sessionId) authorizeSession(a.auth, row.sessionId);
  if (choices.length !== 1 || (!x.campaign_id && !x.campaign_name && !x.session)) {
    return {
      choose: true as const,
      status:
        new Set(choices.map((r) => r.id)).size === 1 && choices[0].sessionId
          ? "choose_session"
          : "choose_campaign",
      choices: choices.slice((page - 1) * 12, page * 12).map((r) => ({
        campaign_id: r.id,
        campaign_name: r.name,
        session_id: r.sessionId,
        detail: r.detail,
      })),
      more: page * 12 < choices.length,
    };
  }
  const row = choices[0];
  const campaign = await requirePilotCampaign(a.auth, row.id, db);
  if (campaign.owner !== who || !campaign.can_prepare) return unavailable();
  const sid = row.sessionId;
  const session = sid ? await readSession(a.auth, sid, db) : null;
  if (session && session.campaign_id !== row.id) return unavailable();
  return { choose: false as const, campaign, session, row };
}
export async function campaignOperations(owner: string, raw: Input) {
  return transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read");
    const a = await operationsAccess(owner, db),
      selected = await pickCampaign(a, db, raw);
    if (selected.choose) return selected;
    const { campaign, session: s, row } = selected;
    const scope = { campaignId: campaign.id, sessionId: s?.id };
    const audiences = new Map<string, Awaited<ReturnType<typeof previewAudience>>["summary"]>();
    const plan = await campaignPlan(a.auth, scope, db, (purpose, summary) =>
      audiences.set(purpose, summary),
    );
    const summary = s ? await getParticipationSummary(a.auth, s.id, db) : null;
    const inProgress = s
      ? await queryOne<{ n: number }>(
          `select count(*)::int n from import_sessions where campaign_id=$1 and source_namespace=any($2::text[]) and state in ('running','paused')`,
          [campaign.id, ["webinar:" + s.id + ":registration", "webinar:" + s.id + ":attendance"]],
          db,
        )
      : null;
    const blocked = !!summary?.openIssues || !!inProgress?.n;
    const final = !!summary?.reportComplete && !blocked;
    const participation = summary
      ? { ...summary, reportComplete: final, noShow: final ? summary.noShow : null }
      : null;
    const steps = [];
    for (const step of blocked ? [] : plan.steps) {
      const aud = audiences.get(step.purpose);
      if (!aud) return unavailable();
      steps.push({
        purpose: step.purpose,
        timing: step.timing,
        email_subject: step.subject,
        email_body: step.body,
        whatsapp_body: step.message,
        eligible: { email: aud.email, whatsapp: aud.whatsapp },
        overlap: aud.overlap,
        excluded: aud.excluded,
        reasons: aud.reasons,
      });
    }
    const stage = blocked
      ? "resolve_imports"
      : !s
        ? "outreach"
        : steps[0]?.purpose === "invitation"
          ? "upcoming"
          : final && steps.length
            ? "followup"
            : "attendance_pending";
    const follow =
      s &&
      stage === "followup" &&
      campaign.can_reconcile &&
      callbackPreviewEnabled() &&
      canUseWorkforce(a.auth, "callback")
        ? await readCallback(a.auth, {}, db, undefined, s.id)
        : null;
    const callbacks =
      follow?.status === "choose"
        ? follow.choices.map((x) => ({ code: x.code, reference: x.reference }))
        : [];
    const delivered = await query<{ channel: string; outcome: string; people: number }>(
      `select channel,outcome,count(distinct member_id)::int people from campaign_delivery_events where campaign_id=$1 group by channel,outcome`,
      [campaign.id],
      db,
    );
    return {
      status: "ready" as const,
      stage,
      campaign_id: campaign.id,
      session_id: s?.id,
      campaign_name: campaign.name,
      session: s?.title ?? null,
      local_date: row.localDate,
      timezone: s?.timezone ?? "Asia/Hong_Kong",
      timing: plan.timing,
      participation,
      steps,
      callbacks,
      more_callbacks: follow?.status === "choose" && follow.more,
      report_imports_in_progress: inProgress?.n ?? 0,
      delivery_evidence_campaign_wide: delivered.length ? delivered : null,
      workspace_url:
        s && campaign.can_reconcile
          ? a.c.origin + "/api/campaign-operations?id=" + s.id
          : undefined,
      can_finalize: !!(
        s &&
        s.attendance_imported_at &&
        !s.finalized_at &&
        !blocked &&
        campaign.can_reconcile &&
        new Date(s.ends_at).getTime() <= Date.now()
      ),
      sent: false,
      scheduled: false,
      read_only: true,
      next: blocked
        ? "Resolve pending imports and attendance conflicts before follow-up."
        : plan.note,
      guidance:
        "Eligible counts are per purpose. Do not infer delivery, consent or interest. Use the private workspace for reports. Ask before preparing a callback for a selected request code. Never send, schedule or paste a roster in chat.",
    };
  });
}

const imports = createImportService({ handler: productionImportHandler });
export const rosterMode = z.enum(["registration", "attendance"]);
type Mode = z.infer<typeof rosterMode>;
export async function rosterAccess(owner: string, sid: string, campaignId?: string) {
  return transaction(async (db) => {
    const a = await operationsAccess(owner, db);
    const s = await readSession(a.auth, sid, db, true);
    if (campaignId && s.campaign_id !== campaignId) return unavailable();
    authorizeSession(a.auth, sid);
    return { ...a, s };
  });
}
function totals(r: ImportResult) {
  const count = (kind: string) => r.rows.filter((x) => x.status === kind).length;
  return {
    sessionId: r.sessionId,
    state: r.state,
    total: r.total,
    processed: r.processed,
    skipped: count("skipped"),
    saved: count("succeeded"),
    creates: r.rows.filter((x) => !x.status && x.action === "create").length,
    updates: r.rows.filter((x) => !x.status && x.action === "update").length,
    problems: r.rows
      .filter((x) => x.status && !["succeeded", "skipped"].includes(x.status))
      .map((x) => ({ line: x.sourceLine, problem: x.status })),
  };
}
const ns = (sid: string, mode: Mode) => "webinar:" + sid + ":" + rosterMode.parse(mode);
export async function previewRoster(
  owner: string,
  campaign: string,
  sid: string,
  mode: Mode,
  csvText: string,
) {
  const { auth } = await rosterAccess(owner, sid, campaign);
  const preview = await imports.previewImport(auth, {
    kind: "event",
    campaignId: campaign,
    sourceNamespace: ns(sid, mode),
    csvText,
  });
  return {
    ...totals(preview),
    previewHash: preview.previewHash,
    expires: preview.previewExpiresAt,
  };
}
export async function commitRoster(
  owner: string,
  campaign: string,
  sid: string,
  mode: Mode,
  sessionId: string,
  previewHash: string,
) {
  const { auth } = await rosterAccess(owner, sid, campaign);
  const matches = await queryOne(
    `select id from import_sessions where id=$1 and actor_profile_id=$2 and kind='event' and campaign_id=$3 and source_namespace=$4 and preview_hash=$5 and state<>'expired'`,
    [sessionId, owner, campaign, ns(sid, mode), previewHash],
  );
  if (!matches) return unavailable();
  const prior = totals(await imports.getImportResult(auth, { sessionId }));
  if (prior.state === "completed" || prior.state === "expired") return prior;
  if (prior.state === "preview" && prior.problems.length)
    throw new Error("Correct the CSV before import");
  const result = await imports.commitImport(auth, {
    sessionId,
    previewHash,
    idempotencyKey: sessionId,
  });
  return totals(result);
}
export async function finalizeRoster(
  owner: string,
  campaign: string,
  sid: string,
  version: number,
) {
  const { auth } = await rosterAccess(owner, sid, campaign);
  return finalizeAttendance(auth, sid, version);
}
