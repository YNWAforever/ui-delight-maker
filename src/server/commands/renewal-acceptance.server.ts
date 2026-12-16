import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { renewalEvidenceInput, type RenewalEvidenceInput } from "@/lib/renewal-acceptance";
import { OperationError } from "@/lib/operations/errors";
import { issuedEvidence } from "./guided-issuance-status.server";
import { acceptQuoteInTransaction } from "./quote-lifecycle.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { denied } from "./sales-brief.server";
import { guidedQuoteSubject, renewalFollowthroughEnabled } from "./guided-quote-subject.server";
import { renewalDraftEnabled } from "./renewal-draft.server";

export const RENEWAL_ACCEPTANCE_SCOPE = "sales.renewal.acceptance";
export { renewalEvidenceInput, type RenewalEvidenceInput };

export type RenewalAcceptanceReview =
  | {
      status: "ready";
      quoteId: string;
      issuedVersionId: string;
      number: string;
      company: string;
      version: number;
      currency: string;
      total: number;
      lines: Array<{ service: string; description: string; quantity: number; unitPrice: number }>;
    }
  | {
      status: "awaiting_indication" | "stale" | "accepted";
      quoteId: string;
      existingReceipt?: string;
      jobNumber?: string;
    };

export type RenewalAccepted = {
  status: "accepted";
  receiptId: string;
  quoteId: string;
  issuedVersionId: string;
  acceptedVersionId: string;
  jobSheetId: string;
  jobNumber: string;
  dealId: string;
  dealStage: "won";
};

function isAccounting(auth: RequestAuthorization) {
  return (
    auth.actor.role === "accounting" &&
    auth.actor.status === "active" &&
    auth.session.profile.id === auth.actor.profileId
  );
}

type RenewalContext = {
  draft_id: string;
  engagement_id: string;
  baseline_quote_id: string | null;
  owner_id: string;
  client_id: string;
  account_id: string;
  deal_id: string;
  quote_id: string;
  version_id: string;
  number: string;
  currency: string;
  total_value: string;
  version_number: number;
  valid: boolean;
  lines: { service: string; description: string; qty: number; unit_price: number }[];
  deal_ok: boolean;
  outcome_id: string | null;
  outcome_kind: string | null;
};

const renewalOwnerSql = `select d.id,d.owner_id from sales_renewal_drafts d
  join quotes q on q.sales_brief_id=d.brief_id and q.client_id=d.client_id and q.created_by=d.owner_id
  where q.id=$1`;

async function renewalContext(
  db: Queryable,
  owner: string,
  quoteId: string,
  issuedVersionId: string,
  lock: boolean,
): Promise<RenewalContext | null> {
  return queryOne<RenewalContext>(
    `select d.id draft_id,d.engagement_id,d.baseline_quote_id,d.owner_id,d.client_id,
       d.account_id,d.deal_id,q.id quote_id,v.id version_id,q.number,q.currency,q.total_value::text,
       v.version_number,coalesce(q.valid_until>=(clock_timestamp() at time zone 'Asia/Singapore')::date,false) valid,
       v.snapshot->'line_items' as lines,
       (rd.status='open' and rd.stage='proposal' and rd.account_id=d.account_id
         and rd.owner=d.owner_id and rd.quote_id=q.id
         and rd.value=q.total_value and rd.currency=q.currency) deal_ok,
       outcome.id outcome_id,outcome.kind outcome_kind
     from sales_renewal_drafts d
     join engagements eng on eng.id=d.engagement_id and eng.client_id=d.client_id and eng.owner=d.owner_id
     join sales_briefs b on b.id=d.brief_id and b.client_id=d.client_id and b.created_by=d.owner_id
     join quotes q on q.id=b.issued_quote_id and q.sales_brief_id=b.id and q.created_by=d.owner_id and q.client_id=d.client_id
       and q.account_id=d.account_id and q.deal_id=d.deal_id and q.status in ('sent','viewed')
     join quote_versions v on v.id=q.issued_version_id and v.quote_id=q.id and v.reason='issued'
       and v.id=$3 and v.created_by=d.owner_id
     join deals rd on rd.id=d.deal_id and rd.renewal_engagement_id=d.engagement_id
     join clients rclient on rclient.id=d.client_id and rclient.account_owner=d.owner_id
       and rclient.account_id=d.account_id
     join accounts raccount on raccount.id=d.account_id and raccount.account_owner=d.owner_id
     left join lateral(
       select o.id,o.kind from guided_quotation_sends s
       join guided_quotation_outcomes o on o.send_id=s.id and o.quote_id=q.id
         and o.brief_id=d.brief_id and o.version_id=v.id and o.owner_id=d.owner_id
         and o.superseded_at is null
       where s.version_id=v.id and s.quote_id=q.id and s.brief_id=d.brief_id
         and s.owner_id=d.owner_id and s.superseded_at is null
       order by o.created_at desc,o.id desc limit 1
     ) outcome on true
     where d.owner_id=$1 and q.id=$2 and exists(select 1 ${issuedEvidence})
     ${lock ? "for update of d,rd,q,b for share of eng,raccount,rclient" : ""}`,
    [owner, quoteId, issuedVersionId],
    db,
  );
}

export async function renewalAcceptanceReview(
  db: Queryable,
  auth: RequestAuthorization,
  quoteId: string,
  issuedVersionId: string,
): Promise<RenewalAcceptanceReview | null> {
  if (!isAccounting(auth) || !renewalFollowthroughEnabled() || !renewalDraftEnabled()) return null;
  const existing = await queryOne<{ receipt_id: string; number: string }>(
    `select a.receipt_id,coalesce(j.job_number,j.number) number from guided_quotation_acceptances a
     join job_sheets j on j.id=a.job_sheet_id
     where a.quote_id=$1 and a.issued_version_id=$2`,
    [quoteId, issuedVersionId],
    db,
  );
  if (existing)
    return {
      status: "accepted",
      quoteId,
      existingReceipt: existing.receipt_id,
      jobNumber: existing.number,
    };
  const saved = await queryOne<{ owner_id: string }>(renewalOwnerSql, [quoteId], db);
  if (!saved) return null;
  const row = await renewalContext(db, saved.owner_id, quoteId, issuedVersionId, false);
  if (!row) return null;
  const owner = { id: row.owner_id, role: "sales" as const, status: "active" as const };
  const subject = await guidedQuoteSubject(
    db,
    { ...auth, actor: { ...auth.actor, profileId: row.owner_id, role: "sales" } },
    { id: quoteId, created_by: owner.id, lead_id: null, client_id: row.client_id },
  );
  if (!subject) return { status: "stale", quoteId };
  if (!row.valid || !row.outcome_id || row.outcome_kind !== "client_indicated_acceptance")
    return {
      status: row.outcome_id || !row.valid ? "stale" : "awaiting_indication",
      quoteId,
    };
  if (!row.deal_ok) return { status: "stale", quoteId };
  const lines = row.lines.map((line) => ({
    service: line.service,
    description: line.description,
    quantity: Number(line.qty),
    unitPrice: Number(line.unit_price),
  }));
  return {
    status: "ready",
    quoteId,
    issuedVersionId,
    number: row.number,
    company: subject.name,
    version: row.version_number,
    currency: row.currency,
    total: Number(row.total_value),
    lines,
  };
}

export async function getRenewalAcceptanceReview(
  auth: RequestAuthorization,
  quoteId: string,
  issuedVersionId: string,
) {
  return transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read, read only");
    return renewalAcceptanceReview(db, auth, quoteId, issuedVersionId);
  });
}

function acceptedResult(row: {
  receipt_id: string;
  quote_id: string;
  issued_version_id: string;
  accepted_version_id: string;
  job_sheet_id: string;
  job_number: string;
  deal_id: string;
}): RenewalAccepted {
  return {
    status: "accepted",
    receiptId: row.receipt_id,
    quoteId: row.quote_id,
    issuedVersionId: row.issued_version_id,
    acceptedVersionId: row.accepted_version_id,
    jobSheetId: row.job_sheet_id,
    jobNumber: row.job_number,
    dealId: row.deal_id,
    dealStage: "won",
  };
}

export async function acceptVerifiedRenewal(
  auth: RequestAuthorization,
  input: { quoteId: string; issuedVersionId: string; evidence: RenewalEvidenceInput },
): Promise<RenewalAccepted> {
  if (!isAccounting(auth) || !renewalFollowthroughEnabled() || !renewalDraftEnabled())
    return denied();
  const evidence = renewalEvidenceInput.parse(input.evidence);
  return transaction(async (db) => {
    const before = await queryOne<{ owner_id: string }>(
      renewalOwnerSql + " for update of d",
      [input.quoteId],
      db,
    );
    if (!before) return denied();
    const existing = await queryOne<{
      receipt_id: string;
      quote_id: string;
      issued_version_id: string;
      accepted_version_id: string;
      job_sheet_id: string;
      job_number: string;
      deal_id: string;
    }>(
      `select a.receipt_id,a.quote_id,a.issued_version_id,a.accepted_version_id,a.job_sheet_id,
         coalesce(j.job_number,j.number) job_number,d.deal_id
       from guided_quotation_acceptances a join job_sheets j on j.id=a.job_sheet_id
       join sales_renewal_drafts d on d.id=a.renewal_draft_id
       join deals deal on deal.id=d.deal_id
       where a.quote_id=$1 and a.issued_version_id=$2`,
      [input.quoteId, input.issuedVersionId],
      db,
    );
    if (existing && existing.receipt_id) return acceptedResult(existing);
    const row = await renewalContext(
      db,
      before.owner_id,
      input.quoteId,
      input.issuedVersionId,
      true,
    );
    if (!row) return denied();
    if (
      !row.valid ||
      !row.deal_ok ||
      !row.outcome_id ||
      row.outcome_kind !== "client_indicated_acceptance"
    )
      throw new OperationError(
        "INVALID_STATE",
        "The current renewal issue needs an unchanged opportunity and a current client-indicated acceptance.",
      );
    const subject = await guidedQuoteSubject(
      db,
      { ...auth, actor: { ...auth.actor, profileId: row.owner_id, role: "sales" } },
      { id: input.quoteId, created_by: row.owner_id, lead_id: null, client_id: row.client_id },
    );
    if (!subject)
      throw new OperationError("INVALID_STATE", "The renewal owner or account changed.");
    const ticket = await claimCommandReceipt<RenewalAccepted>(db, {
      actorId: auth.actor.profileId,
      scope: RENEWAL_ACCEPTANCE_SCOPE,
      idempotencyKey: input.issuedVersionId,
      payload: {
        quoteId: input.quoteId,
        issuedVersionId: input.issuedVersionId,
        evidence,
      },
    });
    if (ticket.kind === "replay") return ticket.result;
    if (ticket.kind !== "new") return denied();
    const accepted = await acceptQuoteInTransaction(
      db,
      auth,
      {
        id: input.quoteId,
        issuedVersionId: input.issuedVersionId,
        acceptanceEvidence: { reference: evidence.reference, note: evidence.kind },
      },
      "renewal_acceptance",
    );
    if (!accepted.quote.accepted_version_id || accepted.jobSheet.status !== "accounting_review")
      throw new OperationError("INVALID_STATE", "Renewal acceptance needs reconciliation.");
    const assigned = await queryOne<{ id: string; job_number: string | null }>(
      `update job_sheets set accounting_owner=$2 where id=$1 and status='accounting_review'
       and accounting_owner is null returning id,job_number`,
      [accepted.jobSheet.id, auth.actor.profileId],
      db,
    );
    if (!assigned)
      throw new OperationError("INVALID_STATE", "The new job could not be handed to Accounting.");
    const won = await queryOne<{ id: string }>(
      `update deals set stage='won',status='won',probability=100,updated_at=clock_timestamp()
       where id=$1 and status='open' and stage='proposal' and account_id=$2 and owner=$3
         and quote_id=$4 and value=$5 and currency=$6 returning id`,
      [row.deal_id, row.account_id, row.owner_id, input.quoteId, row.total_value, row.currency],
      db,
    );
    if (!won) throw new OperationError("INVALID_STATE", "The renewal opportunity changed.");
    await db.query(
      `insert into guided_quotation_acceptances(
         renewal_draft_id,engagement_id,baseline_quote_id,quote_id,issued_version_id,accepted_version_id,
         client_indicated_outcome_id,sales_owner_id,accounting_actor_id,evidence_kind,evidence_reference,
         job_sheet_id,receipt_id
       ) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        row.draft_id,
        row.engagement_id,
        row.baseline_quote_id,
        input.quoteId,
        input.issuedVersionId,
        accepted.quote.accepted_version_id,
        row.outcome_id,
        row.owner_id,
        auth.actor.profileId,
        evidence.kind,
        evidence.reference,
        accepted.jobSheet.id,
        ticket.id,
      ],
    );
    const result: RenewalAccepted = {
      status: "accepted",
      receiptId: ticket.id,
      quoteId: input.quoteId,
      issuedVersionId: input.issuedVersionId,
      acceptedVersionId: accepted.quote.accepted_version_id,
      jobSheetId: accepted.jobSheet.id,
      jobNumber: assigned.job_number ?? accepted.jobSheet.number,
      dealId: row.deal_id,
      dealStage: "won",
    };
    await completeCommandReceipt(db, ticket.id, result);
    return result;
  });
}
