import { createHash } from "node:crypto";
import { AdminError } from "@/lib/admin/errors";
import { evaluateAuthorization } from "@/lib/admin/policy";
import type { Profile } from "@/lib/types";
import {
  loadAuthorizationForProfile,
  loadProfileAuthorizations,
  type RequestAuthorization,
  requireResolvedCapability,
} from "@/server/auth/authorization.server";
import { query, queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { leadConfig, leadConsent } from "@/server/mcp/lead-draft-access.server";
import { guidedQuoteDecisionEnabled } from "./guided-quote-decision.server";
import {
  guidedQuotationPdfEnabled,
  verifiedGuidedPdf,
  verifiedGuidedPdfs,
} from "./guided-quotation-pdf.server";
import { freezeApprovedVersion } from "./quote-lifecycle.server";
import { renderOfficialPdf, type OfficialDocument } from "./quotation-pdf.server";
import { issuedEvidence } from "./guided-issuance-status.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { promotionOpportunityChangedSql } from "./sales-guard.server";
import { denied } from "./sales-brief.server";
import {
  guidedQuoteSubject,
  guidedQuoteSubjects,
  type GuidedQuoteSubject,
} from "./guided-quote-subject.server";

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
  valid: boolean;
  active: boolean;
};
type RecordedIssueRow = {
  id: string;
  profile: Profile;
  lead_id: string | null;
  client_id: string | null;
  brief_id: string;
  number: string;
  version_id: string;
  version_number: number;
  approval_id: string | null;
  reviewer: string | null;
  receipt_id: string | null;
  document: OfficialDocument | null;
  decision_receipt: string;
  pdf_receipt: string;
  created_at: string;
  valid_until: string;
  seeded_approval: boolean;
  current_version: boolean;
  renewal: boolean;
  bytes?: Buffer;
};

async function recordedIssueRows(
  db: Queryable,
  owner: string,
  ids: readonly string[],
  download: boolean,
) {
  if (!ids.length) return [];
  return query<RecordedIssueRow>(
    `select q.id,to_jsonb(u) as profile,q.number,q.lead_id,q.client_id,b.id brief_id,q.valid_until::text valid_until,
      ver.id version_id,ver.version_number,ver.created_at,
      e.receipt_id,e.document,e.seeded_approval,e.decision_receipt,e.pdf_receipt${download ? ",e.bytes" : ""},
      coalesce(e.approval_id,ordinary.approval_id) approval_id,coalesce(e.reviewer,ordinary.reviewer) reviewer,
      exists(select 1 from sales_renewal_drafts d where d.brief_id=b.id) renewal,
      coalesce(b.issued_quote_id=q.id and q.valid_until>=(clock_timestamp() at time zone 'Asia/Singapore')::date
        and q.status in ('sent','viewed'),false) current_version
    from quotes q join profiles u on u.id=q.created_by and u.role='sales' and u.status='active'
    join sales_briefs b on b.id=q.sales_brief_id and b.lead_id is not distinct from q.lead_id
      and b.client_id is not distinct from q.client_id and b.created_by=u.id
    join quote_versions ver on ver.id=q.issued_version_id and ver.quote_id=q.id and ver.reason='issued'
    left join lateral(select i.receipt_id,i.document,g.seeded_approval,g.decision_receipt,g.pdf_receipt,a.id approval_id,a.assigned_to reviewer
       ${download ? ",i.pdf bytes" : ""} ${issuedEvidence}) e on true
    -- Ordinary issuance has no guided issue receipt. Preserve the reconciliation view
    -- only when the grant identifies a unique approval the owner may actually read.
    left join lateral (
      select (array_agg(eligible.approval_id))[1] approval_id,(array_agg(eligible.reviewer))[1] reviewer
      from (
        select distinct a.id approval_id,a.assigned_to reviewer
        from guided_quotation_issue_grants g
        join command_receipts d on d.id=g.decision_receipt and d.scope='quote.guided_decision'
          and d.result->>'quoteId'=q.id::text and d.result->>'decision'='approved'
        join human_approvals a on a.id::text=d.idempotency_key and a.assigned_to=d.actor_id
          and d.result->>'approvalId'=a.id::text and a.context_data->>'quote_id'=q.id::text
          and a.approval_type='quote_send' and a.status='approved' and a.requested_by=u.id
          and a.assigned_to=q.approved_by and a.assigned_to<>u.id
        where g.quote_id=q.id and g.owner_id=u.id
          and not exists(select 1 from guided_quotation_issues existing where existing.quote_id=q.id)
      ) eligible
      having count(*)=1
    ) ordinary on e.approval_id is null
    where q.id=any($1::uuid[]) and u.id=$2 and exists(select 1 from guided_quotation_issue_grants grant_row
      where grant_row.quote_id=q.id and grant_row.owner_id=u.id)`,
    [ids, owner],
    db,
  );
}

/** Historical downloads use the frozen file, while current permissions control access. */
async function recordedIssue(
  db: Queryable,
  owner: string,
  id: string,
  origin: string,
  consent: string,
  download: boolean,
) {
  const [row] = await recordedIssueRows(db, owner, [id], download);
  if (!row) return denied();
  const auth = await loadAuthorizationForProfile(row.profile, db);
  const subject = await guidedQuoteSubject(db, auth, {
    id,
    created_by: owner,
    lead_id: row.lead_id,
    client_id: row.client_id,
  });
  return projectRecordedIssue(row, auth, subject ?? undefined, origin, consent);
}

function projectRecordedIssue(
  row: RecordedIssueRow,
  auth: RequestAuthorization,
  subject: GuidedQuoteSubject | undefined,
  origin: string,
  consent: string,
) {
  if (!subject || !row.approval_id || !row.reviewer) return denied();
  const id = row.id;
  const owner = auth.actor.profileId;
  row.current_version = row.current_version && row.document?.company === subject.name;
  requireResolvedCapability(auth, "quotes.view", {
    resourceType: "quote",
    resourceId: id,
    ownerProfileId: owner,
  });
  requireResolvedCapability(auth, "quotes.view", {
    resourceType: "sales_brief",
    resourceId: row.brief_id,
    ownerProfileId: owner,
  });
  requireResolvedCapability(auth, "approvals.view", {
    resourceType: "human_approval",
    resourceId: row.approval_id,
    ownerProfileId: row.reviewer,
  });
  if (!row.receipt_id || !row.document)
    return { status: "reconcile" as const, number: row.number, version: row.version_number };
  return {
    status: "issued" as const,
    quoteId: id,
    renewal: row.renewal,
    versionId: row.version_id,
    reviewDigest: sha256(JSON.stringify([consent, row.version_id, row.receipt_id, row.document])),
    briefId: row.brief_id,
    number: row.number,
    document: row.document,
    approvalId: row.approval_id,
    decision: row.decision_receipt,
    internal: row.pdf_receipt,
    seeded: row.seeded_approval,
    validUntil: row.valid_until,
    version: row.version_number,
    receipt: row.receipt_id,
    at: new Date(row.created_at).toISOString(),
    current: row.current_version,
    reviewUrl: origin + issuePath(id),
    url: origin + downloadPath(id),
    pdf: row.bytes ? Buffer.from(row.bytes) : undefined,
  };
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
  const state = await queryOne<{ issued_version_id: string | null }>(
    `select issued_version_id from quotes where id=$1 and created_by=$2 ${lock ? "for update" : ""}`,
    [id, owner],
    db,
  );
  if (!state) return denied();
  if (state.issued_version_id)
    return recordedIssue(db, owner, id, config.origin, consent, download);
  const pdf = await verifiedGuidedPdf(db, owner, id, false);
  const [grant] = await readyIssueGrants(db, owner, [pdf], lock);
  if (!grant) return denied();
  return projectReadyIssue(pdf, grant, config.origin, consent, download);
}

type VerifiedPdf = Awaited<ReturnType<typeof verifiedGuidedPdf>>;

async function readyIssueGrants(
  db: Queryable,
  owner: string,
  pdfs: readonly VerifiedPdf[],
  lock: boolean,
) {
  if (!pdfs.length) return [];
  return query<Grant & { quote_id: string }>(
    `select g.id,g.quote_id,g.seeded_approval,old.number predecessor,
       q.valid_until>=(clock_timestamp() at time zone 'Asia/Singapore')::date as valid,
       (g.revoked_at is null and g.granted_at<=clock_timestamp() and g.expires_at>clock_timestamp()
         and b.version=r.brief_version and r.replaces_id is not distinct from b.issued_quote_id
         and b.accepted_quote_id is null) as active
     from unnest($2::uuid[], $3::uuid[], $4::uuid[], $5::uuid[]) requested(quote_id,decision_receipt,pdf_receipt,approval_id)
     join guided_quotation_issue_grants g on g.quote_id=requested.quote_id
     join quotes q on q.id=g.quote_id and q.created_by=g.owner_id
     join profiles u on u.id=g.owner_id and u.role='sales' and u.status='active'
     join sales_briefs b on b.id=q.sales_brief_id and b.created_by=g.owner_id
       and b.lead_id is not distinct from q.lead_id and b.client_id is not distinct from q.client_id
     left join leads l on l.id=q.lead_id and q.client_id is null
     left join clients c on c.id=q.client_id and q.lead_id is null
     left join accounts ca on ca.id=c.account_id and ca.account_owner=u.id
     join quote_templates t on t.id=q.quote_template_id and t.active and t.business_unit=q.business_unit
     join sales_quote_reviews r on r.quote_id=q.id and r.brief_id=b.id
     join sales_brief_versions s on s.brief_id=b.id and s.version=r.brief_version
     join guided_quotation_pdfs p on p.quote_id=g.quote_id and p.decision_receipt=g.decision_receipt
       and p.conversion_receipt=g.pdf_receipt and p.pdf_digest=encode(sha256(p.pdf),'hex')
     join human_approvals a on a.id=requested.approval_id and a.assigned_to=q.approved_by and a.requested_by=g.owner_id
       and a.status='approved' and a.context_data->>'quote_number'=q.number
       and a.context_data->>'currency'=q.currency and (a.context_data->>'total_value')::numeric=q.total_value
     left join quotes old on old.id=r.replaces_id
     where g.owner_id=$1 and g.decision_receipt=requested.decision_receipt and g.pdf_receipt=requested.pdf_receipt
       and current_database()='clientops_uat'
       and g.revoked_at is null and q.issued_version_id is null
       and not ${promotionOpportunityChangedSql(lock)}
       and ((q.lead_id is not null and q.client_id is null and l.assigned_to=u.id)
         or (q.lead_id is null and q.client_id is not null and c.account_owner=u.id
           and q.account_id=c.account_id and ca.account_owner=u.id))
     ${lock ? "for update of b,g for share of u,t,r,s,p,a" : ""}`,
    [
      owner,
      pdfs.map(({ source }) => source.quote.id),
      pdfs.map(({ source }) => source.decisionReceipt),
      pdfs.map(({ stored }) => stored.receipt),
      pdfs.map(({ source }) => source.approvalId),
    ],
    db,
  );
}

function projectReadyIssue(
  pdf: VerifiedPdf,
  grant: Grant,
  origin: string,
  consent: string,
  download: boolean,
) {
  const { source, stored, document, validUntil } = pdf;
  const { quote, auth } = source;
  const id = quote.id;
  const owner = auth.actor.profileId;

  const common = {
    number: stored.number,
    document,
    validUntil,
    seeded: grant.seeded_approval,
    approvalId: source.approvalId,
    decision: source.decisionReceipt,
    internal: stored.receipt,
    reviewUrl: origin + issuePath(id),
  };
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
    if (!confirm) await db.query("set transaction isolation level repeatable read, read only");
    const review = await readGuidedIssue(db, owner, id, !!confirm, download);
    if (!confirm || review.status !== "ready") return review;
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
    // An override insert takes a foreign-key lock on this profile. Wait for any
    // in-flight decision, then check the committed deny before publishing.
    await db.query("select id from profiles where id=$1 for update", [owner]);
    const deniedIssue = await queryOne(
      `select id from permission_overrides where profile_id=$1 and effect='deny'
       and capability='quotes.issue' and revoked_at is null
       and (expires_at is null or expires_at>clock_timestamp())
       and (resource_type is null or resource_type='quote')
       and (resource_id is null or resource_id=$2) for share`,
      [owner, id],
      db,
    );
    if (deniedIssue) return denied();
    const inserted = await queryOne(
      `insert into guided_quotation_issues(quote_id,grant_id,version_id,receipt_id,pdf,pdf_digest,document)
       select g.quote_id,g.id,$3,$4,$5,$6,$8::jsonb from guided_quotation_issue_grants g join quotes q on q.id=g.quote_id
       where g.id=$1 and g.owner_id=$2 and g.revoked_at is null and g.expires_at>clock_timestamp()
         and q.valid_until>=(clock_timestamp() at time zone 'Asia/Singapore')::date
         and clock_timestamp()<to_timestamp($7::double precision/1000)
       returning receipt_id`,
      [
        review.grant,
        owner,
        version.id,
        ticket.id,
        pdf,
        checksum,
        confirm.expires,
        JSON.stringify(review.document),
      ],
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

/** Verify the quotation set against one live owner authorization and consent binding. */
export async function visibleGuidedIssues(
  db: Queryable,
  owner: string,
  consent: string,
  quotes: readonly { id: string; issued_version_id: string | null }[],
) {
  const issues = new Map<string, GuidedIssue>();
  const config = leadConfig();
  if (!quotes.length || !guidedIssueEnabled() || config?.owner !== owner)
    return { auth: undefined, issues };
  const auth = (await loadProfileAuthorizations(db, [owner])).get(owner);
  if (auth?.actor.role !== "sales" || auth.actor.status !== "active")
    return { auth: undefined, issues };
  const recorded = await recordedIssueRows(
    db,
    owner,
    quotes.filter((q) => q.issued_version_id).map((q) => q.id),
    false,
  );
  const subjects = await guidedQuoteSubjects(
    db,
    auth,
    recorded.map((row) => ({
      id: row.id,
      created_by: owner,
      lead_id: row.lead_id,
      client_id: row.client_id,
    })),
  );
  for (const row of recorded) {
    try {
      issues.set(
        row.id,
        projectRecordedIssue(row, auth, subjects.get(row.id), config.origin, consent),
      );
    } catch (error) {
      if (!isIssueDenied(error)) throw error;
    }
  }
  const pdfs = await verifiedGuidedPdfs(
    db,
    auth,
    quotes.filter((q) => !q.issued_version_id).map((q) => q.id),
  );
  const grants = await readyIssueGrants(db, owner, [...pdfs.values()], false);
  for (const grant of grants) {
    const pdf = pdfs.get(grant.quote_id);
    if (!pdf) continue;
    try {
      issues.set(grant.quote_id, projectReadyIssue(pdf, grant, config.origin, consent, false));
    } catch (error) {
      if (!isIssueDenied(error)) throw error;
    }
  }
  return { auth, issues };
}

function isIssueDenied(error: unknown) {
  return error instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(error.code);
}

export async function visibleGuidedIssue(db: Queryable, owner: string, id: string) {
  try {
    return await readGuidedIssue(db, owner, id);
  } catch (error) {
    if (error instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(error.code))
      return null;
    throw error;
  }
}
