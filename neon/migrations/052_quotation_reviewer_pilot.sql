-- UAT-only named reviewer for one guided quotation. No reporting-line or role changes.
create table sales_quote_reviewer_assignments (
  id uuid primary key default gen_random_uuid(),
  quote_id uuid not null references quotes(id),
  owner_id text not null references profiles(id),
  reviewer_id text not null references profiles(id),
  reason text not null check(char_length(btrim(reason)) between 10 and 500),
  assigned_at timestamptz not null default now(),
  revoked_at timestamptz,
  check(owner_id<>reviewer_id),
  check(revoked_at is null or revoked_at>=assigned_at)
);
create unique index sales_quote_reviewer_current on sales_quote_reviewer_assignments(quote_id) where revoked_at is null;
create index sales_quote_reviewer_by_reviewer on sales_quote_reviewer_assignments(reviewer_id,quote_id) where revoked_at is null;
