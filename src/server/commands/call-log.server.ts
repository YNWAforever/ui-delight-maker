import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { AdminError } from "@/lib/admin/errors";
import { getBusinessDateKey } from "@/lib/business-date";
import type { Profile } from "@/lib/types";
import {
  loadAuthorizationForProfile,
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { leadConfig, leadConsent } from "@/server/mcp/lead-draft-access.server";
import { createTask } from "@/server/repositories/tasks";
import { createTouchpoint } from "@/server/repositories/touchpoints";
import { lockContactHolds } from "./callback-holds.server";
import { openPreview, previewKey, sealPreview } from "./draft-preview.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { reviewLink } from "./review-guard.server";
import { denied } from "./sales-brief.server";

export type SalesCallInput = {
  engagementId?: string;
  leadId?: string;
  note: string;
  outcome?: string;
  occurredAt?: string;
  nextDate: string;
  idempotencyKey: string;
};

export type SalesCallReceipt = {
  receiptId: string;
  taskId: string;
  touchpointId: string | null;
  activityId: string | null;
  engagementId: string | null;
  leadId: string | null;
  actorId: string;
  nextDate: string;
  occurredAt: string;
};

type CallFields = {
  engagementId: string | null;
  leadId: string | null;
  note: string;
  outcome: string;
  occurredAt: string | null;
  nextDate: string;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const followUpDate = z.iso.date();

function callFields(input: Omit<SalesCallInput, "idempotencyKey">): CallFields {
  const engagementId = input.engagementId?.trim() || null;
  const leadId = input.leadId?.trim() || null;
  if (
    Boolean(engagementId) === Boolean(leadId) ||
    (engagementId && !uuid.test(engagementId)) ||
    (leadId && !uuid.test(leadId))
  ) {
    throw new AdminError("VALIDATION_FAILED", "Choose one engagement or one lead");
  }
  const note = input.note.trim();
  const outcome = input.outcome?.trim();
  if (
    note.length < 3 ||
    note.length > 500 ||
    (outcome !== undefined && (outcome.length < 3 || outcome.length > 200))
  ) {
    throw new AdminError("VALIDATION_FAILED", "Record what was said on the call");
  }
  if (!followUpDate.safeParse(input.nextDate).success) {
    throw new AdminError("VALIDATION_FAILED", "Choose the next follow-up date");
  }
  let occurredAt: string | null = null;
  if (input.occurredAt) {
    const occurred = new Date(input.occurredAt);
    if (!Number.isFinite(occurred.getTime()) || occurred.getTime() > Date.now()) {
      throw new AdminError("VALIDATION_FAILED", "Record when the call happened");
    }
    occurredAt = occurred.toISOString();
  }
  if (occurredAt && input.nextDate < getBusinessDateKey(new Date(occurredAt))) {
    throw new AdminError("VALIDATION_FAILED", "Choose a follow-up date on or after the call");
  }
  return {
    engagementId,
    leadId,
    note,
    outcome: outcome ?? note,
    occurredAt,
    nextDate: input.nextDate,
  };
}

async function contactHeld(
  db: Queryable,
  memberId: string | null,
  email: string | null,
  phone: string | null,
) {
  const held = await queryOne<{ held: boolean }>(
    `select exists(
      select 1 from callback_contact_holds h
      where h.released_at is null and (
        ($1::uuid is not null and h.channel='member' and h.member_id=$1)
        or ($2::text is not null and h.channel='email' and h.endpoint_digest=encode(sha256(convert_to(campaign_endpoint('email',$2),'UTF8')),'hex'))
        or ($3::text is not null and h.channel='whatsapp' and h.endpoint_digest=encode(sha256(convert_to(campaign_endpoint('whatsapp',$3),'UTF8')),'hex'))
      )
    ) as held`,
    [memberId, email, phone],
    db,
  );
  return Boolean(held?.held);
}

async function callSubject(
  db: Queryable,
  auth: RequestAuthorization,
  fields: CallFields,
  lock = false,
) {
  if (lock) await lockContactHolds(db);
  if (fields.engagementId) {
    const engagement = await queryOne<{
      id: string;
      client_id: string;
      owner: string;
      client_owner: string | null;
      name: string;
    }>(
      `select e.id,e.client_id,e.owner,c.account_owner as client_owner,c.company_name || ' · ' || p.name as name from engagements e
         join clients c on c.id=e.client_id
         join products p on p.id=e.product_id
         where e.id=$1 and e.status='active'${lock ? " for update of e" : ""}`,
      [fields.engagementId],
      db,
    );
    if (!engagement || engagement.owner !== auth.actor.profileId) {
      throw new AdminError("FORBIDDEN", "Call logging is limited to your engagement");
    }
    requireResolvedCapability(auth, "engagements.view", {
      resourceType: "engagement",
      resourceId: engagement.id,
      ownerProfileId: engagement.owner,
    });
    requireResolvedCapability(auth, "accounts.view", {
      resourceType: "client",
      resourceId: engagement.client_id,
      ownerProfileId: engagement.client_owner ?? undefined,
    });
    requireResolvedCapability(auth, "tasks.create", {
      resourceType: "engagement",
      resourceId: engagement.id,
      ownerProfileId: engagement.owner,
    });
    const contact = await queryOne<{ email: string | null; phone: string | null }>(
      `select email,phone from client_contacts where client_id=$1
         order by is_primary desc,created_at,id limit 1${lock ? " for share" : ""}`,
      [engagement.client_id],
      db,
    );
    if (await contactHeld(db, null, contact?.email ?? null, contact?.phone ?? null)) {
      throw new AdminError("FORBIDDEN", "This contact is on hold");
    }
    return { clientId: engagement.client_id, name: engagement.name };
  } else {
    const lead = await queryOne<{
      id: string;
      assigned_to: string | null;
      campaign_member_id: string | null;
      contact_email: string | null;
      contact_phone: string | null;
      status: string;
      company_name: string;
    }>(
      `select id,assigned_to,campaign_member_id,contact_email,contact_phone,status,company_name
         from leads where id=$1${lock ? " for update" : ""}`,
      [fields.leadId],
      db,
    );
    if (
      !lead ||
      lead.assigned_to !== auth.actor.profileId ||
      lead.status === "won" ||
      lead.status === "lost"
    ) {
      throw new AdminError("FORBIDDEN", "Call logging is limited to your lead");
    }
    requireResolvedCapability(auth, "leads.view", {
      resourceType: "lead",
      resourceId: lead.id,
      ownerProfileId: lead.assigned_to,
    });
    requireResolvedCapability(auth, "tasks.create", {
      resourceType: "lead",
      resourceId: lead.id,
      ownerProfileId: lead.assigned_to,
    });
    if (await contactHeld(db, lead.campaign_member_id, lead.contact_email, lead.contact_phone)) {
      throw new AdminError("FORBIDDEN", "This contact is on hold");
    }
    return { clientId: null, name: lead.company_name };
  }
}

async function saveCall(
  db: Queryable,
  auth: RequestAuthorization,
  fields: CallFields,
  idempotencyKey: string,
  clientId: string | null,
) {
  const claim = await claimCommandReceipt<SalesCallReceipt>(db, {
    scope: "sales.call",
    actorId: auth.actor.profileId,
    idempotencyKey,
    payload: fields,
  });
  if (claim.kind === "replay") return claim.result;

  const occurredAt = fields.occurredAt ?? new Date().toISOString();
  if (fields.nextDate < getBusinessDateKey(new Date(occurredAt))) {
    throw new AdminError("VALIDATION_FAILED", "Choose a follow-up date on or after the call");
  }
  let touchpointId: string | null = null;
  let activityId: string | null = null;
  if (fields.engagementId && clientId) {
    const touchpoint = await createTouchpoint(
      {
        client_id: clientId,
        engagement_id: fields.engagementId,
        type: "call",
        notes: fields.outcome === fields.note ? fields.note : `${fields.outcome}\n${fields.note}`,
        occurred_at: occurredAt,
        logged_by: auth.actor.profileId,
      },
      db,
    );
    touchpointId = touchpoint.id;
  } else {
    const activity = await queryOne<{ id: string }>(
      `insert into activity_logs(actor_type,actor_id,action,object_type,object_id,diff_data)
         values ('user',$1,'logged call','lead',$2,$3::jsonb) returning id`,
      [
        auth.actor.profileId,
        fields.leadId,
        JSON.stringify({ outcome: fields.outcome, note: fields.note, occurred_at: occurredAt }),
      ],
      db,
    );
    if (!activity) throw new AdminError("CONFLICT", "Call was not saved");
    activityId = activity.id;
  }

  const task = await createTask(
    {
      title: "Follow up after call",
      assigned_to: auth.actor.profileId,
      client_id: clientId,
      lead_id: fields.leadId,
      due_date: fields.nextDate,
    },
    db,
  );
  const result: SalesCallReceipt = {
    receiptId: claim.id,
    taskId: task.id,
    touchpointId,
    activityId,
    engagementId: fields.engagementId,
    leadId: fields.leadId,
    actorId: auth.actor.profileId,
    nextDate: fields.nextDate,
    occurredAt,
  };
  await completeCommandReceipt(db, claim.id, result);
  return result;
}

export function confirmSalesCall(auth: RequestAuthorization, input: SalesCallInput) {
  const fields = callFields(input);
  return transaction(async (db) => {
    const current = await callOwnerAuthorization(auth.actor.profileId, db);
    const { clientId } = await callSubject(db, current, fields, true);
    return saveCall(db, current, fields, input.idempotencyKey, clientId);
  });
}

export async function readSalesCallReceipt(auth: RequestAuthorization, receiptId: string) {
  const receipt = await queryOne<{ actor_id: string; result: SalesCallReceipt | null }>(
    "select actor_id,result from command_receipts where id=$1 and scope='sales.call'",
    [receiptId],
  );
  if (!receipt?.result || receipt.actor_id !== auth.actor.profileId) {
    throw new AdminError("FORBIDDEN", "Call receipt is unavailable");
  }
  return receipt.result;
}

async function callOwnerAuthorization(owner: string, db: Queryable, serialize = false) {
  const profile = await queryOne<Profile>(
    `select * from profiles where id=$1 and role='sales' and status='active' for ${serialize ? "update" : "share"}`,
    [owner],
    db,
  );
  if (!profile) return denied();
  return loadAuthorizationForProfile(profile, db);
}

async function callAccess(owner: string, db: Queryable) {
  const config = leadConfig();
  if (!config || config.owner !== owner) return denied();
  const binding = await leadConsent(owner, db);
  const auth = await callOwnerAuthorization(owner, db, true);
  return { config, binding, auth };
}

function subjectDigest(fields: Pick<CallFields, "engagementId" | "leadId">) {
  return createHash("sha256")
    .update(fields.engagementId ? `engagement:${fields.engagementId}` : `lead:${fields.leadId}`)
    .digest("hex");
}

export async function prepareCallLog(owner: string, input: Omit<SalesCallInput, "idempotencyKey">) {
  const fields = callFields(input);
  return transaction(async (db) => {
    const { config, binding, auth } = await callAccess(owner, db);
    await callSubject(db, auth, fields);
    await db.query(
      `delete from sales_call_reviews where owner_id=$1 and target_key is null
         and state='pending' and expires_at<=clock_timestamp()`,
      [owner],
    );
    const digest = subjectDigest(fields);
    const reviewSecret = (reviewId: string) =>
      previewKey(config.key, ["call-log-v1", owner, binding, reviewId]);
    const response = (reviewId: string, expiresAt: Date) => ({
      ...reviewLink(config.origin, "/api/call-log-review", reviewId, expiresAt),
      message:
        "Show the exact review_url as a clickable Review call link. Only the signed-in salesperson can confirm the call and next task. Do not open or submit the link. No message is sent.",
    });
    const pending = await queryOne<{ id: string; sealed: string; expires_at: Date }>(
      `select id,sealed,expires_at from sales_call_reviews
       where owner_id=$1 and subject_digest=$2 and client_digest=$3 and consent_digest=$4 and state='pending'
         and expires_at>clock_timestamp()`,
      [owner, digest, config.client, binding],
      db,
    );
    if (
      pending &&
      isDeepStrictEqual(openPreview(reviewSecret(pending.id), pending.sealed), fields)
    ) {
      return response(pending.id, pending.expires_at);
    }
    await db.query(
      "update sales_call_reviews set state='superseded',sealed=null where owner_id=$1 and subject_digest=$2 and state='pending'",
      [owner, digest],
    );
    const id = randomUUID();
    const row = await queryOne<{ expires_at: Date }>(
      `insert into sales_call_reviews(id,owner_id,client_digest,consent_digest,subject_digest,sealed,expires_at)
       values ($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '60 minutes') returning expires_at`,
      [id, owner, config.client, binding, digest, sealPreview(reviewSecret(id), fields)],
      db,
    );
    if (!row) return denied();
    return response(id, row.expires_at);
  });
}

export async function reviewCallLog(
  owner: string,
  id: string,
  action?: "save" | "cancel" | "receipt",
) {
  return transaction(async (db) => {
    const { config, binding, auth } = await callAccess(owner, db);
    const review = await queryOne<{
      sealed: string | null;
      state: string;
      expires_at: string;
      receipt_id: string | null;
    }>(
      `select sealed,state,expires_at,receipt_id from sales_call_reviews
       where id=$1 and owner_id=$2 and client_digest=$3 and consent_digest=$4
         and (state='saved' or (state='pending' and expires_at>clock_timestamp()))
       for update`,
      [id, owner, config.client, binding],
      db,
    );
    if (!review) return denied();
    if (review.state === "saved" && review.receipt_id) {
      const receipt = await queryOne<{ result: SalesCallReceipt }>(
        `select result from command_receipts
         where id=$1 and actor_id=$2 and scope='sales.call' and idempotency_key=$3`,
        [review.receipt_id, owner, id],
        db,
      );
      if (!receipt?.result) return denied();
      return { kind: "saved" as const, receipt: receipt.result };
    }
    if (!review.sealed || action === "receipt") return denied();
    if (action === "cancel") {
      await db.query(
        "update sales_call_reviews set state='cancelled',sealed=null where id=$1 and owner_id=$2 and state='pending'",
        [id, owner],
      );
      return { kind: "cancelled" as const };
    }
    const fields = openPreview(
      previewKey(config.key, ["call-log-v1", owner, binding, id]),
      review.sealed,
    ) as CallFields;
    const { clientId, name } = await callSubject(db, auth, fields, action === "save");
    if (!action)
      return {
        kind: "preview" as const,
        fields,
        name,
        expires: new Date(review.expires_at).getTime(),
      };
    const saved = await saveCall(db, auth, fields, id, clientId);
    const finalized = await queryOne<{ id: string }>(
      `update sales_call_reviews set state='saved',sealed=null,receipt_id=$3
       where id=$1 and owner_id=$2 and state='pending'
       returning id`,
      [id, owner, saved.receiptId],
      db,
    );
    if (!finalized) return denied();
    return { kind: "saved" as const, receipt: saved };
  });
}
