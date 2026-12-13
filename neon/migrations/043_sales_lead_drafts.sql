-- Lead previews are temporary and encrypted. Only a confirmed draft stores lead fields.
create table sales_lead_reviews (
  id uuid primary key,
  owner_id text not null references profiles(id) on delete cascade,
  client_digest text not null check(length(client_digest)=64),
  consent_digest text not null check(length(consent_digest)=64),
  match_digest text not null check(length(match_digest)=64),
  sealed text,
  state text not null default 'pending' check(state in ('pending','saved','cancelled','superseded')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  unique(owner_id,id),
  check((state='pending')=(sealed is not null))
);
create unique index sales_lead_pending_match on sales_lead_reviews(owner_id,match_digest) where state='pending';
create index sales_lead_review_expiry on sales_lead_reviews(owner_id,expires_at) where state<>'saved';

-- Private drafts never enter leads or downstream sales automation.
create table sales_lead_drafts (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null references profiles(id) on delete cascade,
  review_id uuid not null unique,
  receipt_id uuid not null unique references command_receipts(id),
  company_name text not null check(length(trim(company_name)) between 1 and 255),
  source text not null check(source in ('manual','whatsapp','email','website','event','linkedin','csv')),
  enquiry_text text not null check(length(trim(enquiry_text)) between 1 and 2000),
  next_step text not null check(length(trim(next_step)) between 1 and 500),
  contact_name text,
  contact_email text,
  contact_phone text,
  created_at timestamptz not null default now(),
  foreign key(owner_id,review_id) references sales_lead_reviews(owner_id,id)
);
create unique index sales_lead_draft_company on sales_lead_drafts(owner_id,lower(trim(company_name)));
create unique index sales_lead_draft_email on sales_lead_drafts(owner_id,lower(trim(contact_email))) where contact_email is not null;
create index sales_lead_draft_history on sales_lead_drafts(owner_id,created_at desc);
