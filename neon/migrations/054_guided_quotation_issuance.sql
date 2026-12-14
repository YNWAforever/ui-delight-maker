-- The pilot authorizes one owner and one previously reviewed document.
create unique index guided_quotation_pdf_binding on guided_quotation_pdfs
  (quote_id,owner_id,decision_receipt,conversion_receipt);

create table guided_quotation_issue_grants (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  quote_id uuid not null,
  decision_receipt uuid not null,
  pdf_receipt uuid not null,
  granted_by text not null check (length(trim(granted_by))>0),
  reason text not null check (length(trim(reason)) between 10 and 500),
  seeded_approval boolean not null default false,
  granted_at timestamptz not null default now(),
  expires_at timestamptz not null default now()+interval '168 hours',
  revoked_at timestamptz,
  revoked_by text,
  unique (id,quote_id),
  foreign key (quote_id,owner_id,decision_receipt,pdf_receipt)
    references guided_quotation_pdfs(quote_id,owner_id,decision_receipt,conversion_receipt),
  check (expires_at>granted_at and expires_at<=granted_at+interval '168 hours'),
  check ((revoked_at is null and revoked_by is null) or
    (revoked_at is not null and revoked_at>=granted_at and nullif(trim(revoked_by),'') is not null))
);
create unique index guided_quotation_current_grant on guided_quotation_issue_grants(quote_id)
  where revoked_at is null;

create table guided_quotation_issues (
  quote_id uuid primary key,
  grant_id uuid not null unique,
  version_id uuid not null unique references quote_versions(id),
  receipt_id uuid not null unique references command_receipts(id),
  document jsonb not null check (jsonb_typeof(document)='object'),
  pdf bytea not null check (octet_length(pdf) between 100 and 8000000),
  pdf_digest text not null check (pdf_digest=encode(sha256(pdf),'hex')),
  foreign key (grant_id,quote_id) references guided_quotation_issue_grants(id,quote_id)
);
create trigger guided_quotation_issue_immutable
  before update or delete on guided_quotation_issues
  for each row execute function guard_quote_version_integrity();
