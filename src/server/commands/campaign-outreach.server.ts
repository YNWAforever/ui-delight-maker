import { createHash } from "node:crypto";
import { z } from "zod";
import { toCsv } from "@/lib/csv";
import { lockContactHolds } from "./callback-holds.server";
import {
  audienceInput,
  selectAudience,
  type AudienceInput,
  type AudienceMember,
} from "@/lib/campaign-audience";
import { query, queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import {
  campaignPilotEnabled,
  requirePilotCampaign,
  unavailable,
  readSession,
} from "@/server/repositories/campaign-sessions";

async function compute(
  ctx: RequestAuthorization,
  input: AudienceInput,
  db?: Queryable,
  previewOnly = false,
) {
  if (!campaignPilotEnabled()) return unavailable();
  if (db && !previewOnly) await lockContactHolds(db);
  const campaign = await requirePilotCampaign(
    ctx,
    input.campaignId,
    db,
    db && !previewOnly ? "prepare" : undefined,
  );
  if (input.purpose !== "outreach" && !input.sessionId) throw new Error("Choose a session first");
  if (input.sessionId && (await readSession(ctx, input.sessionId, db)).campaign_id !== campaign.id)
    return unavailable();
  requireResolvedCapability(ctx, "contacts.view", {});
  requireResolvedCapability(ctx, "accounts.view", {});
  const rows = await query<
    AudienceMember & { contact_id: string | null; account_id: string | null }
  >(
    `
 with contacts as (
 select m.id,m.contact_id,coalesce(c.account_id,m.account_id) account_id,campaign_endpoint('email',coalesce(c.email,private.email,m.raw_email)) email,
 campaign_endpoint('whatsapp',coalesce(c.whatsapp,m.raw_phone)) whatsapp,c.preferred_channel preferred,
 coalesce(p.registration,'unknown') registration,
 case when p.attendance='attended' then 'attended' when s.finalized_at is not null and p.registration='registered' and not p.unresolved then 'no_show' else 'unknown' end attendance,
 coalesce(p.unresolved,false) or (m.contact_id is not null and not coalesce(c.active,false)) unresolved
 from campaign_members m left join campaign_private_people private on private.member_id=m.id left join account_contacts c on m.contact_id=c.id
 left join accounts a on a.id=coalesce(c.account_id,m.account_id)
 left join campaign_participation p on p.member_id=m.id and p.session_id=$2
 left join campaign_sessions s on s.id=p.session_id
 where m.campaign_id=$1 and (a.account_owner=$4 or (m.account_id is null and m.contact_id is null))
 and (m.account_id is null or c.account_id is null or c.account_id=m.account_id)
 )
 select x.*,(exists(select 1 from campaign_channel_permissions g where campaign_endpoint(g.channel,g.endpoint) in(x.email,x.whatsapp) and (not g.permitted or g.withdrawn_at is not null) and g.purpose in ('all',$3))
  or exists(select 1 from callback_contact_holds h where h.released_at is null and h.channel='member' and h.member_id=x.id)) suppressed,
 (exists(select 1 from campaign_channel_permissions g where campaign_endpoint(g.channel,g.endpoint)=x.email and g.channel='email' and g.purpose=$3 and g.permitted and g.withdrawn_at is null)
  and not exists(select 1 from callback_contact_holds h where h.released_at is null and h.channel='email' and h.endpoint_digest=encode(sha256(convert_to(x.email,'UTF8')),'hex'))) "emailAllowed",
 (exists(select 1 from campaign_channel_permissions g where campaign_endpoint(g.channel,g.endpoint)=x.whatsapp and g.channel='whatsapp' and g.purpose=$3 and g.permitted and g.withdrawn_at is null)
  and not exists(select 1 from callback_contact_holds h where h.released_at is null and h.channel='whatsapp' and h.endpoint_digest=encode(sha256(convert_to(x.whatsapp,'UTF8')),'hex'))) "whatsappAllowed"
 from contacts x order by x.id`,
    [campaign.id, input.sessionId ?? null, input.purpose, ctx.actor.profileId],
    db,
  );
  for (const row of rows) {
    requireResolvedCapability(ctx, "campaigns.view", {
      resourceType: "campaign_member",
      resourceId: row.id,
      ownerProfileId: campaign.owner,
    });
    if (row.account_id)
      requireResolvedCapability(ctx, "accounts.view", {
        ownerProfileId: ctx.actor.profileId,
        resourceType: "account",
        resourceId: row.account_id,
      });
    if (row.contact_id)
      requireResolvedCapability(ctx, "contacts.view", {
        ownerProfileId: ctx.actor.profileId,
        resourceType: "account_contact",
        resourceId: row.contact_id,
      });
  }
  const selected = selectAudience(rows, input);
  const version = createHash("sha256")
    .update(JSON.stringify([ctx.actor.profileId, audienceInput.parse(input), selected]))
    .digest("hex");
  return { ...selected, version };
}
export async function previewAudience(
  ctx: RequestAuthorization,
  input: AudienceInput,
  db?: Queryable,
) {
  const { summary, version } = await compute(ctx, input, db, true);
  return { summary, version };
}
export async function exportAudience(
  ctx: RequestAuthorization,
  input: AudienceInput,
  version: string,
) {
  return transaction(async (db) => {
    const result = await compute(ctx, input, db);
    if (result.version !== version) throw new Error("Audience changed. Preview again.");
    await db.query(
      "insert into campaign_reviewed_recipients(campaign_id,member_id,channel,reviewed_by,audience_version) select $1,x.id,x.channel,$2,$3 from jsonb_to_recordset($4::jsonb) as x(id uuid,channel text) on conflict do nothing",
      [
        input.campaignId,
        ctx.actor.profileId,
        version,
        JSON.stringify(result.recipients.map(({ id, channel }) => ({ id, channel }))),
      ],
    );
    return toCsv(result.recipients, [
      { header: "Member", value: (r) => r.id },
      { header: "Channel", value: (r) => r.channel },
      { header: "Recipient", value: (r) => r.endpoint },
    ]);
  });
}
export const draftSchema = z.strictObject({
  id: z.uuid(),
  audience: audienceInput,
  version: z.string().length(64),
  subject: z.string().trim().max(200),
  emailBody: z.string().trim().max(12000),
  whatsappBody: z.string().trim().max(1600),
  cta: z.string().trim().min(1).max(500),
  reminder: z.string().max(80),
  timezone: z.string().min(1).max(80),
});
export async function saveOutreachDraft(
  ctx: RequestAuthorization,
  raw: z.infer<typeof draftSchema>,
) {
  return transaction((db) => saveOutreachInTransaction(ctx, raw, db));
}
export async function saveOutreachInTransaction(
  ctx: RequestAuthorization,
  raw: z.infer<typeof draftSchema>,
  db: Queryable,
) {
  const draft = draftSchema.parse(raw);
  if (
    (draft.audience.channels.includes("email") && (!draft.subject || !draft.emailBody)) ||
    (draft.audience.channels.includes("whatsapp") && !draft.whatsappBody)
  )
    throw new Error("Complete each selected message");
  new Intl.DateTimeFormat("en", { timeZone: draft.timezone });
  const current = await compute(ctx, draft.audience, db);
  if (current.version !== draft.version) throw new Error("Check the audience again");
  const stored = await queryOne<{ version: number }>(
    `insert into campaign_outreach_drafts(id,campaign_id,owner_id,version,content)
 select $1,$2,$3,coalesce(max(version),0)+1,$4::jsonb from campaign_outreach_drafts where campaign_id=$2 on conflict(id) do nothing returning version`,
    [draft.id, draft.audience.campaignId, ctx.actor.profileId, JSON.stringify(draft)],
    db,
  );
  if (!stored) throw new Error("Draft already submitted. Refresh to check the saved version.");
  return stored;
}
export const deliverySchema = z.strictObject({
  campaignId: z.uuid(),
  rows: z
    .array(
      z.strictObject({
        channel: z.enum(["email", "whatsapp"]),
        provider_event_id: z.string().trim().min(1).max(180),
        member_id: z.uuid(),
        outcome: z.enum(["sent", "delivered", "failed", "replied"]),
        occurred_at: z.iso.datetime({ offset: true }),
      }),
    )
    .min(1)
    .max(500),
});
export async function recordDelivery(
  ctx: RequestAuthorization,
  input: z.infer<typeof deliverySchema>,
) {
  if (!campaignPilotEnabled()) return unavailable();
  return transaction(async (db) => {
    await requirePilotCampaign(ctx, input.campaignId, db, "prepare");
    let added = 0;
    for (const r of input.rows) {
      const found = await queryOne(
        `select m.id from campaign_reviewed_recipients r join campaign_members m on m.id=r.member_id left join account_contacts c on c.id=m.contact_id left join accounts a on a.id=coalesce(c.account_id,m.account_id) where r.member_id=$1 and r.campaign_id=$2 and r.channel=$3 and r.reviewed_by=$4 and (a.account_owner=$4 or (m.account_id is null and m.contact_id is null)) limit 1`,
        [r.member_id, input.campaignId, r.channel, ctx.actor.profileId],
        db,
      );
      if (!found) throw new Error("Unrecognized campaign member");
      const result = await db.query(
        `insert into campaign_delivery_events(campaign_id,channel,provider_event_id,member_id,outcome,occurred_at) values($1,$2,$3,$4,$5,$6) on conflict do nothing returning member_id`,
        [input.campaignId, r.channel, r.provider_event_id, r.member_id, r.outcome, r.occurred_at],
      );
      if (
        !result.rows.length &&
        !(await queryOne(
          "select 1 from campaign_delivery_events where campaign_id=$1 and channel=$2 and provider_event_id=$3 and member_id=$4 and outcome=$5 and occurred_at=$6",
          [input.campaignId, r.channel, r.provider_event_id, r.member_id, r.outcome, r.occurred_at],
          db,
        ))
      )
        throw new Error("Conflicting delivery event");
      added += result.rows.length;
    }
    return { added };
  });
}
