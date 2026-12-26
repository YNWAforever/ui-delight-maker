import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { evaluateAuthorization } from "@/lib/admin/policy";
import type { Capability } from "@/lib/admin/types";
import { AdminError } from "@/lib/admin/errors";
import { briefingDay } from "@/lib/sales-briefing";
import {
  salesCallFacts,
  salesCallInput,
  salesCallLogEnabled,
  type SalesCallInput,
  type SalesCallTargetKind,
} from "@/lib/sales-call-log";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { leadConfig } from "@/server/mcp/lead-draft-access.server";
import {
  allowedLead,
  displayRef,
  leadColumns,
  leadScope,
  ownedLeadLinks,
  visible,
  type LeadLinks,
} from "@/server/native-ops/briefing-access.server";
import { readRankedSalesActions } from "@/server/native-ops/briefing.server";
import { ownedQuotes } from "@/server/native-ops/handoff.server";
import { ownedExpiryCandidates } from "@/server/native-ops/sales-followups.server";
import {
  allowedTask,
  taskRelationshipColumns,
  taskRelationshipJoins,
  taskRelationshipScope,
  type TaskRelationships,
} from "@/server/native-ops/task-visibility.server";
import { touchEngagement } from "@/server/repositories/engagements";
import { createTask } from "@/server/repositories/tasks";
import {
  callbackHeld,
  callbackEndpointJoins,
  callbackNotHeld,
  lockContactHolds,
} from "./callback-holds.server";
import { previewKey, openPreview, sealPreview } from "./draft-preview.server";
import { draftAccess } from "./lead-draft.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";

const reviewScope = "sales.call_log";

type TaskLinks = {
  lead_id?: string;
  client_id?: string;
  contact_id?: string;
  account_id?: string;
  deal_id?: string;
};
type CallTarget =
  | { kind: "general"; id: null }
  | ({ kind: "lead" | "engagement" | "quote"; id: string; issuedVersion?: string } & TaskLinks);
type PreparedFacts = Omit<SalesCallInput, "action_reference">;
type PreparedCall = { facts: PreparedFacts; target: CallTarget };
type ReceiptResult = {
  receipt_id: string;
  call_id: string;
  task_id: string;
  task_title: string;
  task_due_date: string;
  outcome: PreparedFacts["outcome"];
  occurred_at: string;
  target_kind: SalesCallTargetKind;
  target_id: string | null;
};

function unavailable(): never {
  throw new AdminError("FORBIDDEN", "Sales call unavailable");
}

function mayLog(ctx: RequestAuthorization) {
  const config = leadConfig();
  return (
    salesCallLogEnabled() &&
    !!config &&
    config.owner === ctx.actor.profileId &&
    ctx.actor.role === "sales" &&
    ctx.actor.status === "active" &&
    ctx.session.profile.id === ctx.actor.profileId
  );
}

function allows(
  ctx: RequestAuthorization,
  capability: Capability,
  resourceType?: string,
  resourceId?: string,
) {
  return evaluateAuthorization({
    actor: ctx.actor,
    overrides: ctx.overrides,
    now: ctx.now,
    capability,
    target: {
      ...(resourceType && { resourceType }),
      ...(resourceId && { resourceId }),
      ownerProfileId: ctx.actor.profileId,
    },
  }).allowed;
}

async function resolveTarget(
  db: Queryable,
  ctx: RequestAuthorization,
  kind: SalesCallTargetKind,
  id: string | null,
  lock: boolean,
): Promise<CallTarget | null> {
  const owner = ctx.actor.profileId;
  if (!salesCallLogEnabled() || !allows(ctx, "tasks.create")) return null;
  if (kind === "general") return id === null ? { kind, id: null } : null;
  if (!id) return null;
  if (kind === "lead") {
    if (!allows(ctx, "leads.view", "lead", id) || !allows(ctx, "leads.update", "lead", id))
      return null;
    const row = await queryOne<LeadLinks & { id: string }>(
      `select l.id,${leadColumns} from leads l ${ownedLeadLinks}
       left join campaign_members m on m.id=l.campaign_member_id
       ${callbackEndpointJoins(lock)}
       where l.assigned_to=$1 and l.id=$2 and l.status not in ('won','lost')
         and ${leadScope} and not (${callbackHeld})
         and ${callbackNotHeld("l.campaign_member_id", "l.contact_email", "l.contact_phone")}
         and ${callbackNotHeld("l.campaign_member_id", "lc.email", "lc.whatsapp")}
         ${lock ? " for update of l" : ""}`,
      [owner, id],
      db,
    );
    return row && allowedLead(ctx, row, id) ? { kind, id, lead_id: id } : null;
  }
  if (kind === "engagement") {
    const clockPolicy = evaluateAuthorization({
      ...ctx,
      capability: "engagements.update",
      target: { resourceType: "engagement", resourceId: id, ownerProfileId: owner },
    });
    if (!clockPolicy.allowed && clockPolicy.reason !== "role_denied") return null;
    const row = await queryOne<{ id: string; client_id: string; account_id: string | null }>(
      `select e.id,e.client_id,c.account_id from engagements e
       join clients c on c.id=e.client_id and c.account_owner=e.owner
       where e.id=$1 and e.owner=$2 and e.status='active'
       and (c.account_id is null or exists(select 1 from accounts a where a.id=c.account_id and a.account_owner=$2))
       ${lock ? " for update of e,c" : ""}`,
      [id, owner],
      db,
    );
    return row &&
      visible(ctx, "engagement", id) &&
      visible(ctx, "client", row.client_id) &&
      (!row.account_id || visible(ctx, "account", row.account_id))
      ? {
          kind,
          id,
          client_id: row.client_id,
          ...(row.account_id ? { account_id: row.account_id } : {}),
        }
      : null;
  }
  if (kind === "quote") {
    if (!allows(ctx, "quotes.view", "quote", id)) return null;
    if (lock && !(await queryOne("select id from quotes where id=$1 for update", [id], db)))
      return null;
    const quotes = await ownedQuotes(ctx, undefined, db);
    const day = await ownerDay(db, owner);
    const candidate = (await ownedExpiryCandidates(ctx, day, db, quotes)).find(
      (entry) => entry.quote.id === id,
    );
    const row = candidate?.quote;
    if (
      !row ||
      !row.issued_version_id ||
      !["sent", "viewed"].includes(row.status) ||
      row.issue_stage === "reconcile" ||
      (row.guided && (row.issued_quote_id !== row.id || row.accepted_quote_id))
    )
      return null;
    if (row.lead_id && !(await resolveTarget(db, ctx, "lead", row.lead_id, lock))) return null;
    return {
      kind,
      id,
      issuedVersion: row.issued_version_id,
      ...(row.lead_id ? { lead_id: row.lead_id } : {}),
      ...(row.client_id ? { client_id: row.client_id } : {}),
      ...(row.contact_id ? { contact_id: row.contact_id } : {}),
      ...(row.account_id ? { account_id: row.account_id } : {}),
      ...(row.deal_id ? { deal_id: row.deal_id } : {}),
    };
  }
  return null;
}

function assertFacts(facts: PreparedFacts, now: string, today: string) {
  if (Date.parse(facts.occurred_at) > Date.parse(now) + 5 * 60_000)
    throw new AdminError("VALIDATION_FAILED", "Call time cannot be in the future");
  if (facts.next_due_date < today)
    throw new AdminError("VALIDATION_FAILED", "Choose today or a later follow-up date");
}

async function ownerDay(db: Queryable, owner: string) {
  const timezone = await queryOne<{ timezone: string | null; at: string }>(
    "select timezone,clock_timestamp() at from profiles where id=$1",
    [owner],
    db,
  );
  if (!timezone) return unavailable();
  const now = new Date(timezone.at).toISOString();
  return { now, ...briefingDay(now, timezone.timezone) };
}

function preview(
  ctx: RequestAuthorization,
  facts: PreparedFacts,
  target: CallTarget,
  day: Awaited<ReturnType<typeof ownerDay>>,
) {
  const targetLabel =
    target.kind === "general"
      ? "General note (no engagement clock changed)"
      : displayRef(ctx, target.kind === "quote" ? "Quotation" : target.kind, target.id);
  return {
    target_kind: target.kind,
    target_label: targetLabel,
    outcome: facts.outcome,
    summary: facts.summary,
    occurred_at: new Date(facts.occurred_at).toISOString(),
    next_task_title: facts.next_task_title,
    next_due_date: facts.next_due_date,
    today: day.date,
    timezone: day.zone,
  };
}

function sealingKey(access: Awaited<ReturnType<typeof draftAccess>>, id: string) {
  return previewKey(access.c.key, ["sales-call-v1", access.c.owner, access.binding, id]);
}

export async function prepareSalesCall(ctx: RequestAuthorization, raw: unknown) {
  const input = salesCallInput.parse(raw);
  if (!mayLog(ctx)) return unavailable();
  const { action_reference, ...facts } = input;
  facts.occurred_at = new Date(facts.occurred_at).toISOString();
  const owner = ctx.actor.profileId;
  return transaction(async (db) => {
    const access = await draftAccess(owner, db, "no key update");
    const fresh = access.auth;
    const day = await ownerDay(db, owner);
    let kind: SalesCallTargetKind = "general";
    let id: string | null = null;
    if (action_reference) {
      const { ranked, winners } = await readRankedSalesActions(fresh, day, db);
      const selected = ranked.find((row) => row.reference === action_reference);
      const work = selected?.call_log_target
        ? winners.get(selected.reference)?.sales_action?.work
        : undefined;
      if (!work || work.source !== selected?.call_log_target) return unavailable();
      kind = selected.call_log_target;
      id = work.id;
    }
    const target = await resolveTarget(db, fresh, kind, id, false);
    if (!target) return unavailable();
    assertFacts(facts, day.now, day.date);
    const details = preview(fresh, facts, target, day);
    const targetKey = kind + ":" + (id ?? "");
    const reviewLink = (row: { id: string; expires_at: Date | string }) => ({
      status: "awaiting_browser" as const,
      saved: false,
      review_id: row.id,
      review_url: access.c.origin + "/api/sales-call-review?id=" + row.id,
      expires_at: new Date(row.expires_at).toISOString(),
      preview: details,
    });
    const pending = await queryOne<{
      id: string;
      expires_at: string;
      sealed: string;
      live: boolean;
    }>(
      `select id,expires_at,sealed,expires_at>clock_timestamp() and consent_digest=$3 live
       from sales_call_reviews where owner_id=$1 and target_key=$2 and state='pending' for update`,
      [owner, targetKey, access.binding],
      db,
    );
    if (pending?.live) {
      const previous = openPreview(sealingKey(access, pending.id), pending.sealed);
      if (isDeepStrictEqual(previous, { facts, target })) return reviewLink(pending);
    }
    await db.query(
      `update sales_call_reviews set state='superseded',sealed=null
       where owner_id=$1 and target_key=$2 and state='pending'`,
      [owner, targetKey],
    );
    const reviewId = randomUUID();
    const row = await queryOne<{ id: string; expires_at: Date | string }>(
      `insert into sales_call_reviews(id,owner_id,target_key,consent_digest,sealed,expires_at)
       values($1,$2,$3,$4,$5,clock_timestamp()+interval '1 hour') returning id,expires_at`,
      [
        reviewId,
        owner,
        targetKey,
        access.binding,
        sealPreview(sealingKey(access, reviewId), { facts, target } satisfies PreparedCall),
      ],
      db,
    );
    if (!row) return unavailable();
    return reviewLink(row);
  });
}

function taskLinks(target: CallTarget): TaskLinks {
  if (target.kind === "general") return {};
  return {
    ...("lead_id" in target && target.lead_id ? { lead_id: target.lead_id } : {}),
    ...("client_id" in target && target.client_id ? { client_id: target.client_id } : {}),
    ...("contact_id" in target && target.contact_id ? { contact_id: target.contact_id } : {}),
    ...("account_id" in target && target.account_id ? { account_id: target.account_id } : {}),
    ...("deal_id" in target && target.deal_id ? { deal_id: target.deal_id } : {}),
  };
}

async function touchTarget(
  db: Queryable,
  owner: string,
  target: CallTarget,
  facts: PreparedFacts,
  occurredAt: string,
) {
  if (target.kind === "general" || target.kind === "quote") return;
  if (target.kind === "lead") {
    const updated = await queryOne<{ id: string }>(
      `update leads set qualification_data=jsonb_set(
         case when jsonb_typeof(qualification_data)='object' then qualification_data else '{}'::jsonb end,
         '{next_action}',to_jsonb($3::text),true)
       where id=$1 and assigned_to=$2 and status not in ('won','lost') returning id`,
      [target.id, owner, facts.next_task_title],
      db,
    );
    if (!updated) return unavailable();
    return;
  }
  if (["connected", "follow_up", "not_interested"].includes(facts.outcome))
    await touchEngagement(target.id, occurredAt, db);
}

export async function reviewSalesCall(
  owner: string,
  id: string,
  action?: "save" | "cancel" | "receipt",
) {
  return transaction(async (db) => {
    if (!salesCallLogEnabled()) return unavailable();
    const access = await draftAccess(owner, db, "no key update");
    const ctx = access.auth;
    if (!mayLog(ctx)) return unavailable();
    const row = await queryOne<{
      owner_id: string;
      sealed: string | null;
      state: string;
      receipt_id: string | null;
      expires_at: Date | string;
      live: boolean;
    }>(
      `select owner_id,sealed,state,receipt_id,expires_at,
         expires_at>clock_timestamp() live
       from sales_call_reviews where id=$1 and owner_id=$2 and consent_digest=$3
         and target_key is not null for update`,
      [id, owner, access.binding],
      db,
    );
    if (!row) return unavailable();
    if (row.state === "saved" && row.receipt_id)
      return { kind: "saved" as const, receipt: row.receipt_id };
    if (!row.live || row.state === "expired") return unavailable();
    if (action === "cancel") {
      if (row.state !== "pending") return unavailable();
      const cancelled = await queryOne<{ id: string }>(
        "update sales_call_reviews set state='cancelled',sealed=null where id=$1 and state='pending' returning id",
        [id],
        db,
      );
      return cancelled ? { kind: "cancelled" as const } : unavailable();
    }
    if (row.state !== "pending" || !row.sealed || action === "receipt") return unavailable();
    let saved: PreparedCall;
    try {
      saved = openPreview(sealingKey(access, id), row.sealed) as PreparedCall;
      if (!saved || !salesCallFacts.safeParse(saved.facts).success) return unavailable();
    } catch {
      return unavailable();
    }
    if (action === "save" && saved.target.kind !== "general") await lockContactHolds(db);
    const target = await resolveTarget(
      db,
      ctx,
      saved.target.kind,
      saved.target.id,
      action === "save",
    );
    if (!target || !isDeepStrictEqual(target, saved.target)) return unavailable();
    const day = await ownerDay(db, owner);
    const today = day.date;
    assertFacts(saved.facts, day.now, today);
    if (Date.parse(row.expires_at as string) <= Date.parse(day.now)) return unavailable();
    const shown = preview(ctx, saved.facts, target, day);
    if (!action) {
      return {
        kind: "preview" as const,
        ...shown,
        expires: new Date(row.expires_at).toISOString(),
      };
    }
    if (action !== "save") return unavailable();
    const fresh = await draftAccess(owner, db, "none");
    if (
      fresh.binding !== access.binding ||
      !mayLog(fresh.auth) ||
      !isDeepStrictEqual(await resolveTarget(db, fresh.auth, target.kind, target.id, false), target)
    )
      return unavailable();
    const ticket = await claimCommandReceipt<ReceiptResult>(db, {
      scope: reviewScope,
      actorId: owner,
      idempotencyKey: id,
      payload: {
        facts: saved.facts,
        target_key: saved.target.kind + ":" + (saved.target.id ?? owner),
      },
    });
    if (ticket.kind !== "new") return { kind: "saved" as const, receipt: ticket.result.receipt_id };
    const occurredAt = new Date(saved.facts.occurred_at).toISOString();
    await touchTarget(db, owner, target, saved.facts, occurredAt);
    const task = await createTask(
      {
        title: saved.facts.next_task_title,
        description: "Follow-up after a confirmed Sales call.",
        assigned_to: owner,
        due_date: saved.facts.next_due_date,
        priority: saved.facts.next_due_date <= today ? "high" : "medium",
        ...taskLinks(target),
      },
      db,
    );
    const call = await queryOne<{ id: string }>(
      `insert into sales_call_logs(review_id,actor_id,target_kind,target_id,outcome,summary,
         occurred_at,next_task_title,task_id,task_due_date,receipt_id)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
      [
        id,
        owner,
        target.kind,
        target.id,
        saved.facts.outcome,
        saved.facts.summary,
        occurredAt,
        saved.facts.next_task_title,
        task.id,
        saved.facts.next_due_date,
        ticket.id,
      ],
      db,
    );
    if (!call) return unavailable();
    if (target.kind !== "general") {
      await db.query(
        `insert into activity_logs(actor_type,actor_id,action,object_type,object_id,diff_data)
         values('user',$1,'recorded sales call',$2,$3,$4::jsonb)`,
        [
          owner,
          target.kind,
          target.id,
          JSON.stringify({ call_id: call.id, task_id: task.id, outcome: saved.facts.outcome }),
        ],
      );
    }
    const result: ReceiptResult = {
      receipt_id: ticket.id,
      call_id: call.id,
      task_id: task.id,
      task_title: task.title,
      task_due_date: saved.facts.next_due_date,
      outcome: saved.facts.outcome,
      occurred_at: occurredAt,
      target_kind: target.kind,
      target_id: target.id,
    };
    await completeCommandReceipt(db, ticket.id, result);
    const finished = await queryOne<{ id: string }>(
      `update sales_call_reviews set state='saved',sealed=null,receipt_id=$2
       where id=$1 and owner_id=$3 and state='pending' and expires_at>clock_timestamp() returning id`,
      [id, ticket.id, owner],
      db,
    );
    if (!finished) return unavailable();
    return { kind: "saved" as const, receipt: ticket.id };
  });
}

export async function getCallReceipt(owner: string, receipt: string) {
  return transaction(async (db) => {
    if (!salesCallLogEnabled()) return unavailable();
    const access = await draftAccess(owner, db, "none");
    const ctx = access.auth;
    if (!mayLog(ctx)) return unavailable();
    const row = await queryOne<ReceiptResult & TaskRelationships & { task_status: string }>(
      `select call.id call_id,call.task_id,call.next_task_title task_title,t.status task_status,
         call.task_due_date::text,call.outcome,call.occurred_at,call.target_kind,call.target_id,
         ${taskRelationshipColumns}
       from sales_call_logs call join tasks t on t.id=call.task_id
       ${taskRelationshipJoins}
       left join campaign_members m on m.id=l.campaign_member_id
       join sales_call_reviews r on r.id=call.review_id and r.owner_id=call.actor_id and r.receipt_id=call.receipt_id
       join command_receipts cr on cr.id=call.receipt_id
       where call.receipt_id=$2 and call.actor_id=$1 and cr.actor_id=$1
         and t.assigned_to=$1 and ${taskRelationshipScope}
         and r.target_key is not null
         and cr.scope=$3 and cr.idempotency_key=call.review_id::text
         and r.state='saved' and r.consent_digest=$4
         and (call.target_kind='general'
           or (call.target_kind='lead' and exists(select 1 from leads lead where lead.id=call.target_id and lead.assigned_to=$1))
           or (call.target_kind='engagement' and exists(select 1 from engagements e join clients c on c.id=e.client_id
             where e.id=call.target_id and e.owner=$1 and c.account_owner=$1))
           or (call.target_kind='quote' and exists(select 1 from quotes q where q.id=call.target_id and q.created_by=$1)))
         and cr.result->>'task_id'=call.task_id::text and cr.result->>'call_id'=call.id::text`,
      [owner, receipt, reviewScope, access.binding],
      db,
    );
    if (
      !row ||
      !allowedTask(ctx, row, row.task_id) ||
      (row.target_kind !== "general" &&
        (!row.target_id || !visible(ctx, row.target_kind, row.target_id)))
    )
      return unavailable();
    return {
      status: "saved" as const,
      receipt,
      call_id: row.call_id,
      task_id: row.task_id,
      task_title: row.task_title,
      task_status: row.task_status,
      task_due_date: row.task_due_date,
      outcome: row.outcome,
      occurred_at: new Date(row.occurred_at).toISOString(),
      target_kind: row.target_kind,
      target_label:
        row.target_kind === "general" || !row.target_id
          ? "General note"
          : displayRef(ctx, row.target_kind, row.target_id),
    };
  });
}
