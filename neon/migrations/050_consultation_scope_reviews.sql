create table consultation_scope_reviews (
 id uuid primary key,
 owner_id text not null references profiles(id),
 lead_id uuid not null references leads(id),
 conversion_receipt_id uuid not null references command_receipts(id),
 consent_digest text not null check(length(consent_digest)=64),
 sealed text,
 state text not null default 'pending' check(state in ('pending','saved','cancelled','superseded','expired')),
 expires_at timestamptz not null,
 brief_id uuid unique references sales_briefs(id),
 receipt_id uuid unique references command_receipts(id),
 check ((state='pending')=(sealed is not null)),
 check ((state='saved')=(brief_id is not null)),
 check ((state='saved')=(receipt_id is not null))
);
create unique index consultation_scope_pending on consultation_scope_reviews(lead_id) where state='pending';
create unique index consultation_scope_saved on consultation_scope_reviews(lead_id) where state='saved';
create index consultation_scope_expiry on consultation_scope_reviews(expires_at) where state='pending';
