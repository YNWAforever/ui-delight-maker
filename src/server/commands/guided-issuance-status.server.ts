import { nativeCutover } from "@/lib/native-cutover";

export const issuedLabel = "Issued · Sending unconfirmed";

// All issue readers bind to the same verified chain, correlated to the visible quote q.
export const issuedEvidence = `
  from guided_quotation_issues i
  join quote_versions v on v.id=i.version_id and v.reason='issued' and v.quote_id=i.quote_id
  join guided_quotation_issue_grants g on g.id=i.grant_id and g.quote_id=i.quote_id
  join guided_quotation_pdfs p on p.quote_id=g.quote_id and p.owner_id=g.owner_id
    and p.decision_receipt=g.decision_receipt and p.conversion_receipt=g.pdf_receipt
  join command_receipts c on c.id=i.receipt_id and c.scope='sales.guided_quotation.issue'
    and c.actor_id=g.owner_id and c.idempotency_key=i.quote_id::text
    and c.result->>'quote'=i.quote_id::text and c.result->>'version'=i.version_id::text
    and c.result->>'grant'=g.id::text and c.result->>'pdf'=i.pdf_digest
    and c.result->>'approval'=p.decision_receipt::text and c.result->>'internal'=p.conversion_receipt::text
    and c.result->>'commercial'=p.commercial_digest
  join command_receipts f on f.id=p.conversion_receipt and f.scope='sales.guided_quotation.pdf'
    and f.actor_id=g.owner_id and f.idempotency_key=i.quote_id::text and f.result->>'quoteId'=i.quote_id::text
    and f.result->>'decision'=g.decision_receipt::text and f.result->>'pdf'=p.pdf_digest
    and f.result->>'commercial'=p.commercial_digest and f.result->>'digest'=p.approved_digest
    and f.result->>'snapshot'=encode(sha256(convert_to(p.snapshot::text,'UTF8')),'hex')
  join command_receipts d on d.id=g.decision_receipt and d.scope='quote.guided_decision'
    and d.result->>'decision'='approved' and d.result->>'quoteId'=i.quote_id::text
  join human_approvals a on a.id::text=d.idempotency_key and a.assigned_to=d.actor_id
    and a.status='approved' and a.approval_type='quote_send' and a.requested_by=g.owner_id
    and a.assigned_to<>a.requested_by and a.context_data->>'sales_digest'=p.approved_digest
    and a.context_data->>'quote_id'=i.quote_id::text and d.result->>'approvalId'=a.id::text
  left join leads l on l.id=q.lead_id and q.client_id is null
  left join clients cl on cl.id=q.client_id and q.lead_id is null
  left join accounts cla on cla.id=cl.account_id
  where i.quote_id=q.id and i.version_id=q.issued_version_id and g.owner_id=q.created_by
    and a.assigned_to=q.approved_by and v.created_by=g.owner_id
    and p.lead_id is not distinct from q.lead_id and p.client_id is not distinct from q.client_id
    and ((q.lead_id is not null and q.client_id is null and l.assigned_to=g.owner_id)
      or (q.lead_id is null and q.client_id is not null and cl.account_owner=g.owner_id
        and q.account_id=cl.account_id and cla.account_owner=g.owner_id))
    and v.snapshot->>'id'=q.id::text and v.snapshot->>'number'=q.number
    and v.snapshot->>'currency'=q.currency and v.snapshot->'line_items'=q.line_items
    and v.snapshot->'total_value'=to_jsonb(q.total_value)
    and i.document->>'number'=q.number and i.document->'total'=to_jsonb(q.total_value)
    and i.document->>'company'=v.snapshot->>'customer_name'`;

// q is the caller's visible quote. Keep the stored lifecycle value for legacy
// callers, and describe sending separately in Sales views.
export function issueStageSql() {
  if (!nativeCutover()) return "null::text";
  const active = process.env.CLIENTOPS_GUIDED_QUOTE_ISSUANCE === "true";
  const verified = active ? `exists(select 1 ${issuedEvidence})` : "false";
  const pilot = active
    ? "exists(select 1 from guided_quotation_issue_grants g where g.quote_id=q.id)"
    : "false";
  return `case when q.sales_brief_id is not null and q.status in ('sent','viewed')
    and (q.pdf_url=('/api/guided-quotation-issued-pdf?id='||q.id::text) or ${pilot}) then
    case when not ${verified} then 'reconcile'
      when q.valid_until>=(current_timestamp at time zone 'Asia/Singapore')::date then 'issued'
      else 'expired' end end`;
}
