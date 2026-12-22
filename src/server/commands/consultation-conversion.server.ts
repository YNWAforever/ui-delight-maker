import { randomUUID } from "node:crypto";
import { requireResolvedCapability } from "@/server/auth/authorization.server";
import { isDeepStrictEqual } from "node:util";
import {
  checkCommercialReview,
  reviewStillLive,
  consultationPreparationStep,
  reviewLink,
  reviewPreparation,
  reviewStopped,
  supersedeCommercialReview,
} from "./review-guard.server";
import { z } from "zod";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { unavailable } from "@/server/repositories/campaign-sessions";
import {
  interestedConsultation,
  lockOutcomeGrant,
  recheckCallbackScope,
} from "./callback-outcomes.server";
import { previewKey, openPreview, sealPreview } from "./draft-preview.server";
import { qualifyConsultation, resolveSubject } from "./sales-brief.server";
import { lockTablesSql } from "./sales-guard.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";

const scope = "campaign.consultation.conversion";
export async function conversionScopeSource(owner: string, receipt: string, db: Queryable) {
  if (!conversionEnabled()) return unavailable();
  const source = await queryOne<{
    outcome_receipt_id: string;
    lead_id: string;
    consent_digest: string;
  }>(
    `select r.outcome_receipt_id,r.consent_digest,(cr.result->>'lead_id') lead_id
     from consultation_conversion_reviews r
     join command_receipts cr on cr.id=r.receipt_id and cr.scope=$3 and cr.actor_id=r.owner_id
       and cr.idempotency_key=r.id::text
     join callback_task_links t on t.task_id=r.task_id
     join sales_consultation_leads l on l.member_id=t.member_id and l.session_id=t.session_id
       and l.lead_id::text=cr.result->>'lead_id'
     where r.owner_id=$1 and r.receipt_id=$2 and r.state='saved'`,
    [owner, receipt, scope],
    db,
  );
  if (!source) return unavailable();
  const context = await interestedConsultation(owner, source.outcome_receipt_id, db, true);
  if (source.consent_digest !== context.current.binding) return unavailable();
  const lead = await resolveSubject(context.current.auth, { leadId: source.lead_id }, db, true);
  if (lead.stage === "lost" || lead.stage === "won") return unavailable();
  return { ...context, lead };
}
export const conversionEnabled = () => process.env.CLIENTOPS_CONSULTATION_CONVERSION === "true";
export const conversionInput = z.strictObject({
  outcome_receipt: z.uuid(),
  company: z.string().trim().min(1).max(255),
  enquiry: z.string().trim().min(1).max(2000),
});
export async function verifyConversion(owner: string, receipt: string) {
  if (!conversionEnabled()) return unavailable();
  const row = await queryOne<{ id: string }>(
    "select id from consultation_conversion_reviews where owner_id=$1 and receipt_id=$2 and state='saved'",
    [owner, receipt],
  );
  if (!row) return unavailable();
  const result = await reviewConversion(owner, row.id, "receipt");
  return result.kind === "saved" ? result : unavailable();
}
type Input = z.infer<typeof conversionInput>;
const savedInput = conversionInput.extend({
  stamp: z.string(),
  person: z.strictObject({ name: z.string(), email: z.email() }),
  existing: z.uuid().nullable(),
  companyLabel: z.string(),
});
type Context = Awaited<ReturnType<typeof interestedConsultation>>;
const key = ({ current }: Context, id: string) =>
  previewKey(current.c.key, [scope, current.c.owner, current.c.client, current.binding, id]);

async function findMatch(context: Context, input: Input, db: Queryable) {
  const { row, current } = context;
  const linked = await queryOne<{ lead_id: string }>(
    "select lead_id from sales_consultation_leads where member_id=$1",
    [row.member_id],
    db,
  );
  if (linked) {
    await resolveSubject(current.auth, { leadId: linked.lead_id }, db);
    return { status: "already_linked" as const };
  }
  const identity = await queryOne<{ name: string; email: string }>(
    `select trim(display_name) name,lower(trim(email)) email from campaign_private_people
     where member_id=$1 and campaign_id=$2`,
    [row.member_id, row.campaign_id],
    db,
  );
  if (!identity?.name || !z.email().safeParse(identity.email).success)
    return { status: "needs_reconciliation" as const };
  const matches = await queryOne<{
    blocker: boolean;
    candidates: { id: string; company: string; exact: boolean }[];
  }>(
    `with identity as (select lower(regexp_replace(trim($1),'[[:space:]]+',' ','g')) company,$2::text email),
     matching as (
       select l.id,l.company_name company, l.assigned_to=$3 and lower(trim(l.contact_email))=i.email
         and lower(regexp_replace(trim(l.company_name),'[[:space:]]+',' ','g'))=i.company
         and lower(regexp_replace(trim(l.contact_name),'[[:space:]]+',' ','g'))=
             lower(regexp_replace(trim($4),'[[:space:]]+',' ','g'))
         and l.status not in ('won','lost')
         and (l.campaign_member_id is null or l.campaign_member_id=$5) exact
       from leads l cross join identity i where lower(trim(l.contact_email))=i.email
       or lower(regexp_replace(trim(l.company_name),'[[:space:]]+',' ','g'))=i.company
       or l.campaign_member_id=$5 order by l.id limit 2
     )
     select (
       exists(select 1 from clients c cross join identity i where lower(regexp_replace(trim(c.company_name),'[[:space:]]+',' ','g'))=i.company)
       or exists(select 1 from accounts a cross join identity i where lower(regexp_replace(trim(a.name),'[[:space:]]+',' ','g'))=i.company)
       or exists(select 1 from account_contacts c cross join identity i where lower(trim(c.email))=i.email)
       or exists(select 1 from sales_lead_drafts d cross join identity i where lower(trim(d.contact_email))=i.email
          or lower(regexp_replace(trim(d.company_name),'[[:space:]]+',' ','g'))=i.company)
       or exists(select 1 from campaign_channel_permissions g cross join identity i
          where g.channel='email' and campaign_endpoint(g.channel,g.endpoint)=i.email
          and (not g.permitted or g.withdrawn_at is not null))
     ) blocker,coalesce((select jsonb_agg(matching) from matching),'[]'::jsonb) candidates`,
    [input.company, identity.email, current.c.owner, identity.name, row.member_id],
    db,
  );
  if (
    !matches ||
    matches.blocker ||
    matches.candidates.length > 1 ||
    (matches.candidates.length === 1 && !matches.candidates[0].exact)
  )
    return { status: "needs_reconciliation" as const };
  const candidate = matches.candidates[0];
  if (candidate) await resolveSubject(current.auth, { leadId: candidate.id }, db, true);
  return {
    status: "eligible" as const,
    person: identity,
    existing: candidate?.id ?? null,
    companyLabel: candidate?.company ?? input.company,
  };
}

export const prepareConversion = reviewPreparation(async (owner: string, raw: Input, request) => {
  if (!conversionEnabled()) return unavailable();
  const input = conversionInput.parse(raw);
  return transaction(async (db) => {
    if (request) await db.query("set transaction isolation level read committed");
    const context = await interestedConsultation(owner, input.outcome_receipt, db, !!request);
    const { current, row } = context;
    const match = await findMatch(context, input, db);
    const fields =
      match.status === "eligible"
        ? savedInput.parse({
            ...input,
            stamp: context.stamp,
            person: match.person,
            existing: match.existing,
            companyLabel: match.companyLabel,
          })
        : null;
    const choice =
      request &&
      (await checkCommercialReview(
        db,
        current,
        request,
        "conversion",
        row.task_id,
        consultationPreparationStep(owner, "conversion", row.task_id, input.outcome_receipt),
        (pending) => {
          const stored = savedInput.parse(openPreview(key(context, pending.id), pending.sealed));
          if (
            pending.outcome_receipt_id !== input.outcome_receipt ||
            stored.stamp !== context.stamp
          )
            return unavailable();
          return isDeepStrictEqual(stored, fields);
        },
      ));
    if (choice && !("id" in choice)) return choice;
    if (request) {
      const { auth } = await recheckCallbackScope(db, current, row, fields?.existing);
      // Match the campaign and member checks in qualifyConsultation.
      for (const [resourceType, resourceId] of [
        ["campaign", row.campaign_id],
        ["campaign_member", row.member_id],
      ])
        requireResolvedCapability(auth, "leads.create", {
          resourceType,
          resourceId,
          ownerProfileId: owner,
        });
      await lockOutcomeGrant(db, owner);
    }
    if (!fields) return { status: match.status, saved: false };
    const response = (id: string, expires: Date) => ({
      ...reviewLink(current.c.origin, "/api/consultation-conversion-review", id, expires),
      decision: fields.existing ? "link" : "create",
    });
    if (choice?.status === "reuse") {
      if (!(await reviewStillLive(db, owner, "conversion", row.task_id, choice.id)))
        return reviewStopped("gone");
      return response(choice.id, choice.expires_at);
    }
    const id = choice?.id ?? randomUUID();
    if (!(await supersedeCommercialReview(db, owner, "conversion", row.task_id, choice)))
      return reviewStopped("gone");
    const review = await queryOne<{ expires_at: Date }>(
      `insert into consultation_conversion_reviews(id,owner_id,task_id,outcome_receipt_id,consent_digest,sealed,expires_at)
       values($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '1 hour') returning expires_at`,
      [
        id,
        owner,
        context.row.task_id,
        input.outcome_receipt,
        context.current.binding,
        sealPreview(key(context, id), fields),
      ],
      db,
    );
    if (!review) return unavailable();
    if (request) await lockOutcomeGrant(db, owner);
    return response(id, review.expires_at);
  });
});

export async function reviewConversion(
  owner: string,
  id: string,
  action?: "save" | "cancel" | "receipt",
) {
  if (!conversionEnabled()) return unavailable();
  return transaction(async (db) => {
    const initial = await queryOne<{ outcome_receipt_id: string }>(
      "select outcome_receipt_id from consultation_conversion_reviews where id=$1 and owner_id=$2",
      [id, owner],
      db,
    );
    if (!initial) return unavailable();
    let context = await interestedConsultation(
      owner,
      initial.outcome_receipt_id,
      db,
      action === "save",
    );
    const review = await queryOne<{
      state: string;
      sealed: string | null;
      receipt_id: string | null;
      expires_at: Date;
    }>(
      `select state,sealed,receipt_id,expires_at from consultation_conversion_reviews
       where id=$1 and owner_id=$2 and task_id=$3 and consent_digest=$4
       and (state='saved' or (state='pending' and expires_at>clock_timestamp())) for update`,
      [id, owner, context.row.task_id, context.current.binding],
      db,
    );
    if (!review) return unavailable();
    if (review.state === "saved" && review.receipt_id) {
      const receipt = await queryOne<{ lead_id: string; decision: "create" | "link" }>(
        `select cr.result->>'lead_id' lead_id,cr.result->>'decision' decision
         from command_receipts cr join sales_consultation_leads l on l.lead_id::text=cr.result->>'lead_id'
         where cr.id=$1 and cr.actor_id=$2 and cr.scope=$3 and cr.idempotency_key=$4
         and l.member_id=$5`,
        [review.receipt_id, owner, scope, id, context.row.member_id],
        db,
      );
      if (!receipt) return unavailable();
      const lead = await resolveSubject(context.current.auth, { leadId: receipt.lead_id }, db);
      return {
        kind: "saved" as const,
        receipt: review.receipt_id,
        decision: receipt.decision,
        company: lead.name,
      };
    }
    if (!review.sealed || action === "receipt") return unavailable();
    if (action === "cancel") {
      await db.query(
        "update consultation_conversion_reviews set state='cancelled',sealed=null where id=$1",
        [id],
      );
      return { kind: "cancelled" as const };
    }
    if (action === "save") {
      await db.query(
        lockTablesSql(
          "account_contacts, accounts, campaign_channel_permissions, campaign_private_people, clients, leads, sales_lead_drafts",
        ),
      );
      // Permission, consent or campaign access can end during that wait.
      context = await interestedConsultation(owner, initial.outcome_receipt_id, db, true);
    }
    const saved = savedInput.parse(openPreview(key(context, id), review.sealed));
    if (saved.stamp !== context.stamp) return unavailable();
    const match = await findMatch(context, saved, db);
    if (
      match.status !== "eligible" ||
      saved.existing !== match.existing ||
      saved.companyLabel !== match.companyLabel ||
      saved.person.name !== match.person.name ||
      saved.person.email !== match.person.email
    )
      return unavailable();
    const decision = saved.existing ? ("link" as const) : ("create" as const);
    if (!action)
      return {
        kind: "preview" as const,
        decision,
        code: context.code,
        company: saved.companyLabel,
        person: saved.person,
        enquiry: saved.enquiry,
        expires: new Date(review.expires_at).getTime(),
      };
    const ticket = await claimCommandReceipt(db, {
      scope,
      actorId: owner,
      idempotencyKey: id,
      payload: saved,
    });
    if (ticket.kind !== "new") return unavailable();
    const result = await qualifyConsultation(
      context.current.auth,
      {
        sessionId: context.row.session_id,
        memberId: context.row.member_id,
        company: saved.company,
        enquiry: saved.enquiry,
        existingLeadId: saved.existing ?? undefined,
      },
      db,
    );
    if (saved.existing && saved.existing !== result.id) return unavailable();
    await completeCommandReceipt(db, ticket.id, { lead_id: result.id, decision });
    if (
      !(await queryOne(
        `update consultation_conversion_reviews set state='saved',sealed=null,receipt_id=$2
       where id=$1 and state='pending' and expires_at>clock_timestamp() returning id`,
        [id, ticket.id],
        db,
      ))
    )
      return unavailable();
    return { kind: "saved" as const, receipt: ticket.id, decision, company: saved.companyLabel };
  });
}
