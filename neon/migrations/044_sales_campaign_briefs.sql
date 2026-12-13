-- Private planning only. The source remains a draft and no delivery work is queued.
create table sales_campaign_brief_reviews (
  id uuid primary key,
  owner_id text not null references profiles(id) on delete cascade,
  draft_id uuid not null references sales_lead_drafts(id) on delete cascade,
  client_digest text not null check(length(client_digest)=64),
  consent_digest text not null check(length(consent_digest)=64),
  sealed text,
  state text not null default 'pending' check(state in ('pending','cancelled','superseded','saved')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  unique(owner_id,draft_id,id),
  check((state='pending')=(sealed is not null))
);
create unique index campaign_brief_pending on sales_campaign_brief_reviews(owner_id,draft_id) where state='pending';
create index campaign_brief_expiry on sales_campaign_brief_reviews(owner_id,expires_at) where state<>'saved';

create table sales_campaign_briefs (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  draft_id uuid not null,
  review_id uuid not null unique,
  receipt_id uuid not null unique references command_receipts(id),
  brief jsonb not null check(jsonb_typeof(brief)='object' and brief ?& array['title','objective','email_subject','email_body','whatsapp_message','lead_receipt']),
  created_at timestamptz not null default now(),
  foreign key(owner_id,draft_id,review_id) references sales_campaign_brief_reviews(owner_id,draft_id,id) on delete cascade
);
create unique index campaign_brief_title on sales_campaign_briefs(owner_id,draft_id,lower(trim(brief->>'title')));
create index campaign_brief_history on sales_campaign_briefs(owner_id,created_at desc);
