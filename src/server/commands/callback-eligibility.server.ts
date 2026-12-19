import { createHash } from "node:crypto";
import { z } from "zod";
import { AdminError } from "@/lib/admin/errors";
import { outcomeEffect, outcomeInput } from "@/lib/callback-outcome";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { query, queryOne, type Queryable } from "@/server/db/neon.server";
import { leadConfig, leadConsent, leadPermission } from "@/server/mcp/lead-draft-access.server";
import { refFor, visible } from "@/server/native-ops/briefing-access.server";
import { canUseWorkforce } from "@/server/native-ops/workforce.server";
import {
  pilotCampaignAccess,
  pilotCampaignColumns,
  pilotCampaignJoins,
  readSession,
  unavailable,
  type PilotCampaign,
} from "@/server/repositories/campaign-sessions";
import { holdMatch } from "./callback-holds.server";
import { openPreview, previewKey } from "./draft-preview.server";
import { draftAccess } from "./lead-draft.server";

export const outcomesEnabled = () => process.env.CLIENTOPS_CALLBACK_OUTCOMES === "true";
export const actionReferenceInput = z.string().regex(/^[a-f0-9]{24}$/);
export const prepareOutcomeInput = z.strictObject({
  action_reference: actionReferenceInput.optional(),
  reference: z.string().regex(/^[a-f0-9]{64}$/),
  details: outcomeInput,
  correct: z.literal(true).optional(),
});
const snapshot = prepareOutcomeInput.extend({ stamp: z.string() });

type Access = Pick<Awaited<ReturnType<typeof draftAccess>>, "c" | "binding" | "auth">;
export type LinkedTask = PilotCampaign & {
  task_id: string;
  session_id: string;
  member_id: string;
  title: string;
  session: string;
  status: "open" | "in_progress" | "done";
  due: string | null;
  version: number;
  evidence: string;
  held: boolean;
  lead_linked: boolean;
  email_digest: string | null;
  whatsapp_digest: string | null;
  verified: boolean;
  pending_id: string | null;
  pending_valid: boolean;
  pending_sealed: string | null;
  pending_consent: string | null;
  deadline: Date | string | null;
};

export type CallbackAvailability =
  | { status: "ready"; reference: string }
  | { status: "review"; review_url: string; expires_at: string }
  | { status: "access_expired" }
  | { status: "restricted" }
  | { status: "check_required" }
  | { status: "unavailable" };

export function callbackNext(state: CallbackAvailability): string {
  switch (state.status) {
    case "ready":
      return "Ask Sasha to prepare the callback outcome for browser review.";
    case "review":
      return (
        "Open the prepared callback outcome review and save it in your signed-in browser before " +
        state.expires_at +
        "."
      );
    case "access_expired":
      return "Campaign access expired. Ask your UAT administrator to renew it before recording the outcome.";
    case "restricted":
      return "Contact restricted. Review this task with an authorized person.";
    case "check_required":
      return "Refresh the task and review its details with an authorized person.";
    case "unavailable":
      return "This task is no longer available. Refresh your briefing.";
  }
}

function denied(error: unknown) {
  return (
    error instanceof AdminError && (error.code === "FORBIDDEN" || error.code === "OUTSIDE_SCOPE")
  );
}

async function ownerClock(owner: string, db: Queryable) {
  return queryOne<{ timezone: string; today: string }>(
    `select zone.name timezone,(clock_timestamp() at time zone zone.name)::date::text today
     from profiles p join pg_timezone_names zone on zone.name=coalesce(p.timezone,'Asia/Singapore')
     where p.id=$1`,
    [owner],
    db,
  );
}

export async function access(owner: string, db: Queryable) {
  if (!outcomesEnabled()) return unavailable();
  const result = await draftAccess(owner, db, "no key update");
  if (!canUseWorkforce(result.auth, "callback")) return unavailable();
  const clock = await ownerClock(owner, db);
  return clock ? { ...result, ...clock } : unavailable();
}

async function forecastAccess(auth: RequestAuthorization, db: Queryable) {
  const owner = auth.actor.profileId;
  const c = leadConfig();
  if (!outcomesEnabled() || !c || c.owner !== owner || !canUseWorkforce(auth, "callback"))
    return null;
  try {
    leadPermission(auth);
    const binding = await leadConsent(owner, db, false);
    if (!binding) return null;
    const clock = await ownerClock(owner, db);
    return clock ? { c, binding, auth, ...clock } : null;
  } catch (error) {
    if (denied(error)) return null;
    throw error;
  }
}

// Forecasts keep blocked rows for the owner. Commands lock the selected
// resources and recheck the session and campaign before using the evidence.
async function taskEvidence(
  owner: string,
  db: Queryable,
  taskIds: readonly string[],
  lock = false,
) {
  if (lock) {
    // Match linkHistoricalCallback even when the planner visits the link first.
    // The order of aliases in a single FOR UPDATE clause cannot enforce this.
    const tasks = await db.query(
      "select id from tasks where assigned_to=$1 and id=any($2::uuid[]) for update",
      [owner, taskIds],
    );
    if (tasks.rows.length !== taskIds.length) return [];
    const members = await db.query(
      `select m.id from campaign_members m join callback_task_links l on l.member_id=m.id
       where l.actor_id=$1 and l.task_id=any($2::uuid[]) for update of m`,
      [owner, taskIds],
    );
    if (members.rows.length !== taskIds.length) return [];
  }
  // Lock the source rows inside their subqueries. PostgreSQL cannot lock the
  // nullable side of an outer join. The read-only forecast takes no locks.
  const share = lock ? "for share" : "";
  return query<LinkedTask>(
    `select t.id task_id,${pilotCampaignColumns},l.session_id,l.member_id,t.title,s.title session,
     t.status,t.due_date::text due,coalesce((select max(o.version) from callback_outcomes o where o.task_id=t.id),0) version,
     jsonb_build_array(t.title,t.status,t.due_date,t.assigned_to,m.follow_up_status,m.follow_up_owner,
       p.evidence_version,s.report_version,s.finalized_at)::text evidence,
     exists(select 1 from callback_contact_holds h
       cross join (values (contact.email,contact.whatsapp),(person.email,m.raw_phone),(m.raw_email,null))
       as endpoint(email,whatsapp)
       where h.released_at is null and ${holdMatch("m.id", "endpoint.email", "endpoint.whatsapp")}) held,
     exists(select 1 from sales_consultation_leads link where link.member_id=m.id) lead_linked,
     encode(sha256(convert_to(nullif(campaign_endpoint('email',coalesce(contact.email,person.email)),''),'UTF8')),'hex') email_digest,
     encode(sha256(convert_to(nullif(coalesce(campaign_endpoint('whatsapp',contact.whatsapp),(
       select campaign_endpoint('whatsapp',permission.endpoint) from campaign_channel_permissions permission
       where permission.channel='whatsapp'
       and permission.permitted and permission.withdrawn_at is null
       and campaign_endpoint('whatsapp',permission.endpoint)=campaign_endpoint('whatsapp',m.raw_phone)
       limit 1 ${share})), ''),'UTF8')),'hex') whatsapp_digest,
     ((original.id is not null or hr.id is not null) and p.consultation and not p.unresolved
       and p.registration<>'cancelled' and not exists(select 1 from campaign_report_issues issue
         where issue.session_id=s.id and issue.resolved_at is null)) verified,
     pending.id pending_id,pending.sealed pending_sealed,pending.consent_digest pending_consent,
     pending.actor_id=l.actor_id and pending.expires_at>clock_timestamp() pending_valid,
     least(pending.expires_at,grant_row.expires_at) deadline
     from callback_task_links l join tasks t on t.id=l.task_id
     join campaigns c on c.id=l.campaign_id ${pilotCampaignJoins}
     join campaign_sessions s on s.id=l.session_id and s.campaign_id=c.id
     join campaign_members m on m.id=l.member_id and m.campaign_id=c.id
     ${lock ? "join" : "left join"} campaign_participation p on p.member_id=m.id and p.session_id=s.id and p.campaign_id=c.id
     left join lateral (select email from campaign_private_people
       where member_id=m.id and campaign_id=c.id ${share}) person on true
     left join lateral (select case when active then email end email,case when active then whatsapp end whatsapp
       from account_contacts where id=m.contact_id ${share}) contact on true
     left join callback_reviews r on r.id=l.callback_review_id and r.receipt_id=l.creation_receipt_id
       and r.state='saved' and r.actor_id=l.actor_id and r.session_id=s.id and r.campaign_id=c.id and r.member_id=m.id
     left join command_receipts original on original.id=r.receipt_id and original.actor_id=l.actor_id
       and original.scope='campaign.selected.callbacks' and original.idempotency_key=r.id::text
       and original.result->>'created'='1' and original.result->>'skipped'='0'
     left join command_receipts hr on hr.id=l.historical_link_receipt_id
       and hr.scope='campaign.callback.historical-link' and hr.actor_id=l.actor_id
       and hr.idempotency_key=t.id::text and hr.result->>'status'='linked'
       and hr.result->>'taskId'=t.id::text and hr.result->>'memberId'=m.id::text
       and hr.result->>'sessionId'=s.id::text and hr.result->>'campaignId'=c.id::text
     left join callback_outcome_reviews pending on pending.task_id=t.id and pending.state='pending'
     where l.actor_id=$1 and t.assigned_to=$1 and m.follow_up_owner=$1 and c.owner=$1
       and t.id=any($2::uuid[])
       and (t.status<>'done' or exists(select 1 from callback_outcomes o where o.task_id=t.id))
     order by t.due_date nulls last,t.id ${lock ? "for update of l,t,m,p,s" : ""}`,
    [owner, taskIds],
    db,
  );
}

function eligibility(auth: RequestAuthorization, row: LinkedTask, history = false) {
  let visibleRow = false;
  try {
    const grant = pilotCampaignAccess(auth, row, "reconcile");
    if (
      !visible(auth, "campaign", row.campaign_id) ||
      !visible(auth, "campaign_session", row.session_id) ||
      !visible(auth, "campaign_member", row.member_id) ||
      !visible(auth, "task", row.task_id)
    )
      return "unavailable";
    const targets = [
      { resourceType: "task", resourceId: row.task_id },
      { resourceType: "campaign_member", resourceId: row.member_id },
    ].map((target) => ({ ...target, ownerProfileId: auth.actor.profileId }));
    for (const target of targets) requireResolvedCapability(auth, "tasks.view", target);
    visibleRow = true;
    if (row.held && !history) return "restricted";
    if (grant === "expired") return "access_expired";
    if (grant !== "allowed" || !row.verified) return "check_required";
    for (const target of targets) requireResolvedCapability(auth, "tasks.update", target);
    return "ready";
  } catch (error) {
    if (denied(error)) return visibleRow ? "check_required" : "unavailable";
    throw error;
  }
}

// Resolve identity from owner-scoped IDs alone. Fetch potentially sensitive
// evidence only for the selected task or a bounded batch of list candidates.
async function ownedTasks(owner: string, db: Queryable) {
  const rows = await query<{ task_id: string }>(
    `select l.task_id from callback_task_links l join tasks t on t.id=l.task_id
     where l.actor_id=$1 and t.assigned_to=$1 order by t.due_date nulls last,t.id`,
    [owner],
    db,
  );
  return rows.map((row) => row.task_id);
}

export async function actionTask(owner: string, db: Queryable, actionReference: string) {
  const matches = (await ownedTasks(owner, db)).filter(
    (id) => refFor(owner, "task:" + id) === actionReference,
  );
  return matches.length === 1 ? matches[0] : null;
}

export async function actionAvailability(
  current: Awaited<ReturnType<typeof access>>,
  db: Queryable,
  taskId: string,
): Promise<CallbackAvailability> {
  const [row] = await taskEvidence(current.c.owner, db, [taskId]);
  return row ? forecast(current, current.auth, row) : { status: "unavailable" };
}

const choiceLimit = 50;

export async function linked(
  current: Access & { today: string },
  db: Queryable,
  taskId: string | null,
  { lock = false, history = false }: { lock?: boolean; history?: boolean } = {},
) {
  const ids = taskId === null ? await ownedTasks(current.c.owner, db) : [taskId];
  const allowed: LinkedTask[] = [];
  for (let i = 0; i < ids.length; i += choiceLimit) {
    const rows = await taskEvidence(current.c.owner, db, ids.slice(i, i + choiceLimit), lock);
    for (const row of rows) {
      if (eligibility(current.auth, row, history || row.status === "done") !== "ready") continue;
      // Legacy list and prepare can replace a valid review. Never offer a stale
      // one for selection. Receipt, cancellation and conversion check their own IDs.
      if (taskId === null && row.pending_id && pendingReview(current, row).status !== "review")
        continue;
      try {
        await readSession(current.auth, row.session_id, db, true);
        allowed.push(row);
        if (allowed.length === choiceLimit) return allowed;
      } catch (error) {
        if (!denied(error)) throw error;
      }
    }
  }
  return allowed;
}

export const stamp = (row: LinkedTask) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        row.evidence,
        row.version,
        row.held,
        row.lead_linked,
        // Keep the original false value when no endpoint exists. A previous
        // true flag alone can never authenticate a specific endpoint.
        row.email_digest ?? false,
        row.whatsapp_digest ?? false,
      ]),
    )
    .digest("hex");
export const reference = (current: Access, row: LinkedTask) =>
  previewKey(current.c.key, [
    "callback-outcome-ref",
    current.c.owner,
    current.binding,
    row.task_id,
    stamp(row),
  ]).toString("hex");
export const key = (current: Access, id: string) =>
  previewKey(current.c.key, [
    "callback-outcome-review",
    current.c.owner,
    current.c.client,
    current.binding,
    id,
  ]);

export function effectFor(
  row: LinkedTask,
  input: z.infer<typeof prepareOutcomeInput>,
  today: string,
) {
  if (
    (row.status === "done" && (!input.correct || input.details.next_date)) ||
    (input.correct && !row.version)
  )
    return unavailable();
  if (row.held && input.details.next_date) return unavailable();
  return outcomeEffect(input.details, today);
}

export function openOutcome(
  current: Access,
  row: LinkedTask,
  id: string,
  sealed: string,
  today: string,
) {
  let decoded: unknown;
  try {
    decoded = openPreview(key(current, id), sealed);
  } catch {
    // Only decoding the sealed payload can fail here. Never swallow a query failure.
    return unavailable();
  }
  const parsed = snapshot.safeParse(decoded);
  if (!parsed.success) return unavailable();
  const input = parsed.data;
  if (
    (input.action_reference !== undefined &&
      input.action_reference !== refFor(current.c.owner, "task:" + row.task_id)) ||
    input.stamp !== stamp(row) ||
    input.reference !== reference(current, row) ||
    (input.details.next_date && input.details.next_date < today)
  )
    return unavailable();
  return { input, effect: effectFor(row, input, today) };
}

function forecast(
  current: Awaited<ReturnType<typeof forecastAccess>>,
  auth: RequestAuthorization,
  row: LinkedTask,
): CallbackAvailability {
  if (row.status === "done") return { status: "unavailable" };
  const status = eligibility(auth, row);
  if (status !== "ready") return { status };
  if (!current) return { status: "check_required" };
  if (!row.pending_id) return { status: "ready", reference: reference(current, row) };
  return pendingReview(current, row);
}

export function reviewLink(current: Access, id: string, deadline: Date | string) {
  return {
    review_url: current.c.origin + "/api/callback-outcome-review?id=" + id,
    expires_at: new Date(deadline).toISOString(),
  };
}

function pendingReview(current: Access & { today: string }, row: LinkedTask): CallbackAvailability {
  if (
    !row.pending_id ||
    !row.pending_valid ||
    !row.pending_sealed ||
    row.pending_consent !== current.binding ||
    !row.deadline
  )
    return { status: "check_required" };
  try {
    openOutcome(current, row, row.pending_id, row.pending_sealed, current.today);
  } catch (error) {
    if (denied(error)) return { status: "check_required" };
    throw error;
  }
  return {
    status: "review",
    ...reviewLink(current, row.pending_id, row.deadline),
  };
}

export async function readCallbackAvailability(
  ctx: RequestAuthorization,
  db: Queryable,
  taskIds: readonly string[],
): Promise<Map<string, CallbackAvailability>> {
  const states = new Map<string, CallbackAvailability>();
  if (!taskIds.length) return states;
  for (const id of taskIds) states.set(id, { status: "unavailable" });
  const rows = await taskEvidence(ctx.actor.profileId, db, taskIds);
  if (!rows.length) return states;
  const current = await forecastAccess(ctx, db);
  for (const row of rows) states.set(row.task_id, forecast(current, ctx, row));
  return states;
}
