import { nativeCutover } from "@/lib/native-cutover";

export const issuedLabel = "Issued · Sending unconfirmed";

// q is the caller's visible quote. Keep the stored lifecycle value for legacy
// callers, and describe sending separately in Sales views.
export function issueStageSql() {
  if (!nativeCutover()) return "null::text";
  const verified =
    process.env.CLIENTOPS_GUIDED_QUOTE_ISSUANCE === "true"
      ? `exists(
      select 1 from guided_quotation_issues x
      join quote_versions v on v.id=x.version_id and v.reason='issued' and v.quote_id=x.quote_id
      join command_receipts c on c.id=x.receipt_id and c.scope='sales.guided_quotation.issue'
        and c.actor_id=q.created_by and c.idempotency_key=q.id::text
        and c.result->>'quote'=q.id::text and c.result->>'version'=x.version_id::text
        and c.result->>'pdf'=x.pdf_digest
      where x.quote_id=q.id and x.version_id=q.issued_version_id)`
      : "false";
  return `case when q.sales_brief_id is not null and q.status in ('sent','viewed')
    and q.pdf_url=('/api/guided-quotation-issued-pdf?id='||q.id::text) then
    case when not ${verified} then 'reconcile'
      when q.valid_until>=(current_timestamp at time zone 'Asia/Singapore')::date then 'issued'
      else 'expired' end end`;
}
