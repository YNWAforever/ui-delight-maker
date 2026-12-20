import { randomUUID } from "node:crypto";
import {
  reviewPreparation,
  checkPendingReview,
  cleanExpiredReviews,
  reviewLink,
  reviewStopped,
} from "./review-guard.server";
import { clientSessionStepKey } from "@/server/native-ops/client-session-continuation.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import { readCampaignOperations } from "./campaign-operations.server";
import { z } from "zod";
import { transaction, queryOne, query, type Queryable } from "@/server/db/neon.server";
import { previewKey, sealPreview, openPreview } from "./draft-preview.server";
import { operationsAccess, pickCampaign, operationsInput } from "./campaign-operations.server";
import { campaignPlan } from "@/server/native-ops/campaign.server";
import { purpose } from "@/lib/campaign-audience";
import {
  draftSchema,
  previewAudience,
  saveOutreachInTransaction,
} from "./campaign-outreach.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { requirePilotCampaign, unavailable } from "@/server/repositories/campaign-sessions";
import { lockContactHolds } from "./callback-holds.server";

const scope = "campaign.message.draft";
export const messageInput = operationsInput.omit({ page: true }).extend({
  purpose,
  email_subject: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\r\n]+$/),
  email_body: z.string().trim().min(1).max(5000),
  whatsapp_body: z.string().trim().min(1).max(1600),
  call_to_action: z.string().trim().min(1).max(500),
  timing: z.string().trim().min(1).max(80),
});
type Access = Awaited<ReturnType<typeof operationsAccess>>;
type Message = z.infer<typeof messageInput>;
type Copy = z.infer<typeof draftSchema>;
const sealedSchema = z.strictObject({
  copy: draftSchema,
  campaign: z.string(),
  session: z.string().nullable(),
  time: z.string().nullable(),
  report: z.int().nullable(),
});
const key = (a: Access, id: string) =>
  previewKey(a.c.key, ["campaign-messages-v1", a.c.owner, a.c.client, a.binding, id]);
async function check(
  a: Access,
  db: Queryable,
  campaignId: string,
  sessionId: string | null,
  why: Message["purpose"],
  lock = true,
) {
  const choice = await pickCampaign(a, db, {
    campaign_id: campaignId,
    session_id: sessionId ?? undefined,
  });
  if (choice.choose || (choice.session?.id ?? null) !== sessionId) return unavailable();
  const s = choice.session;
  // pickCampaign already checks the current prepare grant. The browser also
  // locks and rechecks it before making any change.
  if (lock) await requirePilotCampaign(a.auth, campaignId, db, "prepare");
  if (s) {
    if (
      await queryOne(
        `select 1 from import_sessions where campaign_id=$1 and source_namespace=any($2::text[]) and state in ('running','paused') limit 1`,
        [campaignId, ["webinar:" + s.id + ":registration", "webinar:" + s.id + ":attendance"]],
        db,
      )
    )
      return unavailable();
  }
  const plan = await campaignPlan(a.auth, { campaignId, sessionId: sessionId ?? undefined }, db);
  if (!plan.steps.some((step) => step.purpose === why)) return unavailable();
  const audience = {
    campaignId,
    sessionId: sessionId ?? undefined,
    purpose: why,
    channels: ["email", "whatsapp"] as ("email" | "whatsapp")[],
  };
  const { summary, version } = await previewAudience(a.auth, audience, db);
  return {
    campaign: plan.name,
    session: plan.session,
    time: plan.timing,
    report: s?.report_version ?? null,
    audience,
    summary,
    version,
    timezone: s?.timezone ?? "Asia/Hong_Kong",
  };
}
async function messagePreparationStep(
  db: Queryable,
  a: Access,
  campaign: string,
  session: string | null,
  why: Message["purpose"],
) {
  const selector = { campaign_id: campaign, ...(session && { session_id: session }) };
  const ops = await readCampaignOperations(a, db, selector);
  if ("choose" in ops || !ops.steps.some((candidate) => candidate.purpose === why)) return null;
  const p = ops.participation;
  const counts = p
    ? `${p.registered} registered, ${p.cancelled} cancelled, ${p.attendedRegistered} attended, ${p.walkIns} walk-ins${p.noShow === null ? "" : ", " + p.noShow + " no-shows"}.`
    : "Campaign outreach";
  // The reader prioritizes a valid pending link over a new invitation or
  // callback. A null invitation only permits that exact pinned link.
  if (ops.steps[0].purpose !== why || ops.callbacks.length) return { step: null, counts };
  const latest = await queryOne<{ version: number }>(
    "select version from campaign_outreach_drafts where campaign_id=$1 order by version desc limit 1",
    [campaign],
    db,
  );
  const owner = a.c.owner;
  const { email, whatsapp } = ops.steps[0].eligible;
  const step = clientSessionStepKey(
    owner,
    refFor(owner, "client-session:campaign:" + (session ? "session:" + session : campaign)),
    {
      owner: "You",
      due: null,
      action: "prepare_campaign_messages",
      label: "Review " + why + " wording and timing.",
      expectation: { version: (latest?.version ?? 0) + 1 },
      reason: counts + " Eligible for email " + email + ", WhatsApp " + whatsapp + ".",
      call: { name: "prepare_campaign_messages", arguments: { ...selector, purpose: why } },
    },
  );
  return { step, counts };
}

export const prepareMessages = reviewPreparation(async (owner: string, raw: Message, request) => {
  const m = messageInput.parse(raw);
  const attempt = () =>
    transaction(async (db) => {
      await db.query("set transaction isolation level repeatable read");
      const a = await operationsAccess(owner, db);
      const selected = await pickCampaign(a, db, {
        campaign_id: m.campaign_id,
        session_id: m.session_id,
        campaign_name: m.campaign_name,
        session: m.session,
      });
      if (selected.choose) return request ? reviewStopped() : selected;
      const campaignId = selected.campaign.id,
        sid = selected.session?.id ?? null;
      const v = await check(a, db, campaignId, sid, m.purpose);
      const id = randomUUID(),
        copy = draftSchema.parse({
          id,
          audience: v.audience,
          version: v.version,
          subject: m.email_subject,
          emailBody: m.email_body,
          whatsappBody: m.whatsapp_body,
          cta: m.call_to_action,
          reminder: m.timing,
          timezone: v.timezone,
        });
      const snapshot = {
        copy,
        campaign: v.campaign,
        session: v.session,
        time: v.time,
        report: v.report,
      };
      const response = (id: string, expires: Date) => ({
        ...reviewLink(a.c.origin, "/api/campaign-message-review", id, expires),
        sent: false,
        scheduled: false,
        campaign: v.campaign,
        session: v.session,
        purpose: m.purpose,
        timezone: v.timezone,
        eligibility: v.summary,
        message:
          "Share the exact Review campaign messages link. Only the salesperson may save the drafts. Zero eligible means no eligible recipients. Drafts never send or schedule.",
      });
      if (request) {
        if (process.env.CLIENTOPS_CAMPAIGN_MESSAGE_REVIEWS !== "true") return reviewStopped();
        // The campaign lock does not cover the nullable grant join. Under
        // repeatable read a changed grant now forces a fresh snapshot (40001).
        const grant = await queryOne(
          "select 1 from campaign_pilot_access where profile_id=$1 and can_prepare and expires_at>clock_timestamp() for share",
          [owner],
          db,
        );
        if (!grant) return unavailable();
        const step = await messagePreparationStep(db, a, campaignId, sid, m.purpose);
        if (!step) return reviewStopped();
        const pending = await checkPendingReview(
          db,
          a,
          request,
          {
            parentKind: "campaign",
            parentId: campaignId,
            sessionId: sid ?? undefined,
            purposeKey: m.purpose,
            ...step,
          },
          (id) => key(a, id),
          (id) => ({ ...snapshot, copy: { ...copy, id } }),
        );
        if (pending)
          return pending.status === "reuse" ? response(pending.id, pending.expires_at) : pending;
      }
      await cleanExpiredReviews(db, "campaign", owner);
      await db.query(
        "update campaign_message_reviews set state='superseded',sealed=null where owner_id=$1 and campaign_id=$2 and session_id is not distinct from $3::uuid and purpose=$4 and state='pending'",
        [owner, campaignId, sid, m.purpose],
      );
      const r = await queryOne<{ expires_at: Date }>(
        `insert into campaign_message_reviews(id,owner_id,campaign_id,session_id,purpose,client_digest,consent_digest,sealed,expires_at,created_at)
    values($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+interval '60 minutes',$9) returning expires_at`,
        [
          id,
          owner,
          campaignId,
          sid,
          m.purpose,
          a.c.client,
          a.binding,
          sealPreview(key(a, id), snapshot),
          new Date(),
        ],
        db,
      );
      if (!r) return unavailable();
      return response(id, r.expires_at);
    });
  // REPEATABLE READ can predate the owner lock. A concurrent insert into
  // an empty slot is invisible until we restart the rolled-back transaction.
  try {
    return await attempt();
  } catch (error) {
    const failure = error as { code?: string; constraint?: string };
    if (
      request &&
      (failure?.code === "40001" ||
        (failure?.code === "23505" && failure.constraint === "campaign_message_pending"))
    )
      return attempt();
    throw error;
  }
});
type Result = {
  copy?: Copy;
  campaign?: string;
  session?: string | null;
  time?: string | null;
  summary?: Awaited<ReturnType<typeof previewAudience>>["summary"];
  expires?: number;
  receipt?: string;
  version?: number;
  cancelled?: boolean;
};
const savedFrom = `from campaign_message_reviews r join campaign_outreach_drafts d on d.id=r.draft_id and d.owner_id=r.owner_id and d.campaign_id=r.campaign_id
 join command_receipts cr on cr.id=r.receipt_id and cr.actor_id=r.owner_id and cr.scope='campaign.message.draft' and cr.idempotency_key=r.id::text and cr.result->>'id'=d.id::text and cr.result->>'version'=d.version::text
 where r.owner_id=$1 and r.client_digest=$2 and r.consent_digest=$3 and r.state='saved'`;
type MessageReview = {
  campaign_id: string;
  session_id: string | null;
  purpose: Message["purpose"];
  sealed: string | null;
  expires_at: string;
};

async function currentPreview(
  a: Access,
  db: Queryable,
  id: string,
  r: MessageReview,
  lock: boolean,
) {
  if (!r.sealed) return unavailable();
  const snap = sealedSchema.parse(openPreview(key(a, id), r.sealed));
  const { copy } = snap;
  const v = await check(a, db, r.campaign_id, r.session_id, r.purpose, lock);
  if (
    copy.id !== id ||
    copy.audience.campaignId !== r.campaign_id ||
    (copy.audience.sessionId ?? null) !== r.session_id ||
    copy.audience.purpose !== r.purpose ||
    copy.version !== v.version ||
    snap.report !== v.report ||
    v.time !== snap.time ||
    v.timezone !== copy.timezone ||
    snap.session !== v.session ||
    snap.campaign !== v.campaign
  )
    return unavailable();
  return { ...snap, summary: v.summary, expires: new Date(r.expires_at).getTime() };
}

export async function currentMessageReview(
  a: Access,
  db: Queryable,
  campaign: string,
  session: string | null,
) {
  const rows = await query<
    MessageReview & { id: string; client_digest: string; consent_digest: string }
  >(
    `select id,campaign_id,session_id,purpose,sealed,expires_at,client_digest,consent_digest from campaign_message_reviews
     where owner_id=$1 and campaign_id=$2 and session_id is not distinct from $3::uuid
     and state='pending' and expires_at>clock_timestamp()`,
    [a.c.owner, campaign, session],
    db,
  );
  if (!rows.length) return null;
  const [row] = rows;
  if (rows.length !== 1 || row.client_digest !== a.c.client || row.consent_digest !== a.binding)
    return unavailable();
  await currentPreview(a, db, row.id, row, false);
  return {
    id: row.id,
    purpose: row.purpose,
    expires_at: new Date(row.expires_at).toISOString(),
    url: a.c.origin + "/api/campaign-message-review?id=" + row.id,
  };
}

export async function savedMessageReview(
  a: Access,
  db: Queryable,
  id: string,
  campaign: string,
  session: string | null,
) {
  const row = await queryOne<{
    version: number;
    content: unknown;
    receipt: string;
    purpose: string;
  }>(
    `select d.version,d.content,cr.id receipt,r.purpose ${savedFrom}
     and r.id=$4 and d.id=r.id and r.campaign_id=$5 and r.session_id is not distinct from $6::uuid`,
    [a.c.owner, a.c.client, a.binding, id, campaign, session],
    db,
  );
  if (!row) return null;
  const parsed = draftSchema.safeParse(row.content);
  if (!parsed.success) return null;
  const { audience } = parsed.data;
  return parsed.data.id === id &&
    audience.campaignId === campaign &&
    (audience.sessionId ?? null) === session &&
    audience.purpose === row.purpose
    ? { receipt: row.receipt, version: row.version, purpose: row.purpose }
    : null;
}

export async function reviewMessages(
  owner: string,
  id: string,
  action?: "save" | "cancel" | "receipt",
): Promise<Result> {
  return transaction(async (db) => {
    const a = await operationsAccess(owner, db);
    if (action === "save") await lockContactHolds(db);
    const r = await queryOne<{
      campaign_id: string;
      session_id: string | null;
      purpose: Message["purpose"];
      state: string;
      sealed: string | null;
      expires_at: string;
    }>(
      `select campaign_id,session_id,purpose,state,sealed,expires_at from campaign_message_reviews
    where id=$1 and owner_id=$2 and client_digest=$3 and consent_digest=$4 and (state='saved' or (state='pending' and expires_at>clock_timestamp())) for update`,
      [id, owner, a.c.client, a.binding],
      db,
    );
    if (!r) return unavailable();
    if (r.state === "saved") {
      const choice = await pickCampaign(a, db, {
        campaign_id: r.campaign_id,
        session_id: r.session_id ?? undefined,
      });
      if (choice.choose || (choice.session?.id ?? null) !== r.session_id) return unavailable();
      const old = await queryOne<{ receipt: string; version: number }>(
        `select cr.id receipt,d.version ${savedFrom} and r.id=$4`,
        [owner, a.c.client, a.binding, id],
        db,
      );
      return old ?? unavailable();
    }
    if (!r.sealed || action === "receipt") return unavailable();
    if (action === "cancel") {
      await db.query(
        "update campaign_message_reviews set state='cancelled',sealed=null where id=$1 and state='pending'",
        [id],
      );
      return { cancelled: true };
    }
    const snap = await currentPreview(a, db, id, r, true);
    const { copy } = snap;
    if (!action) return snap;
    if (action !== "save") return unavailable();
    const ticket = await claimCommandReceipt(db, {
      scope,
      actorId: owner,
      idempotencyKey: id,
      payload: copy,
    });
    if (ticket.kind !== "new") return unavailable();
    const { version } = await saveOutreachInTransaction(a.auth, copy, db);
    await completeCommandReceipt(db, ticket.id, { id, version });
    if (
      !(await queryOne(
        `update campaign_message_reviews set state='saved',sealed=null,draft_id=$1,receipt_id=$2 where id=$1 and owner_id=$3 and state='pending' and expires_at>clock_timestamp() returning id`,
        [id, ticket.id, owner],
        db,
      ))
    )
      return unavailable();
    return { receipt: ticket.id, version };
  });
}
export async function listMessages(owner: string, input: z.infer<typeof operationsInput>) {
  return transaction(async (db) => {
    const a = await operationsAccess(owner, db);
    const target = await pickCampaign(a, db, input);
    if (target.choose) return target;
    const rows = await query<{ version: number; content: unknown; receipt: string }>(
      `select d.version,d.content,cr.id receipt ${savedFrom}
    and r.campaign_id=$4 and r.session_id is not distinct from $5::uuid order by d.version desc limit 5`,
      [owner, a.c.client, a.binding, target.campaign.id, target.session?.id ?? null],
      db,
    );
    return {
      status: "ready",
      items: rows.map((r) => {
        const c = draftSchema.parse(r.content);
        return {
          purpose: c.audience.purpose,
          version: r.version,
          email_subject: c.subject,
          email_body: c.emailBody,
          whatsapp_body: c.whatsappBody,
          call_to_action: c.cta,
          timing: c.reminder,
          timezone: c.timezone,
          receipt: r.receipt,
        };
      }),
    };
  });
}
