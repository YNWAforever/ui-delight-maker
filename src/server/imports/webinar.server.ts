import { createHash } from "node:crypto";
import { z } from "zod";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { query, queryOne, transaction } from "@/server/db/neon.server";
import {
  campaignPilotEnabled,
  readSession,
  unavailable,
} from "@/server/repositories/campaign-sessions";
import {
  ImportRowError,
  type ImportHandler,
  type ImportRowPreparer,
} from "./import-session.server";
import type { ImportRow } from "@/lib/csv-import";

const format = z.object({
  registrant_id: z.string().trim().min(1).max(160).optional(),
  email: z.email().optional(),
  source_at: z.iso.datetime({ offset: true }),
  status: z.string().max(20),
  consultation: z.enum(["yes", "no", ""]).optional(),
  contact_name: z.string().max(200).optional(),
});
function parse(row: ImportRow, mode: string) {
  const data = format.safeParse({
    ...row,
    registrant_id: row.registrant_id?.trim() || undefined,
    email: row.email?.trim().toLowerCase() || undefined,
    status: row.status?.trim().toLowerCase() || "unknown",
  });
  if (!data.success || (!data.data.registrant_id && !data.data.email)) return null;
  const valid =
    mode === "registration" ? ["registered", "cancelled"] : ["attended", "no_show", "unknown"];
  return valid.includes(data.data.status) ? data.data : null;
}
function scope(ns: string | null) {
  const [prefix, id, mode, ...rest] = (ns ?? "").split(":");
  if (
    !campaignPilotEnabled() ||
    prefix !== "webinar" ||
    !z.uuid().safeParse(id).success ||
    !["registration", "attendance"].includes(mode) ||
    rest.length
  )
    return unavailable();
  return { id, mode };
}
type Match = {
  evidence_version: number | null;
  unresolved: boolean;
  member_id: string;
  external_id: string | null;
  email: string | null;
  registration: string;
  attendance: string;
  registration_at: string | null;
  attendance_at: string | null;
  consultation: boolean;
};
const lookup =
  "select p.*,m.member_id,m.email from campaign_private_people m join campaign_sessions s on s.campaign_id=m.campaign_id left join campaign_participation p on p.member_id=m.member_id and p.session_id=s.id where s.id=$1";
type Entry = z.infer<typeof format>;
function resolve(rows: Match[], input: Entry) {
  const matches = rows.filter(
    (r) =>
      (input.registrant_id && r.external_id === input.registrant_id) ||
      (input.email && r.email === input.email),
  );
  const first = matches[0];
  if (
    matches.length > 1 ||
    (first &&
      ((input.registrant_id && first.external_id && first.external_id !== input.registrant_id) ||
        (input.email && first.email && input.email !== first.email)))
  )
    return false;
  return first ?? null;
}
function fingerprint(d: Entry) {
  return createHash("sha256").update(JSON.stringify(d)).digest("hex");
}
export async function prepareWebinar(
  ctx: RequestAuthorization,
  rows: ImportRow[],
  input: { sourceNamespace: string | null; campaignId: string | null },
): Promise<ImportRowPreparer> {
  const { id, mode } = scope(input.sourceNamespace);
  const session = await readSession(ctx, id, undefined, true);
  if (input.campaignId !== session.campaign_id || !rows.length) return unavailable();
  const existing = await query<Match>(lookup, [id]);
  const groups = new Map<string, Set<string>>(),
    seen = new Set<string>();
  const latest = new Map<string, number>();
  const identity = (d: Entry) => fingerprint({ ...d, source_at: "", contact_name: undefined });
  const keys = (d: Entry) => [
    ...(d.email ? ["email:" + d.email] : []),
    ...(d.registrant_id ? ["id:" + d.registrant_id] : []),
  ];
  for (const row of rows) {
    const d = parse(row, mode);
    if (!d) continue;
    for (const k of keys(d)) {
      const values = groups.get(k) ?? new Set<string>();
      values.add(identity(d));
      latest.set(identity(d), Math.max(latest.get(identity(d)) ?? 0, Date.parse(d.source_at)));
      groups.set(k, values);
    }
  }
  return async (_ctx, _kind, row) => {
    const d = parse(row, mode);
    if (!d)
      return {
        action: "review",
        status: "invalid",
        errors: ["Check registrant ID or email, status, and source_at with timezone"],
      };
    const match = resolve(existing, d);
    if (
      match === false ||
      keys(d).some((k) => groups.get(k)!.size > 1) ||
      (!match && (!d.registrant_id || (mode === "attendance" && d.status !== "attended")))
    )
      return {
        action: "review",
        status: "ambiguous",
        errors: ["Resolve participant identity before importing"],
      };
    const hash = fingerprint(d);
    if (seen.has(hash) || Date.parse(d.source_at) !== latest.get(identity(d)))
      return { action: "skip", status: "skipped", errors: ["Repeated participant"] };
    seen.add(hash);
    return {
      action: match ? "update" : "create",
      targetId: match?.member_id ?? null,
      expectedVersion: match?.evidence_version ?? null,
      status: null,
      errors: [],
    };
  };
}
export const applyWebinar: ImportHandler["applyRow"] = async (ctx, _kind, values, prepared, db) => {
  const { id, mode } = scope(prepared.sourceNamespace);
  const session = await readSession(ctx, id, db, true);
  const d = parse(values, mode);
  if (!d || session.campaign_id !== prepared.campaignId) return unavailable();
  const match = resolve(
    await query<Match>(
      lookup + " and (p.external_id=$2 or m.email=$3)",
      [id, d.registrant_id ?? null, d.email ?? null],
      db,
    ),
    d,
  );
  if (
    match === false ||
    (match?.member_id ?? null) !== prepared.targetId ||
    (match?.evidence_version ?? null) !== prepared.expectedVersion
  )
    throw new ImportRowError("stale", "IDENTITY", "Participant changed. Preview again.");
  const isReg = mode === "registration";
  if (!isReg && d.status === "unknown" && match?.attendance === "attended")
    return { id: match.member_id, action: "skipped" };
  const prior = match && (isReg ? match.registration_at : match.attendance_at);
  if (match && prior && Date.parse(prior) >= Date.parse(d.source_at)) {
    if (
      Date.parse(prior) === Date.parse(d.source_at) &&
      (d.status !== (isReg ? match.registration : match.attendance) ||
        (d.consultation && match.consultation !== (d.consultation === "yes")))
    )
      throw new ImportRowError("ambiguous", "CONFLICT", "Different evidence at same timestamp");
    return { id: match.member_id, action: "skipped" };
  }
  const memberId =
    match?.member_id ??
    (
      await db.query<{ id: string }>(
        "insert into campaign_members(campaign_id,attendee_status,follow_up_owner) values($1,'unknown',$2) returning id",
        [session.campaign_id, ctx.actor.profileId],
      )
    ).rows[0].id;
  if (!match)
    await db.query(
      "insert into campaign_private_people(member_id,campaign_id,email,display_name) values($1,$2,$3,$4)",
      [memberId, session.campaign_id, d.email ?? null, d.contact_name ?? null],
    );
  const digest = mode + ":" + fingerprint(d);
  await db.query(
    "insert into campaign_session_events(session_id,actor_id,event_type,digest) values($1,$2,$3,$4)",
    [id, ctx.actor.profileId, mode, digest],
  );
  const attendance = isReg ? (match?.attendance ?? "unknown") : d.status;
  const registration = isReg ? d.status : (match?.registration ?? "unknown");
  await db.query(
    `insert into campaign_participation(session_id,campaign_id,member_id,external_id,registration,attendance,registration_at,attendance_at,consultation,unresolved)
 values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict(session_id,member_id) do update set
 evidence_version=campaign_participation.evidence_version+1,external_id=excluded.external_id,registration=excluded.registration,attendance=excluded.attendance,registration_at=excluded.registration_at,attendance_at=excluded.attendance_at,consultation=excluded.consultation,unresolved=excluded.unresolved`,
    [
      id,
      session.campaign_id,
      memberId,
      d.registrant_id ?? match?.external_id ?? null,
      registration,
      attendance,
      isReg ? d.source_at : (match?.registration_at ?? null),
      isReg ? (match?.attendance_at ?? null) : d.source_at,
      d.consultation ? d.consultation === "yes" : (match?.consultation ?? false),
      isReg ? (match?.unresolved ?? false) : d.status === "unknown",
    ],
  );
  await db.query(
    "update campaign_sessions set updated_at=now(),report_version=report_version+1,finalized_at=null,finalized_by=null,attendance_imported_at=case when $2 then attendance_imported_at else now() end where id=$1",
    [id, isReg],
  );
  return { id: memberId, action: match ? "update" : "create" };
};
export async function finalizeAttendance(
  ctx: RequestAuthorization,
  sessionId: string,
  reportVersion: number,
) {
  if (!campaignPilotEnabled()) return unavailable();
  return transaction(async (db) => {
    const s = await readSession(ctx, sessionId, db, true);
    if (
      !s.attendance_imported_at ||
      new Date(s.ends_at) > new Date() ||
      s.report_version !== reportVersion
    )
      throw new Error("Review the completed session and current attendance report first");

    const pending = await queryOne<{ blocked: boolean }>(
      "select exists(select 1 from campaign_report_issues where session_id=$2 and resolved_at is null) or exists(select 1 from import_sessions where source_namespace=any($1::text[]) and state in ('running','paused')) as blocked",
      [
        ["webinar:" + sessionId + ":attendance", "webinar:" + sessionId + ":registration"],
        sessionId,
      ],
      db,
    );
    if (s.finalized_at && !pending?.blocked) return { reportVersion };
    if (pending?.blocked) throw new Error("Resolve import conflicts before confirming attendance");
    await db.query(
      "insert into campaign_session_events(session_id,actor_id,event_type,digest) values($1,$2,'finalize',$3)",
      [sessionId, ctx.actor.profileId, "finalize:" + reportVersion],
    );
    await db.query(
      "update campaign_sessions set finalized_at=now(),updated_at=now(),finalized_by=$2 where id=$1",
      [sessionId, ctx.actor.profileId],
    );
    return { reportVersion };
  });
}
export async function resolveReportIssues(ctx: RequestAuthorization, id: string, version: number) {
  if (!campaignPilotEnabled()) return unavailable();
  return transaction(async (db) => {
    const s = await readSession(ctx, id, db, true);
    if (s.report_version !== version) throw new Error("Refresh and review the latest report");
    const issues = await query<{ import_id: string; corrected: boolean }>(
      `select issue.import_id,exists(
 select 1 from import_sessions i where i.campaign_id=$2 and i.state='completed' and i.committed_at>issue.recorded_at and i.source_namespace='webinar:'||issue.session_id::text||':'||issue.mode
 and exists(select 1 from import_session_rows r where r.session_id=i.id and r.status='succeeded')
 and not exists(select 1 from import_session_rows r where r.session_id=i.id and r.status not in ('succeeded','skipped'))) as corrected
 from campaign_report_issues issue where session_id=$1 and resolved_at is null for update`,
      [id, s.campaign_id],
      db,
    );
    if (!issues.length || issues.some((i) => !i.corrected))
      throw new Error("Import corrected reports before resolving conflicts");
    await db.query(
      "update campaign_report_issues set resolved_by=$2,resolved_at=now() where session_id=$1 and resolved_at is null",
      [id, ctx.actor.profileId],
    );
    await db.query(
      "update campaign_sessions set report_version=report_version+1,updated_at=now() where id=$1",
      [id],
    );
    return { resolved: issues.length };
  });
}
