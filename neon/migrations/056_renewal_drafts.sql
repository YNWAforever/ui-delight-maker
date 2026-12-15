-- Browser-confirmed renewal drafts. Private reviews expire. Saving creates one
-- sales brief, quotation draft and open opportunity for the owning salesperson.
alter table deals
  add column if not exists renewal_engagement_id uuid references engagements(id) on delete set null;

create index if not exists deals_renewal_engagement_idx
  on deals(renewal_engagement_id) where renewal_engagement_id is not null;

create unique index if not exists deals_open_renewal_engagement
  on deals(renewal_engagement_id)
  where status = 'open' and renewal_engagement_id is not null;

create table sales_renewal_reviews (
  id uuid primary key,
  owner_id text not null references profiles(id),
  engagement_id uuid not null references engagements(id) on delete restrict,
  baseline_quote_id uuid references quotes(id) on delete restrict,
  client_digest text not null check (length(client_digest) = 64),
  consent_digest text not null check (length(consent_digest) = 64),
  sealed text,
  state text not null default 'pending'
    check (state in ('pending', 'cancelled', 'superseded', 'saved')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  unique (owner_id, id),
  check ((state = 'pending') = (sealed is not null))
);

create unique index sales_renewal_review_current
  on sales_renewal_reviews(owner_id, engagement_id) where state = 'pending';
create index sales_renewal_review_expiry
  on sales_renewal_reviews(owner_id, expires_at) where state <> 'saved';

create table sales_renewal_drafts (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null references profiles(id),
  engagement_id uuid not null references engagements(id) on delete restrict,
  client_id uuid not null references clients(id) on delete restrict,
  account_id uuid not null references accounts(id) on delete restrict,
  baseline_quote_id uuid references quotes(id) on delete restrict,
  source_job_id uuid references job_sheets(id) on delete set null,
  review_id uuid not null unique references sales_renewal_reviews(id) on delete restrict,
  receipt_id uuid not null unique references command_receipts(id) on delete restrict,
  deal_id uuid not null unique references deals(id) on delete restrict,
  brief_id uuid not null unique references sales_briefs(id) on delete restrict,
  quote_id uuid not null unique references quotes(id) on delete restrict,
  proposal jsonb not null
    check (
      jsonb_typeof(proposal) = 'object'
      and proposal ?& array['company', 'goal', 'title', 'currency', 'lines', 'total', 'source_hash']
      and proposal->>'source_hash' ~ '^[a-f0-9]{64}$'
    ),
  created_at timestamptz not null default now(),
  foreign key (owner_id, review_id) references sales_renewal_reviews(owner_id, id)
);

create index sales_renewal_drafts_owner
  on sales_renewal_drafts(owner_id, created_at desc);
create index sales_renewal_drafts_engagement
  on sales_renewal_drafts(engagement_id, created_at desc);
