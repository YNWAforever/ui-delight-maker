import { browserSaveKey, browserDigest } from "@/server/mcp/callback-browser-mode.server";
import { randomBytes, randomUUID } from "node:crypto";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import { transaction, queryOne, type Queryable } from "@/server/db/neon.server";
import type { Profile } from "@/lib/types";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import {
  currentGrant,
  browserConsent,
  canSave,
  testReader,
  digest,
  type ReviewChannel,
  type CallbackGrant,
} from "@/server/mcp/callback-oauth.server";
import { callbackCode } from "@/server/native-ops/callback-code.server";
import { readCallback, type CallbackTarget } from "@/server/native-ops/callback-preview.server";
import { canUseWorkforce } from "@/server/native-ops/workforce.server";
import { visible } from "@/server/native-ops/briefing-access.server";
import { distinguishableConsultationPerson } from "@/server/native-ops/consultation-person.server";
import { saveOneCallback } from "./campaign-callbacks.server";
import { lockContactHolds } from "./callback-holds.server";
import { unavailable } from "@/server/repositories/campaign-sessions";

type Selection = { reference: string; due_date: string };
type Row = {
  id: string;
  selection_ref: string;
  campaign_id: string;
  session_id: string;
  member_id: string;
  due_date: string;
  preview_digest: string;
  state: string;
  receipt_id: string | null;
};

async function reauthorize(db: Queryable, ctx: McpToolContext) {
  const grant: CallbackGrant | null =
    currentGrant(ctx) ??
    (testReader(ctx) && ctx.credential.kind === "oauth" && ctx.credential.clientId
      ? {
          clientId: ctx.credential.clientId,
          owner: ctx.session.profile.id,
          expiresAt: Math.floor(Date.now() / 1000) + 600,
          resource: "rehearsal",
          binding: digest("test:" + ctx.credential.clientId),
          check: async () => testReader(ctx),
        }
      : null);
  if (!grant || !(await grant.check(db))) return unavailable();
  // Serialize this pilot salesperson's card lifecycle and re-read permissions on this connection.
  const p = await queryOne<Profile>(
    "select * from profiles where id=$1 and status='active' and role='sales' for update",
    [grant.owner],
    db,
  );
  if (!p) return unavailable();
  const authorization = await loadAuthorizationForProfile(p, db);
  const now = { ...ctx, authorization, session: authorization.session };
  if (!currentGrant(now) && !testReader(now)) return unavailable();
  return { grant, authorization };
}
async function evidence(db: Queryable, auth: McpToolContext["authorization"], input: Selection) {
  const targets: CallbackTarget[] = [];
  const checked = await readCallback(auth, input, db, (row) => targets.push(row));
  if (
    checked.status !== "preview" ||
    targets.length !== 1 ||
    checked.due_date !== input.due_date ||
    checked.request.reference !== input.reference
  )
    return unavailable();
  const { code, campaign, session, session_date } = checked.request;
  const { title, owner, priority, due_date, timezone } = checked;
  const fields = {
    code,
    campaign,
    session,
    session_date,
    title,
    owner,
    priority,
    due_date,
    timezone,
  };
  return { fields, target: targets[0], hash: digest(JSON.stringify([fields, input.reference])) };
}
export async function reviewDisplayName(
  db: Queryable,
  owner: string,
  campaignId: string,
  memberId: string,
): Promise<string | null> {
  const row = await queryOne<{ display_name: string }>(
    `select trim(pp.display_name) as display_name
     from campaign_private_people pp
     join campaign_members m on m.id=pp.member_id and m.campaign_id=pp.campaign_id
     join campaigns c on c.id=m.campaign_id
     join lateral (
       select s.title from campaign_participation p
       join campaign_sessions s on s.id=p.session_id and s.campaign_id=p.campaign_id
       where p.member_id=m.id and p.campaign_id=c.id
       order by s.starts_at desc,s.id limit 1
     ) s on true
     where c.owner=$1 and c.id=$2 and m.id=$3 and coalesce(m.follow_up_owner,c.owner)=$1
       and ${distinguishableConsultationPerson}`,
    [owner, campaignId, memberId],
    db,
  );
  return row?.display_name ?? null;
}

export function issueReview(
  ctx: McpToolContext,
  input: Selection,
  channel: ReviewChannel | "browser",
  binding = "",
  formId?: string,
) {
  return transaction(async (db) => {
    const { grant, authorization } = await reauthorize(db, ctx);
    const { fields, target, hash } = await evidence(db, authorization, input);
    const browserKey = channel === "browser" ? browserSaveKey() : null;
    if (channel === "browser" && (!browserKey || !currentGrant(ctx) || binding || formId))
      return unavailable();
    const mode =
      channel === "browser" || canSave(ctx, channel) ? ("save" as const) : ("test" as const);
    const reviewId = formId ?? randomUUID();
    const handle = randomBytes(32).toString("hex");
    await db.query(
      "delete from callback_reviews where actor_id=$1 and state<>'saved' and expires_at<now()-interval '1 day'",
      [grant.owner],
    );
    await db.query(
      "update callback_reviews set state='superseded' where actor_id=$1 and member_id=$2 and mode=$3 and state='pending'",
      [grant.owner, target.member, mode],
    );
    const row = await queryOne<{ id: string; expires: string }>(
      `insert into callback_reviews(id,actor_id,client_digest,consent_digest,handle_digest,preview_digest,
     selection_ref,campaign_id,session_id,member_id,due_date,expires_at,mode,channel)
     values(coalesce($14::uuid,gen_random_uuid()),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,least(clock_timestamp()+case when $13='form' then interval '45 seconds' when $12='save' then interval '1 hour' else interval '5 minutes' end,to_timestamp($11)),$12,$13)
     returning id,expires_at as expires`,
      [
        grant.owner,
        digest(grant.clientId),
        grant.binding,
        browserKey
          ? browserDigest(browserKey, reviewId, grant.owner, grant.binding, hash)
          : digest(binding + ":" + handle),
        hash,
        input.reference,
        target.campaign,
        target.session,
        target.member,
        input.due_date,
        grant.expiresAt,
        mode,
        channel === "browser" ? "card" : channel,
        reviewId,
      ],
      db,
    );
    if (!row || Date.parse(row.expires) <= Date.now()) return unavailable();
    return {
      id: row.id,
      fields,
      handle: browserKey ? "" : handle,
      expires: new Date(row.expires).getTime(),
      mode,
    };
  });
}
export function decideReview(
  ctx: McpToolContext,
  action: "confirm" | "edit" | "cancel",
  handle: string,
  channel: ReviewChannel,
  binding = "",
) {
  return transaction(async (db) => {
    if (!/^[0-9a-f]{64}$/.test(handle)) return unavailable();
    const { grant, authorization } = await reauthorize(db, ctx);
    const mode = canSave(ctx, channel) ? "save" : "test";
    const row = await queryOne<Row>(
      `select id,selection_ref,campaign_id,session_id,member_id,due_date::text,state,preview_digest,receipt_id
     from callback_reviews where actor_id=$1 and client_digest=$2 and consent_digest=$3 and handle_digest=$4 and mode=$5 and channel=$6
     and expires_at>clock_timestamp() for update`,
      [
        grant.owner,
        digest(grant.clientId),
        grant.binding,
        digest(binding + ":" + handle),
        mode,
        channel,
      ],
      db,
    );
    if (!row) return unavailable();
    if (action !== "confirm") {
      if (row.state !== "pending") return unavailable();
      await db.query("update callback_reviews set state=$2 where id=$1 and state='pending'", [
        row.id,
        action === "edit" ? "edited" : "cancelled",
      ]);
      return { status: action === "edit" ? "edit" : "cancelled", saved: false };
    }
    return completeReview(db, authorization, row, grant.owner, mode, () => canSave(ctx, channel));
  }).catch(async (error) => {
    // A failed check rolls back every change, then retires only this matching pending review.
    // Committed receipts remain available to the original, still-authorized grant.
    if (
      ctx.credential.kind === "oauth" &&
      ctx.credential.clientId &&
      /^[0-9a-f]{64}$/.test(handle)
    ) {
      await queryOne(
        "update callback_reviews set state='cancelled' where actor_id=$1 and client_digest=$2 and handle_digest=$3 and channel=$4 and state='pending' returning id",
        [
          ctx.authorization.actor.profileId,
          digest(ctx.credential.clientId),
          digest(binding + ":" + handle),
          channel,
        ],
      );
    }
    throw error;
  });
}

// Both channels use the same locked evidence, idempotent command and receipt checks.
async function completeReview(
  db: Queryable,
  authorization: McpToolContext["authorization"],
  row: Row,
  owner: string,
  mode: "save" | "test",
  enabled: () => boolean,
) {
  if (row.state !== "pending" && row.state !== "saved") return unavailable();
  await lockContactHolds(db);
  // Match the normal operator command's lock order, then recheck after any lock wait.
  const linked = await queryOne<{ id: string }>(
    `select m.id from campaign_sessions s join campaigns c on c.id=s.campaign_id
     join campaign_members m on m.campaign_id=c.id join campaign_pilot_access g on g.profile_id=c.owner
     join campaign_participation p on p.member_id=m.id and p.session_id=s.id
     join campaign_private_people pp on pp.member_id=m.id and pp.campaign_id=c.id
     where s.id=$1 and c.id=$2 and m.id=$3 and c.owner=$4 and coalesce(m.follow_up_owner,c.owner)=$4
       and g.can_reconcile and g.expires_at>clock_timestamp()
     for update of s,c,m,p,pp,g`,
    [row.session_id, row.campaign_id, row.member_id, owner],
    db,
  );
  if (
    !linked ||
    !visible(authorization, "campaign", row.campaign_id) ||
    !visible(authorization, "campaign_member", row.member_id) ||
    !visible(authorization, "campaign_session", row.session_id)
  )
    return unavailable();
  if (row.state === "saved") {
    const receipt = await queryOne<{ id: string }>(
      `select id from command_receipts where id=$1 and actor_id=$2 and scope='campaign.selected.callbacks'
       and idempotency_key=$3 and (result->>'created')='1'`,
      [row.receipt_id, owner, row.id],
      db,
    );
    if (!receipt) return unavailable();
    return { status: "saved", saved: true, receipt: receipt.id };
  }
  const checked = await evidence(db, authorization, {
    reference: row.selection_ref,
    due_date: row.due_date,
  });
  if (
    checked.hash !== row.preview_digest ||
    checked.target.campaign !== row.campaign_id ||
    checked.target.session !== row.session_id ||
    checked.target.member !== row.member_id
  )
    return unavailable();
  if (mode === "test") {
    const tested = await queryOne<{ id: string }>(
      "update callback_reviews set state='tested' where id=$1 and state='pending' and mode='test' and expires_at>clock_timestamp() returning id",
      [row.id],
      db,
    );
    if (!tested) return unavailable();
    return { status: "tested", saved: false };
  }
  if (!enabled() || !(await reviewDisplayName(db, owner, row.campaign_id, row.member_id)))
    return unavailable();
  const receipt = await saveOneCallback(authorization, db, {
    campaignId: row.campaign_id,
    sessionId: row.session_id,
    memberId: row.member_id,
    dueDate: row.due_date,
    receiptId: row.id,
  });
  const saved = await queryOne<{ id: string }>(
    `update callback_reviews set state='saved',receipt_id=$2 where id=$1 and state='pending'
     and expires_at>clock_timestamp() returning id`,
    [row.id, receipt],
    db,
  );
  if (!saved || !enabled()) return unavailable();
  return { status: "saved", saved: true, receipt };
}

export async function readCallbackReceipt(owner: string, reviewId: string) {
  const client = process.env.CLIENTOPS_CALLBACK_WRITE_CLIENT;
  if (!client) return unavailable();
  const row = await queryOne<{
    receipt: string;
    session_id: string;
    member_id: string;
    campaign: string;
    session: string;
    due_date: string | null;
    task_status: string;
  }>(
    `select cr.id as receipt, r.session_id, r.member_id, c.name as campaign, s.title as session,
            t.due_date::text as due_date, t.status as task_status
     from callback_reviews r
     join command_receipts cr on cr.id=r.receipt_id and cr.actor_id=r.actor_id
       and cr.scope='campaign.selected.callbacks' and cr.idempotency_key=r.id::text
       and (cr.result->>'created')='1'
     join callback_task_links l on l.callback_review_id=r.id and l.creation_receipt_id=cr.id
       and l.actor_id=r.actor_id and l.campaign_id=r.campaign_id
       and l.session_id=r.session_id and l.member_id=r.member_id
     join tasks t on t.id=l.task_id and t.assigned_to=r.actor_id
     join campaigns c on c.id=l.campaign_id and c.owner=r.actor_id
     join campaign_sessions s on s.id=l.session_id and s.campaign_id=c.id
     where r.id=$1 and r.actor_id=$2 and r.client_digest=$3 and r.channel='card'
       and r.mode='save' and r.state='saved' and r.receipt_id is not null`,
    [reviewId, owner, digest(client)],
  );
  if (!row) return unavailable();
  return {
    receipt: row.receipt,
    code: callbackCode(owner, row.session_id, row.member_id),
    campaign: row.campaign,
    session: row.session,
    due_date: row.due_date,
    task_status: row.task_status,
  };
}

// GET only displays the request or its existing receipt. The route checks the
// signed-in session, origin and form proof before passing an explicit action.
export async function browserReview(
  owner: string,
  id: string,
  action?: "confirm" | "create" | "cancel" | "receipt",
) {
  return transaction(async (db) => {
    const client = process.env.CLIENTOPS_CALLBACK_WRITE_CLIENT;
    const key = browserSaveKey();
    const mode = key ? "save" : "test";
    if (
      !client ||
      owner !== process.env.CLIENTOPS_CALLBACK_PILOT_OWNER ||
      (!key && process.env.CLIENTOPS_CALLBACK_SAVES !== "false") ||
      process.env.CLIENTOPS_CALLBACK_HOST_PROMPT !== "true" ||
      (action &&
        action !== "receipt" &&
        action !== "cancel" &&
        action !== (key ? "create" : "confirm"))
    )
      return unavailable();
    const binding = await browserConsent(owner, client, db);
    if (!binding) return unavailable();
    const profile = await queryOne<Profile>(
      "select * from profiles where id=$1 and status='active' and role='sales' for update",
      [owner],
      db,
    );
    if (!profile) return unavailable();
    const authorization = await loadAuthorizationForProfile(profile, db);
    if (!canUseWorkforce(authorization, "callback")) return unavailable();
    const row = await queryOne<Row & { expires_at: string; handle_digest: string }>(
      `select id,selection_ref,campaign_id,session_id,member_id,due_date::text,preview_digest,expires_at,handle_digest,state,receipt_id
       from callback_reviews where id=$1 and actor_id=$2 and client_digest=$3
       and channel='card' and mode=$5
       and ((state='pending' and consent_digest=$4 and expires_at>clock_timestamp()) or (state='saved' and mode='save' and receipt_id is not null)) for update`,
      [id, owner, digest(client), binding, mode],
      db,
    );
    if (!row) return unavailable();
    const expires = new Date(row.expires_at).getTime();
    // A pending decision requires its stored consent, deadline and browser
    // signature. A committed receipt survives a changed consent and key rotation.
    // Only the locked, matching command result is returned.
    if (row.state === "saved") {
      const saved = await completeReview(db, authorization, row, owner, mode, () => false);
      if (!saved.saved || !saved.receipt) return unavailable();
      return { expires, receipt: saved.receipt };
    }
    if (
      action === "receipt" ||
      (key && row.handle_digest !== browserDigest(key, row.id, owner, binding, row.preview_digest))
    )
      return unavailable();
    if (action === "cancel") {
      if (row.state !== "pending") return unavailable();
      await db.query(
        "update callback_reviews set state='cancelled' where id=$1 and state='pending'",
        [row.id],
      );
      return { expires };
    }
    if (action) {
      const result = await completeReview(
        db,
        authorization,
        row,
        owner,
        mode,
        () => !!key && browserSaveKey() === key,
      );
      if (mode === "save" && (!result.saved || !result.receipt)) return unavailable();
      return { expires, receipt: result.receipt };
    }
    const checked = await evidence(db, authorization, {
      reference: row.selection_ref,
      due_date: row.due_date,
    });
    if (
      checked.hash !== row.preview_digest ||
      checked.target.campaign !== row.campaign_id ||
      checked.target.session !== row.session_id ||
      checked.target.member !== row.member_id ||
      expires <= Date.now()
    )
      return unavailable();
    const person = await reviewDisplayName(db, owner, row.campaign_id, row.member_id);
    if (person === null) return unavailable();
    return { fields: { ...checked.fields, person }, expires };
  });
}
