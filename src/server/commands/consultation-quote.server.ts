import { randomUUID } from "node:crypto";
import { visible } from "@/server/native-ops/briefing-access.server";
import { lockOutcomeGrant, recheckCallbackScope } from "./callback-outcomes.server";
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
import {
  calculateSalesOffer,
  draftInput,
  missingScope,
  money,
  scopeSchema,
} from "@/lib/sales-scope";
import { requireResolvedCapability } from "@/server/auth/authorization.server";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { unavailable } from "@/server/repositories/campaign-sessions";
import { conversionScopeSource } from "./consultation-conversion.server";
import { consultationScopesEnabled } from "./consultation-scope.server";
import { openPreview, previewKey, sealPreview } from "./draft-preview.server";
import { saveBrief } from "./sales-brief.server";
import { salesCatalog, saveSalesQuote } from "./sales-quote.server";
import { eligibleReviewer, lockTablesSql } from "./sales-guard.server";

export const consultationQuotesEnabled = () =>
  consultationScopesEnabled() && process.env.CLIENTOPS_CONSULTATION_QUOTES === "true";
const detail = z.string().trim().min(1).max(1500);
const receiptInput = z.strictObject({ scope_receipt: z.uuid() });
export const consultationRevisionInput = receiptInput.extend({
  audience: detail,
  timeline: detail,
  kpi: detail,
  budget: money,
  billable: z
    .array(z.enum(["WhatsApp invitation", "WhatsApp reminder"]))
    .min(1)
    .max(2)
    .refine((items) => new Set(items).size === items.length),
});
const customRate = z.strictObject({ amount: money, reason: z.string().trim().min(1).max(500) });
export const consultationQuoteInput = receiptInput.extend({
  template: z.string().trim().min(1).max(200),
  payment_terms: z.string().trim().min(1).max(800),
  valid_until: z.iso.date(),
  invitation_custom_rate: customRate.optional(),
  reminder_custom_rate: customRate.optional(),
});
const proposal = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("revision"), input: consultationRevisionInput }),
  z.strictObject({ kind: z.literal("quote"), input: consultationQuoteInput }),
]);
type Proposal = z.infer<typeof proposal>;
const snapshot = z.strictObject({
  proposal,
  version: z.int().positive(),
  stamp: z.string(),
  fingerprint: z.string(),
});

async function sourceFor(owner: string, receipt: string, db: Queryable) {
  if (!consultationQuotesEnabled()) return unavailable();
  const original = await queryOne<{
    brief_id: string;
    conversion_receipt_id: string;
    consent_digest: string;
  }>(
    `select r.brief_id,r.conversion_receipt_id,r.consent_digest
     from consultation_scope_reviews r join command_receipts cr on cr.id=r.receipt_id
       and cr.scope='sales.brief' and cr.actor_id=r.owner_id and cr.idempotency_key=r.id::text
       and cr.result->>'id'=r.brief_id::text
     where r.owner_id=$1 and r.receipt_id=$2 and r.state='saved'`,
    [owner, receipt],
    db,
  );
  if (!original) return unavailable();
  const source = await conversionScopeSource(owner, original.conversion_receipt_id, db);
  if (source.current.binding !== original.consent_digest) return unavailable();
  const brief = await queryOne<{
    id: string;
    version: number;
    scope: unknown;
    customer_name: string;
  }>(
    `select b.id,b.version,v.scope-'customer_name' as scope,v.scope->>'customer_name' as customer_name
     from sales_briefs b join sales_brief_versions v on v.brief_id=b.id and v.version=b.version
     where b.id=$1 and b.lead_id=$2 for update of b`,
    [original.brief_id, source.lead.id],
    db,
  );
  if (!brief || brief.customer_name !== source.lead.name) return unavailable();
  requireResolvedCapability(source.current.auth, "quotes.view", {});
  const hasQuote = !!(await queryOne(
    "select 1 from quotes where sales_brief_id=$1 or lead_id=$2 limit 1",
    [brief.id, source.lead.id],
    db,
  ));
  return { ...source, brief: { ...brief, scope: scopeSchema.parse(brief.scope) }, hasQuote };
}
type Source = Awaited<ReturnType<typeof sourceFor>>;
const key = (s: Source, id: string) =>
  previewKey(s.current.c.key, ["consultation-pricing", s.current.c.owner, s.current.binding, id]);
export async function consultationQuoteReadiness(owner: string, receipt: string) {
  return transaction(async (db) => {
    const s = await sourceFor(owner, receipt, db);
    const blockers = missingScope(s.brief.scope);
    return {
      company: s.lead.name,
      version: s.brief.version,
      scope: s.brief.scope,
      blockers,
      status: s.hasQuote ? "existing_quote" : blockers.length ? "blocked" : "ready",
    };
  });
}

async function preview(s: Source, request: Proposal, id: string, db: Queryable) {
  const original = s.brief.scope;
  if (s.hasQuote) return { status: "existing_quote" as const };
  if (request.kind === "revision") {
    const { audience, timeline, kpi, budget, billable } = request.input;
    const scope = scopeSchema.parse({
      ...original,
      audience,
      timeline,
      kpi,
      budget,
      deliverables: original.deliverables.map((item) => ({
        ...item,
        kind: billable.some((service) => service === item.service)
          ? "priced"
          : item.kind === "priced"
            ? "included"
            : item.kind,
      })),
    });
    if (missingScope(scope).length) return unavailable();
    return { status: "preview" as const, kind: "revision" as const, scope, original };
  }
  const blockers = missingScope(original);
  if (blockers.length) return { status: "blocked" as const, blockers };
  requireResolvedCapability(s.current.auth, "quotes.create", {});
  const catalog = await salesCatalog(s.current.auth, db);
  const templates = catalog.templates.filter((t) => t.name === request.input.template);
  if (templates.length !== 1)
    return { status: "choose_template" as const, templates: catalog.templates.map((t) => t.name) };
  const template = templates[0];
  const input = request.input;
  const missingRates: string[] = [];
  const prices = original.deliverables
    .filter((item) => item.kind === "priced")
    .map((item) => {
      const candidates = catalog.rates.filter(
        (rate) =>
          rate.currency === original.currency &&
          rate.service.trim().toLowerCase() === item.service.trim().toLowerCase() &&
          rate.unit_price !== null,
      );
      if (candidates.length === 1) {
        const rate = candidates[0];
        return {
          rateId: rate.id,
          expectedRate: Number(rate.unit_price),
          unitPrice: null,
          discount: 0,
          reason: "",
        };
      }
      const custom =
        item.service === "WhatsApp invitation"
          ? input.invitation_custom_rate
          : item.service === "WhatsApp reminder"
            ? input.reminder_custom_rate
            : undefined;
      if (candidates.length > 1 || !custom) {
        missingRates.push(item.service);
        return null;
      }
      return { rateId: null, unitPrice: custom.amount, discount: 0, reason: custom.reason };
    });
  if (missingRates.length) return { status: "rates_need_review" as const, items: missingRates };
  const date = await queryOne<{ today: string }>(
    "select (clock_timestamp() at time zone coalesce(timezone,'Asia/Singapore'))::date::text today from profiles where id=$1",
    [s.current.c.owner],
    db,
  );
  if (!date || input.valid_until < date.today) return unavailable();
  const draft = draftInput.parse({
    briefId: s.brief.id,
    version: s.brief.version,
    templateId: template.id,
    prices,
    paymentTerms: input.payment_terms,
    validUntil: input.valid_until,
    overBudget: false,
    receiptId: id,
  });
  const offer = calculateSalesOffer(original, draft.prices, catalog.rates);
  if (offer.aboveBudget) return { status: "over_budget" as const, total: offer.total };
  return {
    status: "preview" as const,
    kind: "quote" as const,
    draft,
    offer,
    template: template.name,
    currency: original.currency,
  };
}

export const prepareConsultationPricing = reviewPreparation(
  async (owner: string, raw: Proposal, guard) => {
    const request = proposal.parse(raw);
    return transaction(async (db) => {
      if (guard) await db.query("set transaction isolation level read committed");
      const s = await sourceFor(owner, request.input.scope_receipt, db);
      const initialId = randomUUID();
      const result = await preview(s, request, initialId, db);
      // The quote draft carries its review UUID as the future command receipt
      // key. Reconstruct that field for each persisted preview, never compare
      // the throwaway UUID generated for a fresh calculation.
      const content = (id: string) =>
        result.status === "preview" && result.kind === "quote"
          ? { ...result, draft: { ...result.draft, receiptId: id } }
          : result;
      const kind = request.kind === "quote" ? "pricing" : "revision";
      const choice =
        guard &&
        (await checkCommercialReview(
          db,
          s.current,
          guard,
          kind,
          s.brief.id,
          consultationPreparationStep(
            owner,
            kind,
            s.brief.id,
            request.input.scope_receipt,
            s.brief.version,
          ),
          (pending) => {
            const prior = snapshot.parse(openPreview(key(s, pending.id), pending.sealed));
            if (
              pending.scope_receipt_id !== request.input.scope_receipt ||
              prior.stamp !== s.stamp ||
              prior.proposal.kind !== request.kind ||
              prior.version !== s.brief.version
            )
              return unavailable();
            return (
              isDeepStrictEqual(prior.proposal, request) &&
              isDeepStrictEqual(
                JSON.parse(prior.fingerprint),
                JSON.parse(JSON.stringify(content(pending.id))),
              )
            );
          },
        ));
      if (choice && !("id" in choice)) return choice;
      if (guard) {
        const { auth } = await recheckCallbackScope(db, s.current, s.row, s.lead.id);
        if (!visible(auth, "sales_brief", s.brief.id)) return unavailable();
        requireResolvedCapability(auth, "quotes.view", {});
        if (request.kind === "quote") {
          requireResolvedCapability(auth, "quotes.create", {});
          requireResolvedCapability(auth, "quotes.create", {
            resourceType: "sales_brief",
            resourceId: s.brief.id,
            ownerProfileId: owner,
          });
        }
        await lockOutcomeGrant(db, owner);
      }
      if (result.status !== "preview") return result;
      const response = (id: string, expires: Date) => ({
        ...reviewLink(s.current.c.origin, "/api/consultation-quote-review", id, expires),
        kind: request.kind,
      });
      if (choice?.status === "reuse") {
        if (!(await reviewStillLive(db, owner, kind, s.brief.id, choice.id)))
          return reviewStopped("gone");
        return response(choice.id, choice.expires_at);
      }
      const id = choice?.id ?? initialId;
      if (!(await supersedeCommercialReview(db, owner, kind, s.brief.id, choice)))
        return reviewStopped("gone");
      const review = await queryOne<{ expires_at: Date }>(
        `insert into consultation_quote_reviews(id,owner_id,brief_id,scope_receipt_id,consent_digest,kind,sealed,expires_at)
       values($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+interval '1 hour') returning expires_at`,
        [
          id,
          owner,
          s.brief.id,
          request.input.scope_receipt,
          s.current.binding,
          request.kind,
          sealPreview(key(s, id), {
            proposal: request,
            version: s.brief.version,
            stamp: s.stamp,
            fingerprint: JSON.stringify(content(id)),
          }),
        ],
        db,
      );
      if (!review) return unavailable();
      if (guard) await lockOutcomeGrant(db, owner);
      return response(id, review.expires_at);
    });
  },
);

async function savedResult(
  s: Source,
  id: string,
  receipt: string,
  kind: Proposal["kind"],
  db: Queryable,
) {
  const scope = kind === "revision" ? "sales.brief" : "sales.quote";
  const record = await queryOne<{ result: { id: string; version?: number; total?: number } }>(
    "select result from command_receipts where id=$1 and actor_id=$2 and scope=$3 and idempotency_key=$4",
    [receipt, s.current.c.owner, scope, id],
    db,
  );
  if (!record?.result) return unavailable();
  if (kind === "revision") {
    if (record.result.id !== s.brief.id) return unavailable();
    return {
      status: "saved" as const,
      kind,
      receipt,
      version: record.result.version,
      company: s.lead.name,
    };
  }
  const quote = await queryOne<{
    status: string;
    number: string | null;
    currency: string;
    issued_version_id: string | null;
  }>(
    "select status,number,currency,issued_version_id from quotes where id=$1 and sales_brief_id=$2 and created_by=$3",
    [record.result.id, s.brief.id, s.current.c.owner],
    db,
  );
  if (!quote) return unavailable();
  requireResolvedCapability(s.current.auth, "quotes.view", {
    resourceType: "quote",
    resourceId: record.result.id,
    ownerProfileId: s.current.c.owner,
  });
  const reviewer = await eligibleReviewer(db, s.current.c.owner, record.result.id);
  return {
    status: "saved" as const,
    kind,
    receipt,
    company: s.lead.name,
    total: record.result.total,
    quote_status: quote.status,
    issued: Boolean(quote.issued_version_id),
    currency: quote.currency,
    next_step:
      quote.status !== "draft"
        ? "Check the current quotation status"
        : reviewer
          ? "Request manager approval through ClientOps"
          : "Assign an eligible reviewer before requesting manager approval",
  };
}

export async function reviewConsultationPricing(
  owner: string,
  id: string,
  action?: "save" | "cancel" | "receipt",
) {
  return transaction(async (db) => {
    if (!consultationQuotesEnabled()) return unavailable();
    const target = await queryOne<{ scope_receipt_id: string }>(
      "select scope_receipt_id from consultation_quote_reviews where id=$1 and owner_id=$2",
      [id, owner],
      db,
    );
    if (!target) return unavailable();
    let s = await sourceFor(owner, target.scope_receipt_id, db);
    const review = await queryOne<{
      state: string;
      kind: Proposal["kind"];
      sealed: string | null;
      receipt_id: string | null;
      expires_at: Date;
    }>(
      `select state,kind,sealed,receipt_id,expires_at from consultation_quote_reviews where id=$1 and owner_id=$2
       and brief_id=$3 and consent_digest=$4 and (state='saved' or (state='pending' and expires_at>clock_timestamp())) for update`,
      [id, owner, s.brief.id, s.current.binding],
      db,
    );
    if (!review) return unavailable();
    if (review.state === "saved" && review.receipt_id)
      return savedResult(s, id, review.receipt_id, review.kind, db);
    if (!review.sealed || action === "receipt") return unavailable();
    if (action === "cancel") {
      await db.query(
        "update consultation_quote_reviews set state='cancelled',sealed=null where id=$1",
        [id],
      );
      return { status: "cancelled" as const };
    }
    if (action === "save" && review.kind === "quote") {
      await db.query(lockTablesSql("pricing_templates, quote_templates, quotes"));
      // Permission, consent or campaign access can end during that wait.
      s = await sourceFor(owner, target.scope_receipt_id, db);
    }
    const stored = snapshot.parse(openPreview(key(s, id), review.sealed));
    if (
      stored.version !== s.brief.version ||
      stored.stamp !== s.stamp ||
      stored.proposal.kind !== review.kind
    )
      return unavailable();
    const fresh = await preview(s, stored.proposal, id, db);
    if (fresh.status !== "preview" || JSON.stringify(fresh) !== stored.fingerprint)
      return unavailable();
    if (!action)
      return {
        ...fresh,
        company: s.lead.name,
        expires: new Date(review.expires_at).getTime(),
      };
    const receiptScope = fresh.kind === "revision" ? "sales.brief" : "sales.quote";
    if (fresh.kind === "revision")
      await saveBrief(
        s.current.auth,
        { briefId: s.brief.id, scope: fresh.scope, version: s.brief.version, receiptId: id },
        db,
      );
    else await saveSalesQuote(s.current.auth, fresh.draft, db);
    const saved = await queryOne<{ receipt_id: string }>(
      `update consultation_quote_reviews set state='saved',sealed=null,
       receipt_id=(select id from command_receipts where idempotency_key=$1::uuid::text and actor_id=$2 and scope=$3)
       where id=$1 and state='pending' and expires_at>clock_timestamp() returning receipt_id`,
      [id, owner, receiptScope],
      db,
    );
    if (!saved) return unavailable();
    return savedResult(s, id, saved.receipt_id, review.kind, db);
  });
}

export async function verifyConsultationPricing(owner: string, receipt: string) {
  if (!consultationQuotesEnabled()) return unavailable();
  const row = await queryOne<{ id: string }>(
    "select id from consultation_quote_reviews where owner_id=$1 and receipt_id=$2 and state='saved'",
    [owner, receipt],
  );
  if (!row) return unavailable();
  return reviewConsultationPricing(owner, row.id, "receipt");
}
