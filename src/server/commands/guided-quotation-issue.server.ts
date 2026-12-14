import { createHash } from "node:crypto";
import { AdminError } from "@/lib/admin/errors";
import { evaluateAuthorization } from "@/lib/admin/policy";
import { requireResolvedCapability } from "@/server/auth/authorization.server";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { leadConfig, leadConsent } from "@/server/mcp/lead-draft-access.server";
import { guidedQuoteDecisionEnabled } from "./guided-quote-decision.server";
import { guidedQuotationPdfEnabled, verifiedGuidedPdf } from "./guided-quotation-pdf.server";
import { freezeApprovedVersion } from "./quote-lifecycle.server";
import { renderOfficialPdf } from "./quotation-pdf.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { denied } from "./sales-brief.server";

const scope = "sales.guided_quotation.issue";
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const guidedIssueEnabled = () =>
  process.env.CLIENTOPS_GUIDED_QUOTE_ISSUANCE === "true" &&
  guidedQuoteDecisionEnabled() &&
  guidedQuotationPdfEnabled();
export const issuePath = (id: string) => "/api/guided-quotation-issue?id=" + id;
const downloadPath = (id: string) => "/api/guided-quotation-issued-pdf?id=" + id;

type Grant = {
  id: string;
  seeded_approval: boolean;
  predecessor: string | null;
  current_version: boolean;
  valid: boolean;
  active: boolean;
};
type FileRow = {
  receipt_id: string;
  version_number: number;
  created_at: string;
  bytes?: Buffer;
};

/** A receipt remains readable by the current owner after the right to issue expires. */
async function readFile(db: Queryable, id: string, owner: string, includeBytes: boolean) {
  return queryOne<FileRow>(
    `select i.receipt_id, v.version_number, v.created_at ${includeBytes ? ",i.pdf bytes" : ""}
     from guided_quotation_issues i
     join quotes q on q.id=i.quote_id and q.issued_version_id=i.version_id and q.created_by=$2
     join quote_versions v on v.id=i.version_id and v.quote_id=q.id and v.reason='issued' and v.created_by=$2
     join guided_quotation_issue_grants g on g.id=i.grant_id and g.owner_id=$2 and g.quote_id=q.id
     join guided_quotation_pdfs p on p.quote_id=q.id and p.owner_id=$2
     join command_receipts c on c.id=i.receipt_id and c.actor_id=$2 and c.scope=$3
       and c.idempotency_key=i.quote_id::text and c.result->>'version'=v.id::text
       and c.result->>'quote'=q.id::text and c.result->>'grant'=g.id::text
       and c.result->>'pdf'=i.pdf_digest and c.result->>'approval'=p.decision_receipt::text
       and c.result->>'internal'=p.conversion_receipt::text and c.result->>'commercial'=p.commercial_digest
     where q.id=$1 and v.snapshot->>'id'=q.id::text and v.snapshot->>'number'=q.number
       and v.snapshot->>'currency'=q.currency and v.snapshot->'line_items'=q.line_items
       and (v.snapshot->>'total_value')::numeric=q.total_value`,
    [id, owner, scope],
    db,
  );
}

/** The same checks back the read-only OAuth lookup and the browser submission. */
export async function readGuidedIssue(
  db: Queryable,
  owner: string,
  id: string,
  lock = false,
  download = false,
) {
  const config = leadConfig();
  if (!guidedIssueEnabled() || config?.owner !== owner) return denied();
  const consent = await leadConsent(owner, db, lock);
  const { source, stored, validUntil } = await verifiedGuidedPdf(db, owner, id, lock);
  const { quote, auth } = source;
  requireResolvedCapability(auth, "approvals.view", {
    resourceType: "human_approval",
    resourceId: source.approvalId,
    ownerProfileId: quote.approved_by!,
  });
  requireResolvedCapability(auth, "quotes.view", {
    resourceType: "sales_brief",
    resourceId: quote.sales_brief_id,
    ownerProfileId: owner,
  });
  const grant = await queryOne<Grant>(
    `select g.id,g.seeded_approval,old.number predecessor,
       b.issued_quote_id=q.id as current_version,
       q.valid_until>=(clock_timestamp() at time zone 'Asia/Singapore')::date as valid,
       (g.revoked_at is null and g.granted_at<=clock_timestamp() and g.expires_at>clock_timestamp()
         and b.version=r.brief_version and r.replaces_id is not distinct from b.issued_quote_id
         and b.accepted_quote_id is null) as active
     from guided_quotation_issue_grants g
     join quotes q on q.id=g.quote_id and q.created_by=g.owner_id
     join profiles u on u.id=g.owner_id and u.role='sales' and u.status='active'
     join sales_briefs b on b.id=q.sales_brief_id and b.created_by=g.owner_id and b.lead_id=q.lead_id
     join leads l on l.id=b.lead_id and l.assigned_to=u.id
     join quote_templates t on t.id=q.quote_template_id and t.active and t.business_unit=q.business_unit
     join sales_quote_reviews r on r.quote_id=q.id and r.brief_id=b.id
     join sales_brief_versions s on s.brief_id=b.id and s.version=r.brief_version
     join guided_quotation_pdfs p on p.quote_id=g.quote_id and p.decision_receipt=g.decision_receipt
       and p.conversion_receipt=g.pdf_receipt and p.pdf_digest=encode(sha256(p.pdf),'hex')
     join human_approvals a on a.id=$5 and a.assigned_to=q.approved_by and a.requested_by=g.owner_id
       and a.status='approved' and a.context_data->>'quote_number'=q.number
       and a.context_data->>'currency'=q.currency and (a.context_data->>'total_value')::numeric=q.total_value
     left join quotes old on old.id=r.replaces_id
     left join guided_quotation_issues i on i.quote_id=q.id
     where g.owner_id=$1 and g.quote_id=$2 and g.decision_receipt=$3 and g.pdf_receipt=$4
       and current_database()='clientops_uat'
       and ((i.grant_id=g.id and q.issued_version_id=i.version_id)
         or (i.quote_id is null and g.revoked_at is null and q.issued_version_id is null))
     ${lock ? "for update of b,g for share of u,l,t,r,s,p,a" : ""}`,
    [owner, id, source.decisionReceipt, stored.receipt, source.approvalId],
    db,
  );
  if (!grant) return denied();
  const common = {
    number: stored.number,
    document: stored.doc,
    validUntil,
    seeded: grant.seeded_approval,
    decision: source.decisionReceipt,
    internal: stored.receipt,
    reviewUrl: config.origin + issuePath(id),
  };
  if (quote.issued_version_id) {
    const file = await readFile(db, id, owner, download);
    if (!file) return denied();
    return {
      ...common,
      status: "issued" as const,
      receipt: file.receipt_id,
      version: file.version_number,
      at: new Date(file.created_at).toISOString(),
      current: grant.current_version && grant.valid && ["sent", "viewed"].includes(quote.status),
      pdf: file.bytes ? Buffer.from(file.bytes) : undefined,
      url: config.origin + downloadPath(id),
    };
  }
  const decision = evaluateAuthorization({
    ...auth,
    capability: "quotes.issue",
    target: { resourceType: "quote", resourceId: id, ownerProfileId: owner },
  });
  if (
    download ||
    quote.status !== "approved" ||
    !grant.active ||
    !grant.valid ||
    (!decision.allowed && decision.reason === "explicit_deny")
  )
    return denied();
  const digest = sha256(
    JSON.stringify([
      owner,
      id,
      grant.id,
      consent,
      source.decisionReceipt,
      stored.receipt,
      stored.commercial_digest,
      stored.pdf_digest,
      source.approvedDigest,
    ]),
  );
  return {
    ...common,
    status: "ready" as const,
    digest,
    grant: grant.id,
    predecessor: grant.predecessor,
    commercial: stored.commercial_digest,
    quote,
  };
}

export async function guidedQuotationIssue(
  owner: string,
  id: string,
  confirm?: { digest: string; expires: number },
  download = false,
) {
  return transaction(async (db) => {
    const review = await readGuidedIssue(db, owner, id, !!confirm, download);
    if (!confirm || review.status === "issued") return review;
    if (
      confirm.digest !== review.digest ||
      !Number.isSafeInteger(confirm.expires) ||
      confirm.expires <= Date.now() ||
      confirm.expires > Date.now() + 3600000
    )
      return denied();
    const ticket = await claimCommandReceipt(db, {
      scope,
      actorId: owner,
      idempotencyKey: id,
      payload: { id, digest: review.digest },
    });
    // A committed receipt would already have resolved to its file under the quote lock.
    if (ticket.kind !== "new") return denied();
    // The approved business-unit template is in the snapshot. This renderer
    // produces its own file and uses no separate pdf_templates record.
    const { version } = await freezeApprovedVersion(
      db,
      review.quote,
      owner,
      null,
      downloadPath(id),
    );
    const pdf = await renderOfficialPdf(review.document, {
      version: version.version_number,
      at: version.created_at,
    });
    const checksum = sha256(pdf);
    const inserted = await queryOne(
      `insert into guided_quotation_issues(quote_id,grant_id,version_id,receipt_id,pdf,pdf_digest)
       select g.quote_id,g.id,$3,$4,$5,$6 from guided_quotation_issue_grants g join quotes q on q.id=g.quote_id
       where g.id=$1 and g.owner_id=$2 and g.revoked_at is null and g.expires_at>clock_timestamp()
         and q.valid_until>=(clock_timestamp() at time zone 'Asia/Singapore')::date
         and clock_timestamp()<to_timestamp($7::double precision/1000)
       returning receipt_id`,
      [review.grant, owner, version.id, ticket.id, pdf, checksum, confirm.expires],
      db,
    );
    if (!inserted) return denied();
    await completeCommandReceipt(db, ticket.id, {
      quote: id,
      grant: review.grant,
      version: version.id,
      approval: review.decision,
      internal: review.internal,
      commercial: review.commercial,
      pdf: checksum,
    });
    await db.query(
      `insert into activity_logs(actor_type,actor_id,action,object_type,object_id,diff_data)
      values('user',$1,'quote.guided_issue','quote',$2,$3::jsonb)`,
      [owner, id, JSON.stringify({ version: version.id, receipt: ticket.id })],
    );
    const issued = await readGuidedIssue(db, owner, id);
    if (issued.status !== "issued") return denied();
    return issued;
  });
}

export type GuidedIssue = Awaited<ReturnType<typeof readGuidedIssue>>;

export async function visibleGuidedIssue(db: Queryable, owner: string, id: string) {
  try {
    return await readGuidedIssue(db, owner, id);
  } catch (error) {
    if (error instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(error.code))
      return null;
    throw error;
  }
}
