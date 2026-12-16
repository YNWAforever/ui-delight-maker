-- One independently verified client acceptance turns a saved renewal into its own job.
create table guided_quotation_acceptances (
  id uuid primary key default gen_random_uuid(),
  renewal_draft_id uuid not null unique references sales_renewal_drafts(id) on delete restrict,
  engagement_id uuid not null references engagements(id) on delete restrict,
  baseline_quote_id uuid references quotes(id) on delete restrict,
  quote_id uuid not null unique references quotes(id) on delete restrict,
  issued_version_id uuid not null unique references quote_versions(id) on delete restrict,
  accepted_version_id uuid not null unique references quote_versions(id) on delete restrict,
  client_indicated_outcome_id uuid not null unique references guided_quotation_outcomes(id) on delete restrict,
  sales_owner_id text not null references profiles(id) on delete restrict,
  accounting_actor_id text not null references profiles(id) on delete restrict,
  evidence_kind text not null check (evidence_kind in ('signed_document','client_email','purchase_order')),
  evidence_reference text not null check (
    char_length(btrim(evidence_reference)) between 1 and 255 and evidence_reference !~ E'[\\r\\n]'
  ),
  job_sheet_id uuid not null unique references job_sheets(id) on delete restrict,
  receipt_id uuid not null unique references command_receipts(id) on delete restrict,
  created_at timestamptz not null default now(),
  check (accounting_actor_id <> sales_owner_id)
);
create unique index guided_quotation_acceptance_cycle
  on guided_quotation_acceptances(
    engagement_id, coalesce(baseline_quote_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );
create index guided_quotation_acceptance_owner
  on guided_quotation_acceptances(sales_owner_id,created_at desc);

create or replace function guard_guided_quotation_acceptance_integrity()
returns trigger language plpgsql as $$
begin
  raise exception 'Guided quotation acceptance is immutable' using errcode = '23514';
end;
$$;
create trigger guided_quotation_acceptance_immutable
before update or delete on guided_quotation_acceptances
for each row execute function guard_guided_quotation_acceptance_integrity();
