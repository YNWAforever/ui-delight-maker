import { createHash } from "node:crypto";
import { AdminError } from "@/lib/admin/errors";
import { transaction, queryOne, type Queryable } from "@/server/db/neon.server";
import { requireResolvedCapability } from "@/server/auth/authorization.server";
import { createLead } from "@/server/repositories/leads";
import { createQuote, updateQuoteLifecycle } from "@/server/repositories/quotes";
import { readQuoteBusinessUnit } from "@/lib/quote-business-units";
import { QuoteCreateSchema } from "@/lib/operations/input-schemas";
import { denied } from "./sales-brief.server";
import { conversionSource, officialEnabled, readConversionSource } from "./quotation-draft.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import type { OfficialDocument } from "./quotation-pdf.server";
import { commercialDigestSql as commercial } from "./sales-guard.server";

const scope = "sales.quotation.convert";
type Source = Awaited<ReturnType<typeof conversionSource>>;
type Confirm = { digest: string; expires: number };
type Result = {
  status: "ready" | "converted";
  document: OfficialDocument;
  digest: string;
  number?: string;
  receipt?: string;
  pdf?: Buffer;
  decision: string;
  url: string;
};
type Stored = {
  quote_id: string;
  official_status: string;
  issued: boolean;
  number: string;
  currency: string;
  total_value: number;
  converted_at: string;
  receipt: string;
  doc: OfficialDocument;
  bytes?: Buffer;
  company: string;
  lead_id: string;
  assigned_to: string;
};
export type OfficialConversionRead =
  | { state: "ready" }
  | {
      state: "converted";
      id: string;
      number: string;
      status: string;
      currency: string;
      total: number;
      conversionReceipt: string;
      convertedAt: string;
    }
  | { state: "unavailable" };
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const download = (source: Source) => source.origin + "/api/quotation-pdf?id=" + source.q.id;
const snapshot = (s: Source, number: string): OfficialDocument => {
  const o = s.q.offer,
    unit = readQuoteBusinessUnit(o.business_unit);
  if (!unit || !o.lines.length || !o.company.trim()) return denied();
  let cents = 0;
  const lines = o.lines.map((l) => {
    const amount = Math.round(l.net * 100) * l.quantity;
    if (
      !Number.isSafeInteger(amount) ||
      amount < 0 ||
      !Number.isInteger(l.quantity) ||
      l.quantity <= 0 ||
      amount !== Math.round(l.total * 100)
    )
      return denied();
    cents += amount;
    return {
      service: l.service,
      description: l.description,
      qty: l.quantity,
      rate: l.net,
      total: l.total,
    };
  });
  if (cents <= 0 || cents !== Math.round(o.total * 100)) return denied();
  return {
    number,
    company: o.company,
    title: o.title,
    unit,
    currency: o.currency,
    total: o.total,
    validDays: o.valid_days,
    payment: o.payment_terms,
    rights: o.rights,
    exclusions: o.exclusions,
    lines,
  };
};
export async function stored(db: Queryable, s: Source, includeBytes: boolean) {
  const v = await queryOne<Stored>(
    `select q.id quote_id,q.status as official_status,q.issued_version_id is not null as issued,
 q.number,q.currency,q.total_value,m.created_at converted_at,l.company_name company,l.assigned_to,l.id lead_id,
 m.snapshot doc,m.conversion_receipt receipt${includeBytes ? ",m.pdf as bytes" : ""}
 from official_quotation_conversions m join quotes q on q.id=m.quote_id and q.created_by=m.owner_id and q.approved_by=$4 and q.lead_id=m.lead_id
 join leads l on l.id=m.lead_id and l.assigned_to=m.owner_id
 join command_receipts c on c.id=m.conversion_receipt and c.actor_id=m.owner_id and c.scope=$5 and c.idempotency_key=m.draft_id::text
 and c.result->>'quote'=m.quote_id::text and c.result->>'digest'=m.approved_digest and c.result->>'pdf'=m.pdf_digest
 and c.result->>'commercial'=m.commercial_digest and c.result->>'snapshot'=encode(sha256(convert_to(m.snapshot::text,'UTF8')),'hex')
 where m.draft_id=$1 and m.owner_id=$2 and m.approved_digest=$3 and m.decision_receipt=$6
 and m.commercial_digest=${commercial} and q.status in ('approved','sent','viewed','accepted','expired')`,
    [s.q.id, s.auth.actor.profileId, s.q.digest, s.q.reviewer_id, scope, s.q.decision_receipt],
    db,
  );
  if (!v) {
    if (
      await queryOne("select 1 from official_quotation_conversions where draft_id=$1", [s.q.id], db)
    )
      return denied();
    return null;
  }
  if (v.company !== s.q.offer.company || v.doc.number !== v.number || v.doc.company !== v.company)
    return denied();
  for (const [cap, resourceType, resourceId] of [
    ["quotes.view", "quote", v.quote_id],
    ["leads.view", "lead", v.lead_id],
  ] as const)
    requireResolvedCapability(s.auth, cap, {
      resourceType,
      resourceId,
      ownerProfileId: v.assigned_to,
    });
  return v;
}
function result(s: Source, v: Stored): Result {
  return {
    status: "converted",
    number: v.number,
    document: v.doc,
    pdf: v.bytes ? Buffer.from(v.bytes) : undefined,
    digest: s.q.digest,
    decision: s.q.decision_receipt!,
    receipt: v.receipt,
    url: download(s),
  };
}
async function prepare(db: Queryable, s: Source, lock = true) {
  const { auth, q } = s,
    owner = auth.actor.profileId;
  requireResolvedCapability(auth, "leads.create", { ownerProfileId: owner });
  requireResolvedCapability(auth, "quotes.create", { ownerProfileId: owner });
  const template = await queryOne(
    `select id from quote_templates where id=$1 and business_unit=$2 and active${lock ? " for share" : ""}`,
    [q.offer.template_id, q.offer.business_unit],
    db,
  );
  if (!template) return denied();
  // A matching CRM account must be reconciled deliberately. Never auto-link by name.
  if (lock) {
    await db.query("select pg_advisory_xact_lock(hashtext($1))", [owner + ":sales-intake"]);
    await db.query("select pg_advisory_xact_lock(hashtext(lower(trim($1::text))))", [
      q.offer.company,
    ]);
  }
  if (
    await queryOne(
      `select 1 from (select company_name from leads union all select company_name from clients) t
   where lower(regexp_replace(trim(company_name),'[[:space:]]+',' ','g'))=lower(regexp_replace(trim($1::text),'[[:space:]]+',' ','g')) limit 1`,
      [q.offer.company],
      db,
    )
  )
    return denied();
  return snapshot(s, "");
}

export async function readOfficialConversion(
  db: Queryable,
  owner: string,
  draftId: string,
): Promise<OfficialConversionRead> {
  try {
    const source = await readConversionSource(db, owner, draftId);
    if (source.q.status !== "approved") return { state: "unavailable" };
    const record = await stored(db, source, false);
    if (!record) {
      await prepare(db, source, false);
      return { state: "ready" };
    }
    return {
      state: "converted",
      id: record.quote_id,
      number: record.number,
      status: record.official_status,
      currency: record.currency,
      total: Number(record.total_value),
      conversionReceipt: record.receipt,
      convertedAt: new Date(record.converted_at).toISOString(),
    };
  } catch (error) {
    if (error instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(error.code))
      return { state: "unavailable" };
    throw error;
  }
}

export async function conversion(
  owner: string,
  id: string,
  confirm?: Confirm,
  downloadOnly = false,
): Promise<Result> {
  return transaction(async (db) => {
    const s = await conversionSource(db, owner, id);
    const q = s.q;
    if (q.status !== "approved" || !q.decision_receipt || !q.reviewer_id) return denied();
    const existing = await stored(db, s, downloadOnly);
    if (existing) return result(s, existing);
    if (downloadOnly) return denied();
    const doc = await prepare(db, s);
    if (!confirm)
      return {
        status: "ready",
        document: doc,
        digest: q.digest,
        decision: q.decision_receipt,
        url: download(s),
      };
    if (
      confirm.digest !== q.digest ||
      !Number.isSafeInteger(confirm.expires) ||
      Date.now() >= confirm.expires ||
      confirm.expires > Date.now() + 3600000
    )
      return denied();
    const ticket = await claimCommandReceipt(db, {
      actorId: owner,
      scope,
      idempotencyKey: q.id,
      payload: { draft: q.id, digest: q.digest, decision: q.decision_receipt },
    });
    if (ticket.kind !== "new") return denied();
    // The browser explicitly confirms one minimal lead. Never transfer contact data or internal notes.
    const lead = await createLead(
      { company_name: doc.company, source: "manual", assigned_to: owner },
      db,
    );
    const fields = QuoteCreateSchema.parse({
      lead_id: lead.id,
      quote_template_id: q.offer.template_id,
      currency: doc.currency,
      total_value: doc.total,
      valid_until: null,
      line_items: doc.lines.map((l, i) => ({
        id: "line-" + i,
        service: l.service,
        description: l.description,
        qty: l.qty,
        unit_price: l.rate,
      })),
      cover_text: doc.title,
      payment_terms: doc.payment,
      assumptions: [
        "Usage rights — " + doc.rights,
        "Exclusions — " + doc.exclusions,
        "Valid for " + doc.validDays + " days from authorized issuance.",
      ].join("\n"),
      terms_and_conditions: null,
    });
    const draft = await createQuote(
      { ...fields, created_by: owner, terms_and_conditions: null },
      db,
    );
    if (
      !draft.number ||
      draft.business_unit !== doc.unit ||
      draft.quote_template_id !== q.offer.template_id ||
      Number(draft.total_value) !== doc.total
    )
      return denied();
    const official = await updateQuoteLifecycle(
      draft.id,
      { status: "approved", approved_by: q.reviewer_id },
      db,
    );
    if (
      official.status !== "approved" ||
      official.approved_by !== q.reviewer_id ||
      official.issued_version_id
    )
      return denied();
    doc.number = draft.number;
    const { renderOfficialPdf } = await import("./quotation-pdf.server");
    const bytes = await renderOfficialPdf(doc);
    const inserted = await queryOne<{ commercial_digest: string; snapshot_hash: string }>(
      `insert into official_quotation_conversions(draft_id,owner_id,lead_id,quote_id,decision_receipt,conversion_receipt,approved_digest,commercial_digest,snapshot,pdf,pdf_digest)
   select $1,$2,$3,q.id,$4,$5,$6,${commercial},$7::jsonb,$8,$9 from quotes q where q.id=$10 and clock_timestamp()<to_timestamp($11::double precision/1000)
   returning commercial_digest,encode(sha256(convert_to(snapshot::text,'UTF8')),'hex') as snapshot_hash`,
      [
        id,
        owner,
        lead.id,
        q.decision_receipt,
        ticket.id,
        q.digest,
        JSON.stringify(doc),
        bytes,
        hash(bytes),
        draft.id,
        confirm.expires,
      ],
      db,
    );
    if (!inserted) return denied();
    await completeCommandReceipt(db, ticket.id, {
      quote: draft.id,
      digest: q.digest,
      commercial: inserted.commercial_digest,
      pdf: hash(bytes),
      snapshot: inserted.snapshot_hash,
    });
    const record = await stored(db, s, false);
    if (!record) return denied();
    return result(s, record);
  });
}

export async function officialStatus(owner: string, receipt: string) {
  return transaction(async (db) => {
    const s = await conversionSource(db, owner, receipt, true),
      q = s.q;
    const base = {
      company: q.offer.company,
      title: q.offer.title,
      total: q.offer.total,
      currency: q.offer.currency,
      status: q.status,
      decision_receipt: q.decision_receipt,
      issued: false,
    };
    if (q.status !== "approved")
      return {
        ...base,
        message:
          "Conversion is blocked. Check the independent manager decision. No PDF is available.",
      };
    const record = await stored(db, s, false);
    if (record)
      return {
        ...base,
        status: "converted",
        number: record.number,
        issued: record.issued,
        official_status: record.official_status,
        conversion_receipt: record.receipt,
        pdf_url: download(s),
        message:
          "Open the authenticated pre-issue PDF snapshot. Check official_status for the current stage. This tool never sends it.",
      };
    await prepare(db, s);
    return {
      ...base,
      conversion_url: s.origin + "/api/quotation-conversion?id=" + q.id,
      message:
        "Share the exact conversion link. Only the signed-in salesperson may confirm creation of one lead and one unissued quotation PDF. Do not open or submit it.",
    };
  });
}
// Called only after the existing, separate quotes.issue authorization succeeds.
export async function verifiedConversionForIssue(db: Queryable, quoteId: string) {
  if (!officialEnabled()) return null;
  const row = await queryOne<{ draft_id: string; owner_id: string }>(
    "select draft_id,owner_id from official_quotation_conversions where quote_id=$1",
    [quoteId],
    db,
  );
  if (!row) return null;
  const s = await conversionSource(db, row.owner_id, row.draft_id);
  if (s.q.status !== "approved") return denied();
  const record = await stored(db, s, false);
  if (!record || record.quote_id !== quoteId) return denied();
  return record.company;
}
