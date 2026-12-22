import { createHmac, randomUUID } from "node:crypto";
import {
  reviewPreparation,
  checkPendingReview,
  cleanExpiredReviews,
  reviewLink,
} from "./review-guard.server";
import { clientSessionStepKey } from "@/server/native-ops/client-session-continuation.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import { previewKey, sealPreview, openPreview } from "./draft-preview.server";
import { z } from "zod";
import { CreateLeadSchema } from "@/lib/operations/input-schemas";
import type { Profile } from "@/lib/types";
import { transaction, queryOne, query, type Queryable } from "@/server/db/neon.server";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import { leadConfig, leadConsent, leadPermission } from "@/server/mcp/lead-draft-access.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { denied } from "./sales-brief.server";

export const reviewText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      (v) =>
        ![...v].some((ch) => {
          const code = ch.charCodeAt(0);
          return (
            (code < 32 && ![9, 10, 13].includes(code)) ||
            code === 127 ||
            (code >= 0x202a && code <= 0x202e) ||
            (code >= 0x2066 && code <= 0x2069)
          );
        }),
    );
export const draftInput = z.strictObject({
  company: reviewText(255).regex(/^[^\r\n\t]+$/),
  source: CreateLeadSchema.shape.source.unwrap().unwrap(),
  enquiry: reviewText(2000),
  next_step: reviewText(500),
  contact_name: reviewText(255).optional(),
  contact_email: z.email().max(320).optional(),
  contact_phone: z
    .string()
    .trim()
    .min(3)
    .max(64)
    .regex(/^[+0-9 ().-]+$/)
    .optional(),
});
type Input = z.infer<typeof draftInput>;
const scope = "sales.lead.draft";
const asCompany = (v: string) => v.replace(/\s+/g, " ").trim();
type Config = NonNullable<ReturnType<typeof leadConfig>>;
export async function draftAccess(
  owner: string,
  db: Queryable,
  profileLock: "update" | "no key update" | "none" = "update",
) {
  const c = leadConfig();
  if (!c || c.owner !== owner) return denied();
  const binding = await leadConsent(owner, db, profileLock !== "none");
  if (!binding) return denied();
  const profile = await queryOne<Profile>(
    `select * from profiles where id=$1 and role='sales' and status='active'${profileLock === "none" ? "" : ` for ${profileLock}`}`,
    [owner],
    db,
  );
  if (!profile) return denied();
  const auth = await loadAuthorizationForProfile(profile, db);
  leadPermission(auth);
  const savedBindings = savedLeadBindings(binding);
  return { c, binding, auth, savedBindings };
}
export function savedLeadBindings(binding: string) {
  // Existing saved drafts may predate the stable grant fingerprint. A pinned
  // mapping applies only to this verified grant, never to a pending decision.
  const legacy = /^([a-f0-9]{64}):([a-f0-9]{64})$/.exec(
    process.env.CLIENTOPS_LEAD_SAVED_BINDINGS ?? "",
  );
  return legacy && legacy[1] === binding ? [binding, legacy[2]] : [binding];
}
function cipherKey(c: Config, id: string, binding: string) {
  return previewKey(c.key, ["lead-preview-v1", c.owner, c.client, binding, id]);
}
async function checkNew(db: Queryable, owner: string, f: Input) {
  const existing = await queryOne(
    `select 1 from (
 select company_name,contact_email from leads where assigned_to=$1
 union all select company_name,contact_email from sales_lead_drafts where owner_id=$1
 ) as owned where lower(regexp_replace(trim(company_name),'[[:space:]]+',' ','g'))=lower($2)
 or lower(trim(contact_email))=lower($3) limit 1`,
    [owner, f.company, f.contact_email ?? null],
    db,
  );
  if (existing) return denied();
}
export function leadMatchDigest(key: string, owner: string, company: string) {
  return createHmac("sha256", Buffer.from(key, "hex"))
    .update(JSON.stringify(["lead-company", owner, asCompany(company).toLowerCase()]))
    .digest("hex");
}
export function leadPreparationStep(owner: string, match: string) {
  return clientSessionStepKey(owner, refFor(owner, "client-session:lead:" + match), {
    action: "prepare_lead_draft",
    owner: "You",
    due: null,
    label: "Prepare a private lead draft",
    reason: "Confirm the enquiry and next step.",
    call: { name: "prepare_lead_draft", arguments: {} },
  });
}

export const prepareLeadDraft = reviewPreparation(async (owner: string, input: Input, request) => {
  const fields = draftInput.parse(input);
  fields.company = asCompany(fields.company);
  return transaction(async (db) => {
    const { c, binding } = await draftAccess(owner, db);
    const match = leadMatchDigest(c.key, owner, fields.company);
    const response = (id: string, expires: Date) => ({
      ...reviewLink(c.origin, "/api/lead-draft-review", id, expires),
      message:
        "Show the exact review_url as a clickable Review lead draft link. Only the salesperson can save this private draft in their browser. Do not open or submit the link. No active lead or outreach.",
    });
    const pending =
      request &&
      (await checkPendingReview(
        db,
        { c, binding },
        request,
        { parentKind: "lead", parentId: match, step: leadPreparationStep(owner, match) },
        (id) => cipherKey(c, id, binding),
        () => fields,
      ));
    if (pending && !("id" in pending)) return pending;
    await checkNew(db, owner, fields);
    if (pending?.status === "reuse") return response(pending.id, pending.expires_at);
    const id = pending?.id ?? randomUUID();
    await cleanExpiredReviews(db, "lead", owner);
    await db.query(
      "update sales_lead_reviews set state='superseded',sealed=null where owner_id=$1 and match_digest=$2 and state='pending'",
      [owner, match],
    );
    const row = await queryOne<{ expires_at: Date }>(
      `insert into sales_lead_reviews(id,owner_id,client_digest,consent_digest,match_digest,sealed,expires_at,created_at)
   values($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '60 minutes',$7) returning expires_at`,
      [
        id,
        owner,
        c.client,
        binding,
        match,
        sealPreview(cipherKey(c, id, binding), fields),
        new Date(),
      ],
      db,
    );
    if (!row) return denied();
    return response(id, row.expires_at);
  });
});
type Review = { fields?: Input; expires?: number; receipt?: string; cancelled?: boolean };
export async function reviewLeadDraft(
  owner: string,
  id: string,
  action?: "save" | "cancel" | "receipt",
): Promise<Review> {
  return transaction(async (db) => {
    const { c, binding, savedBindings } = await draftAccess(owner, db);
    const r = await queryOne<{ sealed: string | null; state: string; expires_at: string }>(
      `select sealed,state,expires_at from sales_lead_reviews
  where id=$1 and owner_id=$2 and client_digest=$3
   and ((state='saved' and consent_digest=any($5::text[])) or
        (state='pending' and consent_digest=$4 and expires_at>clock_timestamp())) for update`,
      [id, owner, c.client, binding, savedBindings],
      db,
    );
    if (!r) return denied();
    if (r.state === "saved") {
      const receipt = await queryOne<{ id: string }>(
        `select c.id from sales_lead_drafts d join command_receipts c on c.id=d.receipt_id and c.actor_id=d.owner_id
    and c.scope=$3 and c.idempotency_key=d.review_id::text and c.result->>'id'=d.id::text
    where d.review_id=$1 and d.owner_id=$2`,
        [id, owner, scope],
        db,
      );
      if (!receipt) return denied();
      return { receipt: receipt.id };
    }
    if (!r.sealed || action === "receipt") return denied();
    const fields = draftInput.parse(openPreview(cipherKey(c, id, binding), r.sealed));
    if (action === "cancel") {
      await db.query(
        "update sales_lead_reviews set state='cancelled',sealed=null where id=$1 and state='pending'",
        [id],
      );
      return { cancelled: true };
    }
    if (action === "save")
      await db.query("select pg_advisory_xact_lock(hashtext($1))", [owner + ":sales-intake"]);
    await checkNew(db, owner, fields);
    if (!action) return { fields, expires: new Date(r.expires_at).getTime() };
    if (action !== "save") return denied();
    const ticket = await claimCommandReceipt(db, {
      actorId: owner,
      scope,
      idempotencyKey: id,
      payload: fields,
    });
    if (ticket.kind !== "new") return denied();
    const draft = await queryOne<{ id: string }>(
      `insert into sales_lead_drafts(owner_id,review_id,receipt_id,company_name,source,enquiry_text,next_step,contact_name,contact_email,contact_phone)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
      [
        owner,
        id,
        ticket.id,
        fields.company,
        fields.source,
        fields.enquiry,
        fields.next_step,
        fields.contact_name ?? null,
        fields.contact_email ?? null,
        fields.contact_phone ?? null,
      ],
      db,
    );
    if (!draft) return denied();
    await completeCommandReceipt(db, ticket.id, { id: draft.id });
    const ok = await queryOne(
      `update sales_lead_reviews set state='saved',sealed=null where id=$1 and owner_id=$2 and state='pending' and expires_at>clock_timestamp() returning id`,
      [id, owner],
      db,
    );
    if (!ok) return denied();
    return { receipt: ticket.id };
  });
}
export async function myLeadDrafts(owner: string, company?: string) {
  return transaction(async (db) => {
    const { c, savedBindings } = await draftAccess(owner, db);
    const items = await query(
      `select d.company_name as company,d.source,d.enquiry_text as enquiry,d.next_step,d.created_at,d.receipt_id as receipt,'draft' as status
 from sales_lead_drafts d join sales_lead_reviews r on r.id=d.review_id and r.owner_id=d.owner_id
 join command_receipts cr on cr.id=d.receipt_id and cr.actor_id=d.owner_id and cr.scope=$5 and cr.idempotency_key=r.id::text and cr.result->>'id'=d.id::text
 where d.owner_id=$1 and r.client_digest=$2 and r.consent_digest=any($3::text[]) and r.state='saved'
 and ($4::text is null or strpos(lower(d.company_name),lower($4))>0) order by d.created_at desc,d.id limit 10`,
      [owner, c.client, savedBindings, company ?? null, scope],
      db,
    );
    return { items };
  });
}
