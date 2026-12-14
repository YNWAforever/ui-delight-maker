create table consultation_quote_reviews (
 id uuid primary key,
 owner_id text not null references profiles(id),
 brief_id uuid not null references sales_briefs(id),
 scope_receipt_id uuid not null references command_receipts(id),
 consent_digest text not null check(length(consent_digest)=64),
 kind text not null check(kind in ('revision','quote')),
 sealed text,
 state text not null default 'pending' check(state in ('pending','saved','cancelled','superseded','expired')),
 expires_at timestamptz not null,
 receipt_id uuid unique references command_receipts(id),
 check ((state='pending')=(sealed is not null)),
 check ((state='saved')=(receipt_id is not null))
);
create unique index consultation_quote_pending on consultation_quote_reviews(brief_id,kind) where state='pending';
create index consultation_quote_expiry on consultation_quote_reviews(expires_at) where state='pending';
