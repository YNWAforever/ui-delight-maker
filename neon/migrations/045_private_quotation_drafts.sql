-- Private proposal workflow. No active lead, issued quote, job or delivery record.
create table sales_quotation_reviews (
  id uuid primary key,
  owner_id text not null references profiles(id),
  brief_id uuid not null references sales_campaign_briefs(id),
  client_digest text not null check(length(client_digest)=64),
  consent_digest text not null check(length(consent_digest)=64),
  sealed text,
  state text not null default 'pending' check(state in ('pending','cancelled','superseded','saved')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  unique(owner_id,brief_id,id),
  check((state='pending')=(sealed is not null))
);
create unique index quotation_review_current on sales_quotation_reviews(owner_id,brief_id) where state='pending';
create index quotation_review_expiry on sales_quotation_reviews(owner_id,expires_at) where state<>'saved';

create table sales_quotation_drafts (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  brief_id uuid not null,
  review_id uuid not null unique,
  receipt_id uuid not null unique references command_receipts(id),
  offer jsonb not null check(jsonb_typeof(offer)='object' and offer ?& array['company','currency','lines','total','campaign_receipt','source_hash']),
  reviewer_id text references profiles(id),
  status text not null check(status in ('draft','pending_manager','approved','rejected')),
  created_at timestamptz not null default now(),
  submitted_at timestamptz,
  decision_at timestamptz,
  decision_receipt uuid unique references command_receipts(id),
  notes text check(length(notes)<=800),
  foreign key(owner_id,brief_id,review_id) references sales_quotation_reviews(owner_id,brief_id,id),
  check(reviewer_id is null or reviewer_id<>owner_id),
  check(status='draft' or reviewer_id is not null),
  check((status='draft')=(submitted_at is null)),
  check((status in ('approved','rejected'))=(decision_at is not null)),
  check((decision_at is null)=(decision_receipt is null)),
  check(status<>'rejected' or length(trim(coalesce(notes,'')))>0)
);
create unique index quotation_draft_active on sales_quotation_drafts(owner_id,brief_id) where status<>'rejected';
create index quotation_draft_reviewer on sales_quotation_drafts(reviewer_id,status);
create index quotation_draft_history on sales_quotation_drafts(owner_id,created_at desc);
