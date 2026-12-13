-- One confirmed, unissued official quote per private approval. Store only the
-- client-safe projection and its rendered PDF. The manager receipt remains the authority.
create table official_quotation_conversions (
  draft_id uuid primary key references sales_quotation_drafts(id),
  owner_id text not null references profiles(id),
  lead_id uuid not null references leads(id),
  quote_id uuid not null unique references quotes(id),
  decision_receipt uuid not null unique references command_receipts(id),
  conversion_receipt uuid not null unique references command_receipts(id),
  approved_digest text not null check(length(approved_digest)=64),
  commercial_digest text not null check(length(commercial_digest)=64),
  snapshot jsonb not null check(jsonb_typeof(snapshot)='object'),
  pdf bytea not null check(octet_length(pdf)>100 and octet_length(pdf)<=8000000),
  pdf_digest text not null check(pdf_digest=encode(sha256(pdf),'hex')),
  created_at timestamptz not null default now()
);
create index official_quotation_by_owner on official_quotation_conversions(owner_id,created_at desc);
