-- Isolated callback consent pilot. No customer text, access credentials or raw handles.
create table callback_reviews (
  id uuid primary key default gen_random_uuid(),
  actor_id text not null references profiles(id) on delete cascade,
  client_digest text not null check (length(client_digest)=64),
  consent_digest text not null check (length(consent_digest)=64),
  handle_digest text not null unique check (length(handle_digest)=64),
  preview_digest text not null check(length(preview_digest)=64),
  selection_ref text not null check(length(selection_ref)=24),
  campaign_id uuid not null,
  session_id uuid not null,
  member_id uuid not null,
  due_date date not null,
  mode text not null check(mode in ('test','save')),
  channel text not null check(channel in ('card','form')),
  state text not null default 'pending' check (state in ('pending','cancelled','superseded','saved','tested','edited')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  receipt_id uuid references command_receipts(id),
  check ((state='saved')=(receipt_id is not null)),
  check (state <> 'saved' or mode='save'),
  check (state <> 'tested' or mode='test'),
  foreign key(session_id,campaign_id) references campaign_sessions(id,campaign_id) on delete cascade,
  foreign key(member_id,campaign_id) references campaign_members(id,campaign_id) on delete cascade
);
create unique index callback_reviews_current_idx on callback_reviews(actor_id,member_id,mode) where state='pending';
create index callback_reviews_expiry_idx on callback_reviews(expires_at);
