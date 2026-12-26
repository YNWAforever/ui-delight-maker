import { z } from "zod";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { handoffPlan, passedCheck } from "@/server/native-ops/handoff.server";
import { officialEnabled, conversionSource } from "./quotation-draft.server";
import { stored, verifiedConversionForIssue } from "./official-quotation.server";
import { lockQuoteAndAuthorize } from "./quote-revision.server";
import { acceptQuoteInTransaction } from "./quote-lifecycle.server";
import { denied } from "./sales-brief.server";
import { readQuotePdfSnapshot } from "@/lib/quote-pdf-source";
import { calculateQuoteLineTotal } from "@/lib/quote-to-cash";
import type { JsonValue } from "@/lib/types";

export const handoffEnabled = () =>
  officialEnabled() && process.env.CLIENTOPS_QUOTATION_HANDOFF === "true";
export const acceptancePath = (id: string, version: string) =>
  "/api/quotation-acceptance?id=" + id + "&version=" + version;
export const evidenceSchema = z.strictObject({
  kind: z.enum(["signed_document", "client_email", "purchase_order"]),
  reference: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine((t) => !/[\r\n]/.test(t)),
  verified: z.literal(true),
});
type Evidence = z.infer<typeof evidenceSchema>;

export async function needsAccountingReview(id: string, db?: Queryable) {
  if (!handoffEnabled()) return false;
  return !!(await queryOne(
    "select 1 from official_quotation_conversions where quote_id=$1",
    [id],
    db,
  ));
}

type Issued = {
  id: string;
  version_number: number;
  issued_at: string;
  snapshot: JsonValue;
  valid: boolean;
  matches: boolean;
};
export async function issuedRecord(db: Queryable, id: string) {
  // Bind the current issued snapshot to the official conversion, its owner,
  // its approved private version and the sales-approved validity period.
  return queryOne<Issued>(
    `select i.id,i.version_number,i.created_at issued_at,i.snapshot,
 (i.created_at+make_interval(days=>(d.offer->>'valid_days')::int)>clock_timestamp()
  and (q.valid_until is null or q.valid_until>=(now() at time zone 'Asia/Hong_Kong')::date)) as valid,
 (i.snapshot->>'id'=q.id::text and i.snapshot->>'number'=q.number and i.snapshot->>'currency'=q.currency
  and i.snapshot->'total_value'=to_jsonb(q.total_value) and i.snapshot->'line_items'=q.line_items
  and i.snapshot->>'created_by'=q.created_by and i.snapshot->>'lead_id'=q.lead_id::text
  and i.snapshot->>'customer_name'=m.snapshot->>'company' and q.created_by=m.owner_id
  and i.snapshot->>'approved_by'=q.approved_by and i.snapshot->>'business_unit'=q.business_unit
  and i.snapshot->>'quote_template_id'=q.quote_template_id::text
  and (i.snapshot->>'payment_terms') is not distinct from q.payment_terms
  and (i.snapshot->>'assumptions') is not distinct from q.assumptions
  and (i.snapshot->>'terms_and_conditions') is not distinct from q.terms_and_conditions
  and (i.snapshot->>'cover_text') is not distinct from q.cover_text
  and (i.snapshot->>'client_id') is not distinct from q.client_id::text
  and (i.snapshot->>'account_id') is not distinct from q.account_id::text
  and (i.snapshot->>'contact_id') is not distinct from q.contact_id::text
  and (i.snapshot->>'deal_id') is not distinct from q.deal_id::text) as matches
 from quotes q join quote_versions i on i.id=q.issued_version_id and i.quote_id=q.id and i.reason='issued'
 join official_quotation_conversions m on m.quote_id=q.id
 join sales_quotation_drafts d on d.id=m.draft_id and d.owner_id=q.created_by and d.status='approved'
 where q.id=$1`,
    [id],
    db,
  );
}
export async function salesHandoffInTransaction(db: Queryable, owner: string, receipt: string) {
  if (!handoffEnabled()) return denied();
  const s = await conversionSource(db, owner, receipt, true),
    q = s.q;
  const base = {
    company: q.offer.company,
    title: q.offer.title,
    total: q.offer.total,
    currency: q.offer.currency,
    stage: q.status,
    issued: false,
    client_accepted: false,
    accounting_accepted: false,
    job_number: null,
    checks: [] as { label: string; ok: boolean; detail: string }[],
    accounting_url: undefined as string | undefined,
    read_only: true,
  };
  if (q.status !== "approved")
    return {
      ...base,
      next:
        q.status === "pending_manager"
          ? "Wait for the assigned manager. No acceptance or job sheet is available."
          : q.status === "rejected"
            ? "Review the rejection and prepare a revised draft."
            : "Submit for independent manager approval.",
      responsible_role: q.status === "pending_manager" ? "Manager" : "Sales",
    };
  const record = await stored(db, s, false);
  if (!record)
    return {
      ...base,
      stage: "conversion_required",
      next: "Sales must confirm conversion into an official quotation.",
      responsible_role: "Sales",
    };
  const plan = await handoffPlan(s.auth, record.quote_id, db);
  const detail = {
    ...base,
    quote_number: record.number,
    checks: plan.checks.map(({ label, ok, detail }) => ({ label, ok, detail })),
    stage: "reconciliation_required",
    next: plan.next,
    responsible_role: "Accounting",
  };
  if (plan.quoteStatus === "approved")
    return { ...detail, stage: "issuance_required", responsible_role: "Authorized issuer" };
  if (plan.quoteStatus === "expired")
    return { ...detail, stage: "expired", responsible_role: "Sales" };
  const i = await issuedRecord(db, record.quote_id);
  if (!i?.matches || !passedCheck(plan, "issued_version"))
    return {
      ...detail,
      next: "Verify the issued version with the quote owner. Do not record acceptance.",
    };
  const issued = { ...detail, issued: true, issued_version: i.version_number };
  if (plan.quoteStatus === "sent" || plan.quoteStatus === "viewed") {
    if (!i.valid)
      return {
        ...issued,
        stage: "expired",
        next: "Review the expired quotation before proceeding.",
        responsible_role: "Sales",
      };
    return {
      ...issued,
      stage: "acceptance_required",
      accounting_url: s.origin + acceptancePath(record.quote_id, i.id),
      next: "Accounting must verify client evidence against the issued version. Do not send proof in chat.",
    };
  }
  if (
    plan.quoteStatus !== "accepted" ||
    !passedCheck(plan, "acceptance_evidence") ||
    !plan.sheet ||
    !plan.sheetStatus
  )
    return issued;
  const sheet = {
    ...issued,
    client_accepted: true,
    job_number: plan.sheet,
    job_status: plan.sheetStatus,
  };
  if (plan.sheetStage === "ready_for_accounting" || plan.sheetStage === "accounting_review")
    return { ...sheet, stage: plan.sheetStage };
  if (plan.sheetStage === "accounting_accepted")
    return { ...sheet, stage: "accounting_accepted", accounting_accepted: true };
  return sheet;
}
export function salesHandoff(owner: string, receipt: string) {
  return transaction((db) => salesHandoffInTransaction(db, owner, receipt));
}
export function accountingReview(
  auth: RequestAuthorization,
  id: string,
  version: string,
  evidence?: Evidence,
) {
  return transaction((db) => accountingInTransaction(db, auth, id, version, evidence));
}
export async function accountingInTransaction(
  db: Queryable,
  auth: RequestAuthorization,
  id: string,
  version: string,
  raw?: Evidence,
) {
  if (
    !handoffEnabled() ||
    auth.actor.role !== "accounting" ||
    auth.actor.status !== "active" ||
    auth.session.profile.id !== auth.actor.profileId
  )
    return denied();
  const proof = raw === undefined ? undefined : evidenceSchema.parse(raw);
  const q = await lockQuoteAndAuthorize(db, auth, id, ["quotes.view", "job_sheets.accept"]);
  if (
    !q.created_by ||
    q.created_by === auth.actor.profileId ||
    !q.issued_version_id ||
    q.issued_version_id !== version ||
    !["sent", "viewed", "accepted"].includes(q.status) ||
    !(await verifiedConversionForIssue(db, id))
  )
    return denied();
  const issued = await issuedRecord(db, id);
  if (!issued?.matches || issued.id !== version || (!issued.valid && q.status !== "accepted"))
    return denied();
  const parsed = readQuotePdfSnapshot(issued.snapshot);
  if (
    !parsed ||
    !parsed.lineItems.length ||
    !q.number ||
    parsed.lineItems.reduce((sum, l) => sum + Math.round(calculateQuoteLineTotal(l) * 100), 0) !==
      Math.round(Number(q.total_value) * 100)
  )
    return denied();
  const base = {
    quote_number: q.number,
    version: issued.version_number,
    currency: q.currency,
    total: Number(q.total_value),
    title: parsed.quote.cover_text ?? "Quotation",
    lines: parsed.lineItems,
  };
  if (q.status !== "accepted" && !proof)
    return { ...base, status: "awaiting_evidence", job_id: null, job_number: null, receipt: null };
  if (q.status !== "accepted" && proof) {
    const result = await acceptQuoteInTransaction(
      db,
      auth,
      {
        id,
        issuedVersionId: version,
        acceptanceEvidence: { reference: proof.reference, note: proof.kind },
        idempotencyKey: version,
      },
      "accounting_review",
    );
    const sheet = result.jobSheet;
    requireResolvedCapability(auth, "job_sheets.update_billing", {
      resourceType: "job_sheet",
      resourceId: sheet.id,
      ownerProfileId: sheet.sales_owner ?? undefined,
    });
    const assigned = await queryOne(
      `update job_sheets set accounting_owner=$2 where id=$1 and status='accounting_review'
    and accounting_owner is null and locked_at is null and exists(select 1 from profiles where id=$2 and status='active' and role='accounting') returning id`,
      [sheet.id, auth.actor.profileId],
      db,
    );
    if (!assigned) return denied();
  }
  // Replays, even after the link's decision window, can only read the existing
  // validated sheet. Never repair a missing or inconsistent job by inserting one.
  const sheet = await acceptedSheet(db, id, version, proof);
  if (!sheet) return denied();
  requireResolvedCapability(auth, "job_sheets.view", {
    resourceType: "job_sheet",
    resourceId: sheet.id,
    ownerProfileId: q.created_by,
  });
  return {
    ...base,
    status: sheet.status,
    job_id: sheet.id,
    job_number: sheet.number,
    receipt: sheet.receipt,
  };
}
export function acceptedSheet(
  db: Queryable,
  id: string,
  version: string,
  proof?: { reference: string; kind: string },
) {
  return queryOne<{
    id: string;
    number: string;
    status: string;
    receipt: string;
    accepted_snapshot_at: string | null;
    sheet_accepted_at: string | null;
    locked_at: string | null;
  }>(
    `select j.id,coalesce(j.job_number,j.number) as number,j.status,c.id as receipt,
      a.snapshot->>'accepted_at' accepted_snapshot_at,j.accepted_at sheet_accepted_at,j.locked_at
   from quotes q join quote_versions a on a.id=q.accepted_version_id and a.quote_id=q.id and a.reason='accepted'
   join job_sheets j on j.accepted_quote_version_id=a.id and j.quote_id=q.id and j.sales_owner=q.created_by
   join command_receipts c on c.actor_id=q.accepted_by and c.scope='quote.accept' and c.idempotency_key=$2::text
     and c.result#>>'{jobSheet,id}'=j.id::text and c.result#>>'{quote,accepted_version_id}'=a.id::text
   where q.id=$1 and q.status='accepted' and q.issued_version_id::text=$2 and a.snapshot->>'issued_version_id'=$2
    and a.snapshot->>'accepted_by'=q.accepted_by and nullif(trim(a.snapshot#>>'{acceptance_evidence,reference}'),'') is not null
    and ($3::text is null or (a.snapshot#>>'{acceptance_evidence,reference}'=$3 and a.snapshot#>>'{acceptance_evidence,note}'=$4))
    and j.total_amount=q.total_value and j.currency=q.currency and a.snapshot->'line_items'=q.line_items
    and (select count(*) from job_sheets where quote_id=q.id)=1`,
    [id, version, proof?.reference ?? null, proof?.kind ?? null],
    db,
  );
}
