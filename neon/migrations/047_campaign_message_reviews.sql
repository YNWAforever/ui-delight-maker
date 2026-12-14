-- Encrypted message reviews. Confirmed copy uses the existing campaign outreach draft store.
create table campaign_message_reviews (
  id uuid primary key,
  owner_id text not null references profiles(id) on delete cascade,
  campaign_id uuid not null references campaigns(id) on delete cascade,
  session_id uuid references campaign_sessions(id) on delete cascade,
  purpose text not null check(purpose in ('outreach','invitation','logistics','thanks','recording')),
  client_digest text not null check(length(client_digest)=64),
  consent_digest text not null check(length(consent_digest)=64),
  sealed text,
  draft_id uuid unique references campaign_outreach_drafts(id) on delete cascade,
  receipt_id uuid unique references command_receipts(id),
  state text not null default 'pending' check(state in ('pending','cancelled','superseded','saved')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  check((purpose='outreach')=(session_id is null)),
  check((state='pending')=(sealed is not null)),
  check((state='saved')=(draft_id is not null)),
  check((state='saved')=(receipt_id is not null))
);
create unique index campaign_message_pending on campaign_message_reviews(owner_id,campaign_id,coalesce(session_id,campaign_id),purpose) where state='pending';
create index campaign_message_expiry on campaign_message_reviews(owner_id,expires_at) where state<>'saved';
