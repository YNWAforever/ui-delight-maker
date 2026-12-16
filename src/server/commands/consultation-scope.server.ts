import { randomUUID } from "node:crypto";
import { z } from "zod";
import { missingScope, money, scopeSchema } from "@/lib/sales-scope";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { unavailable } from "@/server/repositories/campaign-sessions";
import { conversionScopeSource } from "./consultation-conversion.server";
import { openPreview, previewKey, sealPreview } from "./draft-preview.server";
import { saveBrief } from "./sales-brief.server";

export const consultationScopesEnabled = () => process.env.CLIENTOPS_CONSULTATION_SCOPES === "true";
const detail = z.string().trim().min(1).max(1500);
export const consultationScopeInput = z.strictObject({
  conversion_receipt: z.uuid(),
  title: z.string().trim().min(1).max(200),
  objective: detail,
  invitation: detail,
  reminder: detail,
  audience: detail.optional(),
  timeline: detail.optional(),
  kpi: detail.optional(),
  budget: money.optional(),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
const sealed = z.strictObject({ stamp: z.string(), company: z.string(), scope: scopeSchema });
type Source = Awaited<ReturnType<typeof conversionScopeSource>>;
const key = (source: Source, id: string) =>
  previewKey(source.current.c.key, [
    "consultation-scope",
    source.current.c.owner,
    source.current.binding,
    id,
  ]);

async function assertNoScope(db: Queryable, lead: string) {
  if (await queryOne("select 1 from sales_briefs where lead_id=$1 limit 1", [lead], db))
    return unavailable();
}

export async function prepareConsultationScope(
  owner: string,
  raw: z.infer<typeof consultationScopeInput>,
) {
  if (!consultationScopesEnabled()) return unavailable();
  const input = consultationScopeInput.parse(raw);
  return transaction(async (db) => {
    const source = await conversionScopeSource(owner, input.conversion_receipt, db);
    await assertNoScope(db, source.lead.id);
    const scope = scopeSchema.parse({
      title: input.title,
      objective: input.objective,
      audience: input.audience ?? "",
      timeline: input.timeline ?? "",
      kpi: input.kpi ?? "",
      budget: input.budget ?? null,
      currency: input.currency,
      exclusions: "Delivery and scheduling are outside this scope.",
      dependencies:
        "Confirm channel permission, audience and registration link before any outreach.",
      deliverables: [
        {
          service: "WhatsApp invitation",
          description: input.invitation,
          quantity: 1,
          rights: "",
          kind: "included",
        },
        {
          service: "WhatsApp reminder",
          description: input.reminder,
          quantity: 1,
          rights: "",
          kind: "included",
        },
      ],
    });
    const id = randomUUID();
    await db.query(
      `update consultation_scope_reviews set state='superseded',sealed=null
      where lead_id=$1 and owner_id=$2 and state='pending'`,
      [source.lead.id, owner],
    );
    const review = await queryOne<{ expires_at: string }>(
      `insert into consultation_scope_reviews(id,owner_id,lead_id,conversion_receipt_id,consent_digest,sealed,expires_at)
       values($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '1 hour') returning expires_at`,
      [
        id,
        owner,
        source.lead.id,
        input.conversion_receipt,
        source.current.binding,
        sealPreview(key(source, id), { stamp: source.stamp, company: source.lead.name, scope }),
      ],
      db,
    );
    if (!review) return unavailable();
    return {
      status: "awaiting_browser",
      saved: false,
      blockers: missingScope(scope),
      review_url: source.current.c.origin + "/api/consultation-scope-review?id=" + id,
      expires_at: review.expires_at,
    };
  });
}

export async function reviewConsultationScope(
  owner: string,
  id: string,
  action?: "save" | "cancel" | "receipt",
) {
  if (!consultationScopesEnabled()) return unavailable();
  return transaction(async (db) => {
    const initial = await queryOne<{ conversion_receipt_id: string }>(
      "select conversion_receipt_id from consultation_scope_reviews where id=$1 and owner_id=$2",
      [id, owner],
      db,
    );
    if (!initial) return unavailable();
    const source = await conversionScopeSource(owner, initial.conversion_receipt_id, db);
    const review = await queryOne<{
      state: string;
      sealed: string | null;
      receipt_id: string | null;
      brief_id: string | null;
    }>(
      `select state,sealed,brief_id,receipt_id from consultation_scope_reviews
       where id=$1 and owner_id=$2 and lead_id=$3 and consent_digest=$4
       and (state='saved' or (state='pending' and expires_at>clock_timestamp())) for update`,
      [id, owner, source.lead.id, source.current.binding],
      db,
    );
    if (!review) return unavailable();
    if (review.state === "saved" && review.receipt_id && review.brief_id) {
      const saved = await queryOne<{ scope: unknown }>(
        `select v.scope-'customer_name' as scope from sales_briefs b
         join command_receipts cr on cr.result->>'id'=b.id::text and cr.actor_id=$3 and cr.scope='sales.brief' and cr.idempotency_key=$4
         join sales_brief_versions v on v.brief_id=b.id and v.version::text=cr.result->>'version'
         where b.id=$1 and cr.id=$2 and b.lead_id=$5`,
        [review.brief_id, review.receipt_id, owner, id, source.lead.id],
        db,
      );
      if (!saved) return unavailable();
      const scope = scopeSchema.parse(saved.scope);
      return {
        kind: "saved" as const,
        receipt: review.receipt_id,
        company: source.lead.name,
        scope,
        blockers: missingScope(scope),
      };
    }
    if (!review.sealed || action === "receipt") return unavailable();
    if (action === "cancel") {
      await db.query(
        "update consultation_scope_reviews set state='cancelled',sealed=null where id=$1",
        [id],
      );
      return { kind: "cancelled" as const };
    }
    const pending = sealed.parse(openPreview(key(source, id), review.sealed));
    if (pending.stamp !== source.stamp || pending.company !== source.lead.name)
      return unavailable();
    await assertNoScope(db, source.lead.id);
    const blockers = missingScope(pending.scope);
    if (!action)
      return {
        kind: "preview" as const,
        company: pending.company,
        code: source.code,
        scope: pending.scope,
        blockers,
      };
    const brief = await saveBrief(
      source.current.auth,
      { leadId: source.lead.id, scope: pending.scope, version: 0, receiptId: id },
      db,
    );
    const committed = await queryOne<{ receipt_id: string }>(
      `update consultation_scope_reviews set state='saved',sealed=null,brief_id=$2,
       receipt_id=(select id from command_receipts where idempotency_key=$1::uuid::text and actor_id=$3 and scope='sales.brief')
       where id=$1 and state='pending' and expires_at>clock_timestamp() returning receipt_id`,
      [id, brief.id, owner],
      db,
    );
    if (!committed) return unavailable();
    return {
      kind: "saved" as const,
      receipt: committed.receipt_id,
      company: pending.company,
      scope: pending.scope,
      blockers,
    };
  });
}

export async function verifyConsultationScope(owner: string, receipt: string) {
  if (!consultationScopesEnabled()) return unavailable();
  const row = await queryOne<{ id: string }>(
    "select id from consultation_scope_reviews where owner_id=$1 and receipt_id=$2 and state='saved'",
    [owner, receipt],
  );
  if (!row) return unavailable();
  const result = await reviewConsultationScope(owner, row.id, "receipt");
  return result.kind === "saved" ? result : unavailable();
}
