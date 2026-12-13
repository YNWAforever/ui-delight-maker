import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { CreateLeadSchema } from "@/lib/operations/input-schemas";
import type { Profile } from "@/lib/types";
import { transaction, queryOne, query, type Queryable } from "@/server/db/neon.server";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import { leadConfig, leadConsent, leadPermission } from "@/server/mcp/lead-draft-access.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { denied } from "./sales-brief.server";

const short = (max: number) =>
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
  company: short(255).regex(/^[^\r\n\t]+$/),
  source: CreateLeadSchema.shape.source.unwrap().unwrap(),
  enquiry: short(2000),
  next_step: short(500),
  contact_name: short(255).optional(),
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
async function access(owner: string, db: Queryable) {
  const c = leadConfig();
  if (!c || c.owner !== owner) return denied();
  const binding = await leadConsent(owner, db);
  if (!binding) return denied();
  const profile = await queryOne<Profile>(
    "select * from profiles where id=$1 and role='sales' and status='active' for update",
    [owner],
    db,
  );
  if (!profile) return denied();
  leadPermission(await loadAuthorizationForProfile(profile, db));
  return { c, binding };
}
function cipherKey(c: Config, id: string, binding: string) {
  return createHmac("sha256", Buffer.from(c.key, "hex"))
    .update(JSON.stringify(["lead-preview-v1", c.owner, c.client, binding, id]))
    .digest();
}
function seal(key: Buffer, input: Input) {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key, iv);
  const bytes = Buffer.concat([cipher.update(JSON.stringify(input), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64url");
}
function open(key: Buffer, sealed: string) {
  const b = Buffer.from(sealed, "base64url"),
    cipher = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
  cipher.setAuthTag(b.subarray(12, 28));
  const raw = Buffer.concat([cipher.update(b.subarray(28)), cipher.final()]);
  return draftInput.parse(JSON.parse(raw.toString("utf8")));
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
export async function prepareLeadDraft(owner: string, input: Input) {
  const fields = draftInput.parse(input);
  fields.company = asCompany(fields.company);
  return transaction(async (db) => {
    const { c, binding } = await access(owner, db);
    await checkNew(db, owner, fields);
    const id = randomUUID();
    const match = createHmac("sha256", Buffer.from(c.key, "hex"))
      .update(JSON.stringify(["lead-company", owner, fields.company.toLowerCase()]))
      .digest("hex");
    await db.query(
      "delete from sales_lead_reviews where owner_id=$1 and state<>'saved' and expires_at<=clock_timestamp()",
      [owner],
    );
    await db.query(
      "update sales_lead_reviews set state='superseded',sealed=null where owner_id=$1 and match_digest=$2 and state='pending'",
      [owner, match],
    );
    const row = await queryOne<{ expires_at: Date }>(
      `insert into sales_lead_reviews(id,owner_id,client_digest,consent_digest,match_digest,sealed,expires_at)
   values($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '10 minutes') returning expires_at`,
      [id, owner, c.client, binding, match, seal(cipherKey(c, id, binding), fields)],
      db,
    );
    if (!row) return denied();
    return {
      status: "awaiting_browser",
      saved: false,
      expires_at: row.expires_at,
      review_url: c.origin + "/api/lead-draft-review?id=" + id,
      message:
        "Show the exact review_url as a clickable Review lead draft link. Only the salesperson can save this private draft in their browser. Do not open or submit the link. No active lead or outreach.",
    };
  });
}
type Review = { fields?: Input; expires?: number; receipt?: string; cancelled?: boolean };
export async function reviewLeadDraft(
  owner: string,
  id: string,
  action?: "save" | "cancel" | "receipt",
): Promise<Review> {
  return transaction(async (db) => {
    const { c, binding } = await access(owner, db);
    const r = await queryOne<{ sealed: string | null; state: string; expires_at: string }>(
      `select sealed,state,expires_at from sales_lead_reviews
  where id=$1 and owner_id=$2 and client_digest=$3 and consent_digest=$4
   and (state='saved' or (state='pending' and expires_at>clock_timestamp())) for update`,
      [id, owner, c.client, binding],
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
    const fields = open(cipherKey(c, id, binding), r.sealed);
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
    const { c, binding } = await access(owner, db);
    const items = await query(
      `select d.company_name as company,d.source,d.enquiry_text as enquiry,d.next_step,d.created_at,d.receipt_id as receipt,'draft' as status
 from sales_lead_drafts d join sales_lead_reviews r on r.id=d.review_id and r.owner_id=d.owner_id
 join command_receipts cr on cr.id=d.receipt_id and cr.actor_id=d.owner_id and cr.scope=$5 and cr.idempotency_key=r.id::text and cr.result->>'id'=d.id::text
 where d.owner_id=$1 and r.client_digest=$2 and r.consent_digest=$3 and r.state='saved'
 and ($4::text is null or strpos(lower(d.company_name),lower($4))>0) order by d.created_at desc,d.id limit 10`,
      [owner, c.client, binding, company ?? null, scope],
      db,
    );
    return { items };
  });
}
