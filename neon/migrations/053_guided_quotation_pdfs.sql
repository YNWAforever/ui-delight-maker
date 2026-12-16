-- One browser-confirmed, unissued official PDF snapshot per approved guided quotation.
create table guided_quotation_pdfs (
  quote_id uuid primary key references quotes(id) on delete restrict,
  owner_id text not null references profiles(id),
  lead_id uuid not null references leads(id),
  decision_receipt uuid not null unique references command_receipts(id),
  conversion_receipt uuid not null unique references command_receipts(id),
  approved_digest text not null check(length(approved_digest)=64),
  commercial_digest text not null check(length(commercial_digest)=64),
  snapshot jsonb not null check(jsonb_typeof(snapshot)='object'),
  pdf bytea not null check(octet_length(pdf)>100 and octet_length(pdf)<=8000000),
  pdf_digest text not null check(pdf_digest=encode(sha256(pdf),'hex')),
  created_at timestamptz not null default now()
);
create index guided_quotation_pdfs_by_owner on guided_quotation_pdfs(owner_id,created_at desc);
