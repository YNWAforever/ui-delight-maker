create table sales_call_reviews (
  id uuid primary key,
  owner_id text not null references profiles(id) on delete cascade,
  client_digest text not null check (length(client_digest) = 64),
  consent_digest text not null check (length(consent_digest) = 64),
  subject_digest text not null check (length(subject_digest) = 64),
  sealed text,
  state text not null default 'pending' check (state in ('pending', 'saved', 'cancelled', 'superseded')),
  receipt_id uuid unique references command_receipts(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  check ((state = 'pending') = (sealed is not null)),
  check ((state = 'saved') = (receipt_id is not null))
);

create index sales_call_review_owner on sales_call_reviews(owner_id, expires_at);
create unique index sales_call_review_subject on sales_call_reviews(owner_id, subject_digest) where state = 'pending';
