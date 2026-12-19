import { isGuidedSalesOwner } from "@/server/mcp/guided-sales-owner.server";
import { AdminError } from "@/lib/admin/errors";
import { leadConfig } from "@/server/mcp/lead-draft-access.server";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { scopeSchema, type Scope } from "@/lib/sales-scope";
import { readQuoteBusinessUnit } from "@/lib/quote-business-units";
import type { Profile, Quote } from "@/lib/types";
import {
  loadAuthorizationForProfile,
  loadProfileAuthorizations,
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { query, queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { denied } from "./sales-brief.server";
import { officialEnabled } from "./quotation-draft.server";
import { salesDigestSql } from "./sales-guard.server";
import type { OfficialDocument } from "./quotation-pdf.server";
import { guidedQuoteSubjects, type GuidedQuoteSubject } from "./guided-quote-subject.server";

export const GUIDED_PDF_SCOPE = "sales.guided_quotation.pdf";
const commercial = `encode(sha256(convert_to(jsonb_build_array(q.id,q.number,q.created_by,q.approved_by,q.lead_id,q.client_id,q.account_id,q.deal_id,q.contact_id,q.currency,q.total_value,q.line_items,q.valid_until,q.quote_template_id,q.business_unit,q.cover_text,q.assumptions,q.payment_terms,q.terms_and_conditions,q.document_sections,q.parent_quote_id)::text,'UTF8')),'hex')`;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export function guidedQuotationPdfEnabled() {
  return officialEnabled() && process.env.CLIENTOPS_GUIDED_QUOTE_PDFS === "true";
}
type Source = {
  auth: RequestAuthorization;
  quote: Quote & { sales_brief_id: string; business_unit: string; quote_template_id: string };
  subject: GuidedQuoteSubject;
  scope: Scope;
  approvedDigest: string;
  decisionReceipt: string;
  approvalId: string;
};
export type GuidedPdfResult = {
  status: "ready" | "converted";
  document: OfficialDocument;
  digest: string;
  decision: string;
  number: string;
  receipt?: string;
  pdf?: Buffer;
  url: string;
  officialStatus?: string;
  issued?: boolean;
};
type Stored = {
  quote_id: string;
  official_status: string;
  issued: boolean;
  number: string;
  receipt: string;
  pdf_digest: string;
  commercial_digest: string;
  doc: OfficialDocument;
  bytes?: Buffer;
  company: string;
  lead_id: string;
  client_id: string | null;
  owner_id: string;
};
function isoDate(value: string | Date) {
  const raw =
    value instanceof Date
      ? [
          value.getFullYear(),
          String(value.getMonth() + 1).padStart(2, "0"),
          String(value.getDate()).padStart(2, "0"),
        ].join("-")
      : value;
  const match = /^\d{4}-\d{2}-\d{2}/.exec(raw);
  return match ? match[0] : raw;
}
function dateLabel(date: string | Date) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(isoDate(date) + "T00:00:00Z"));
}
function validDays(createdAt: string | Date, validUntil: string | Date) {
  const start = Date.parse(createdAt instanceof Date ? createdAt.toISOString() : createdAt),
    end = Date.parse(isoDate(validUntil) + "T00:00:00Z");
  return Math.max(1, Math.ceil((end - start) / 86400000));
}

type PdfInput = {
  quote: Quote & { sales_brief_id: string | null };
  scope: unknown;
  customer_name: string | null;
  digest: string;
  current_digest: string;
  template_id: string | null;
  current_version: boolean;
  decisions:
    | {
        id: string;
        assigned_to: string;
        requested_by: string;
        context_digest: string | null;
        receipt_id: string;
      }[]
    | null;
};

// Both the signed-in command and the action reader consume these exact
// review and receipt joins. Two rows are enough to detect ambiguity.
async function pdfInputs(db: Queryable, owner: string, ids: readonly string[]) {
  const { rows } = await db.query<PdfInput>(
    `select to_jsonb(q) quote,v.scope-'customer_name' scope,v.scope->>'customer_name' customer_name,
       r.digest,${salesDigestSql} current_digest,t.id template_id,
       (b.version=r.brief_version and r.replaces_id is not distinct from b.issued_quote_id
        and b.accepted_quote_id is null and q.valid_until >= (clock_timestamp() at time zone 'Asia/Singapore')::date) current_version,
       (select jsonb_agg(decision) from (
         select a.id,a.assigned_to,a.requested_by,a.context_data->>'sales_digest' context_digest,c.id receipt_id
         from human_approvals a join command_receipts c on c.scope='quote.guided_decision'
           and c.actor_id=a.assigned_to and c.idempotency_key=a.id::text and c.result is not null
           and c.result->>'quoteId'=q.id::text and c.result->>'approvalId'=a.id::text
           and c.result->>'decision'='approved'
         where a.approval_type='quote_send' and a.context_data->>'quote_id'=q.id::text and a.status='approved'
         order by a.decided_at desc limit 2
       ) decision) decisions
     from quotes q join sales_briefs b on b.id=q.sales_brief_id
     join sales_quote_reviews r on r.quote_id=q.id and r.brief_id=b.id
     join sales_brief_versions v on v.brief_id=r.brief_id and v.version=r.brief_version
     left join quote_templates t on t.id=q.quote_template_id and t.business_unit=q.business_unit and t.active
     where q.created_by=$1 and q.id=any($2::uuid[])`,
    [owner, ids],
  );
  return rows;
}

function verifiedSource(
  auth: RequestAuthorization,
  review: PdfInput,
  subject: GuidedQuoteSubject | undefined,
): Source {
  const owner = auth.actor.profileId;
  const { quote, decisions } = review;
  if (
    !subject ||
    quote.created_by !== owner ||
    !quote.sales_brief_id ||
    !quote.business_unit ||
    !quote.quote_template_id ||
    !quote.number ||
    !["approved", "sent", "viewed", "accepted", "expired"].includes(quote.status)
  )
    return denied();
  requireResolvedCapability(auth, "quotes.view", {
    resourceType: "quote",
    resourceId: quote.id,
    ownerProfileId: owner,
  });
  if (
    !review.template_id ||
    review.customer_name !== subject.name ||
    review.current_digest !== review.digest
  )
    return denied();
  const parsed = scopeSchema.safeParse(review.scope);
  if (!parsed.success || decisions?.length !== 1) return denied();
  const [decision] = decisions;
  if (
    quote.approved_by !== decision.assigned_to ||
    quote.approved_by === owner ||
    decision.requested_by !== owner ||
    decision.context_digest !== review.digest
  )
    return denied();
  requireResolvedCapability(auth, "approvals.view", {
    resourceType: "human_approval",
    resourceId: decision.id,
    ownerProfileId: decision.assigned_to,
  });
  requireResolvedCapability(auth, "quotes.view", {
    resourceType: "sales_brief",
    resourceId: quote.sales_brief_id,
    ownerProfileId: owner,
  });
  return {
    auth,
    quote: {
      ...quote,
      sales_brief_id: quote.sales_brief_id,
      business_unit: quote.business_unit,
      quote_template_id: quote.quote_template_id,
    },
    subject,
    scope: parsed.data,
    approvedDigest: review.digest,
    decisionReceipt: decision.receipt_id,
    approvalId: decision.id,
  };
}

async function sourceFor(db: Queryable, owner: string, id: string, lock = true): Promise<Source> {
  if (!guidedQuotationPdfEnabled()) return denied();
  const profile = await queryOne<Profile>(
    "select * from profiles where id=$1 and role='sales' and status='active'",
    [owner],
    db,
  );
  if (!profile) return denied();
  const auth = await loadAuthorizationForProfile(profile, db);
  if (lock)
    await db.query("select id from quotes where id=$1 and created_by=$2 for update", [id, owner]);
  const [input] = await pdfInputs(db, owner, [id]);
  if (!input) return denied();
  const subjects = await guidedQuoteSubjects(db, auth, [input.quote]);
  return verifiedSource(auth, input, subjects.get(id));
}

/** Read-only set projection. The caller already excluded stored PDFs. */
export async function readyPdfConversions(
  db: Queryable,
  ctx: RequestAuthorization,
  ids: readonly string[],
) {
  const ready = new Map<string, string>();
  const owner = leadConfig()?.owner;
  if (
    !ids.length ||
    !owner ||
    !guidedQuotationPdfEnabled() ||
    owner !== ctx.actor.profileId ||
    !isGuidedSalesOwner(ctx.session, owner)
  )
    return ready;
  const auth = (await loadProfileAuthorizations(db, [owner])).get(owner);
  if (!auth || auth.actor.role !== "sales" || auth.actor.status !== "active") return ready;
  const inputs = await pdfInputs(db, owner, ids);
  const subjects = await guidedQuoteSubjects(
    db,
    auth,
    inputs.map((input) => input.quote),
  );
  for (const input of inputs) {
    const { quote } = input;
    if (!input.current_version || quote.status !== "approved" || quote.issued_version_id) continue;
    try {
      const source = verifiedSource(auth, input, subjects.get(quote.id));
      documentFor(source);
      ready.set(quote.id, source.decisionReceipt);
    } catch (error) {
      if (!(error instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(error.code)))
        throw error;
    }
  }
  return ready;
}
function documentFor(source: Source): OfficialDocument {
  const q = source.quote,
    scope = source.scope,
    number = q.number,
    unit = readQuoteBusinessUnit(q.business_unit);
  if (
    !number ||
    !/^Q[0-9]{9}$/.test(number) ||
    !unit ||
    !q.valid_until ||
    !Array.isArray(q.line_items) ||
    !q.line_items.length
  )
    return denied();
  let cents = 0;
  const lines = q.line_items.map((line) => {
    if (!line || typeof line !== "object") return denied();
    const qty = Number(line.qty),
      rate = Number(line.unit_price),
      amount = Math.round(rate * 100) * qty;
    if (!Number.isSafeInteger(amount) || qty <= 0 || !Number.isInteger(qty) || rate < 0)
      return denied();
    cents += amount;
    return { service: line.service, description: line.description, qty, rate, total: amount / 100 };
  });
  const total = Number(q.total_value);
  if (cents <= 0 || !Number.isFinite(total) || cents !== Math.round(total * 100)) return denied();
  const rights = [...new Set(scope.deliverables.map((d) => d.rights.trim()).filter(Boolean))].join(
    "; ",
  );
  return {
    number,
    company: source.subject.name,
    title: scope.title,
    unit,
    currency: q.currency,
    total,
    validDays: validDays(q.created_at, q.valid_until),
    validity: "Valid until " + dateLabel(q.valid_until),
    payment: q.payment_terms?.trim() || "To be confirmed",
    rights: rights || "As stated in the approved scope.",
    exclusions: scope.exclusions.trim() || "None specified.",
    lines,
  };
}
async function storedRecords(db: Queryable, sources: readonly Source[], includeBytes: boolean) {
  if (!sources.length) return [];
  return query<Stored>(
    `select g.quote_id,q.status official_status,q.issued_version_id is not null issued,q.number,g.snapshot doc,g.conversion_receipt receipt,g.pdf_digest,g.commercial_digest${includeBytes ? ",g.pdf bytes" : ""},g.lead_id,g.client_id,g.owner_id
     from unnest($1::uuid[], $2::text[], $4::text[], $5::text[], $6::uuid[]) requested(quote_id,approved_by,owner_id,digest,decision_receipt)
     join guided_quotation_pdfs g on g.quote_id=requested.quote_id
     join quotes q on q.id=g.quote_id and q.created_by=g.owner_id and q.approved_by=requested.approved_by
     join command_receipts c on c.id=g.conversion_receipt and c.actor_id=g.owner_id and c.scope=$3 and c.idempotency_key=g.quote_id::text
       and c.result->>'quoteId'=g.quote_id::text and c.result->>'digest'=g.approved_digest and c.result->>'pdf'=g.pdf_digest
       and c.result->>'decision'=g.decision_receipt::text
       and c.result->>'commercial'=g.commercial_digest and c.result->>'snapshot'=encode(sha256(convert_to(g.snapshot::text,'UTF8')),'hex')
     where g.owner_id=requested.owner_id and g.approved_digest=requested.digest and g.decision_receipt=requested.decision_receipt
       and g.commercial_digest=${commercial}`,
    [
      sources.map(({ quote }) => quote.id),
      sources.map(({ quote }) => quote.approved_by),
      GUIDED_PDF_SCOPE,
      sources.map(({ quote }) => quote.created_by),
      sources.map(({ approvedDigest }) => approvedDigest),
      sources.map(({ decisionReceipt }) => decisionReceipt),
    ],
    db,
  );
}

async function storedRecord(db: Queryable, source: Source, includeBytes: boolean) {
  const q = source.quote;
  const [record] = await storedRecords(db, [source], includeBytes);
  if (!record) {
    if (await queryOne("select 1 from guided_quotation_pdfs where quote_id=$1", [q.id], db))
      return denied();
    return null;
  }
  return validateStoredRecord(source, record);
}

function validateStoredRecord(source: Source, record: Stored) {
  const q = source.quote;
  const doc = record.doc;
  const subjectMatches =
    source.subject.kind === "lead"
      ? record.lead_id === source.subject.id && record.client_id === null
      : record.lead_id === null && record.client_id === source.subject.id;
  if (
    !subjectMatches ||
    doc.number !== record.number ||
    doc.company !== source.subject.name ||
    doc.total !== Number(q.total_value) ||
    doc.currency !== q.currency ||
    doc.title !== source.scope.title
  )
    return denied();
  return record;
}
export async function verifiedGuidedPdf(db: Queryable, owner: string, id: string, lock: boolean) {
  const source = await sourceFor(db, owner, id, lock);
  const stored = await storedRecord(db, source, false);
  if (!stored) return denied();
  return projectVerifiedPdf(source, stored);
}

function projectVerifiedPdf(source: Source, stored: Stored) {
  if (!isDeepStrictEqual(documentFor(source), stored.doc)) return denied();
  // Older internal PDFs predate the full issued terms. Project the commercial
  // fields from the digest-verified approval for the browser and final file.
  const items = source.scope.deliverables;
  const describe = (kind: "included" | "excluded") =>
    items
      .filter((d) => d.kind === kind)
      .map((d) => `${d.quantity} × ${d.service} · ${d.description}`)
      .join("; ");
  const rights = [
    ...new Set(
      items
        .filter((d) => d.kind !== "excluded")
        .map((d) => d.rights.trim())
        .filter(Boolean),
    ),
  ];
  const document: OfficialDocument = {
    ...stored.doc,
    rights: rights.join("; ") || "As stated in the approved scope.",
    exclusions:
      [source.scope.exclusions.trim(), describe("excluded")].filter(Boolean).join("; ") ||
      "None specified.",
    included: describe("included"),
    terms: source.quote.terms_and_conditions?.trim() || "",
  };
  return { source, stored, document, validUntil: isoDate(source.quote.valid_until!) };
}

/** Match each stored PDF to the same verified source used by the browser. */
export async function verifiedGuidedPdfs(
  db: Queryable,
  auth: RequestAuthorization,
  ids: readonly string[],
) {
  const result = new Map<string, ReturnType<typeof projectVerifiedPdf>>();
  if (!ids.length || !guidedQuotationPdfEnabled()) return result;
  const owner = auth.actor.profileId;
  const inputs = await pdfInputs(db, owner, ids);
  const subjects = await guidedQuoteSubjects(
    db,
    auth,
    inputs.map(({ quote }) => quote),
  );
  const sources: Source[] = [];
  for (const input of inputs) {
    try {
      sources.push(verifiedSource(auth, input, subjects.get(input.quote.id)));
    } catch (error) {
      if (!isPdfDenied(error)) throw error;
    }
  }
  const records = await storedRecords(db, sources, false);
  const byQuote = new Map(records.map((record) => [record.quote_id, record]));
  for (const source of sources) {
    try {
      const stored = byQuote.get(source.quote.id);
      if (stored)
        result.set(
          source.quote.id,
          projectVerifiedPdf(source, validateStoredRecord(source, stored)),
        );
    } catch (error) {
      if (!isPdfDenied(error)) throw error;
    }
  }
  return result;
}

function isPdfDenied(error: unknown) {
  return error instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(error.code);
}

function result(source: Source, stored: Stored): GuidedPdfResult {
  return {
    status: "converted",
    number: stored.number,
    document: stored.doc,
    pdf: stored.bytes ? Buffer.from(stored.bytes) : undefined,
    digest: source.approvedDigest,
    decision: source.decisionReceipt,
    receipt: stored.receipt,
    url: "https://clientops-uat-20260930.vercel.app/api/guided-quotation-pdf?id=" + source.quote.id,
    officialStatus: stored.official_status,
    issued: stored.issued,
  };
}

export async function guidedQuotationPdf(
  owner: string,
  id: string,
  confirm?: { digest: string; expires: number },
  downloadOnly = false,
): Promise<GuidedPdfResult> {
  return transaction(async (db) => {
    const source = await sourceFor(db, owner, id, !downloadOnly);
    const existing = await storedRecord(db, source, downloadOnly);
    if (existing) return result(source, existing);
    if (downloadOnly || source.quote.status !== "approved" || source.quote.issued_version_id)
      return denied();
    const doc = documentFor(source);
    const url =
      "https://clientops-uat-20260930.vercel.app/api/guided-quotation-pdf?id=" + source.quote.id;
    if (!confirm)
      return {
        status: "ready",
        document: doc,
        digest: source.approvedDigest,
        decision: source.decisionReceipt,
        number: doc.number,
        url,
      };
    if (
      confirm.digest !== source.approvedDigest ||
      !Number.isSafeInteger(confirm.expires) ||
      Date.now() >= confirm.expires ||
      confirm.expires > Date.now() + 3600000
    )
      return denied();
    const ticket = await claimCommandReceipt(db, {
      actorId: owner,
      scope: GUIDED_PDF_SCOPE,
      idempotencyKey: source.quote.id,
      payload: {
        quote: source.quote.id,
        digest: source.approvedDigest,
        decision: source.decisionReceipt,
      },
    });
    if (ticket.kind === "replay") {
      const replay = await storedRecord(db, source, false);
      return replay ? result(source, replay) : denied();
    }
    const { renderOfficialPdf } = await import("./quotation-pdf.server");
    const bytes = await renderOfficialPdf(doc);
    const inserted = await queryOne<{ commercial_digest: string; snapshot_hash: string }>(
      `insert into guided_quotation_pdfs(quote_id,owner_id,lead_id,client_id,decision_receipt,conversion_receipt,approved_digest,commercial_digest,snapshot,pdf,pdf_digest)
       select q.id,$2,$3,$4,$5,$6,$7,${commercial},$8::jsonb,$9,$10 from quotes q
       where q.id=$1 and q.created_by=$2 and q.approved_by=$11 and q.status='approved' and q.issued_version_id is null
         and clock_timestamp()<to_timestamp($12::double precision/1000)
       returning commercial_digest,encode(sha256(convert_to(snapshot::text,'UTF8')),'hex') snapshot_hash`,
      [
        source.quote.id,
        owner,
        source.subject.kind === "lead" ? source.subject.id : null,
        source.subject.kind === "client" ? source.subject.id : null,
        source.decisionReceipt,
        ticket.id,
        source.approvedDigest,
        JSON.stringify(doc),
        bytes,
        hash(bytes),
        source.quote.approved_by,
        confirm.expires,
      ],
      db,
    );
    if (!inserted) return denied();
    await completeCommandReceipt(db, ticket.id, {
      quoteId: source.quote.id,
      digest: source.approvedDigest,
      decision: source.decisionReceipt,
      commercial: inserted.commercial_digest,
      pdf: hash(bytes),
      snapshot: inserted.snapshot_hash,
    });
    const record = await storedRecord(db, source, false);
    if (!record) return denied();
    return result(source, record);
  });
}
