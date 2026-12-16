create table consultation_conversion_reviews (
 id uuid primary key,
 owner_id text not null references profiles(id),
 task_id uuid not null references callback_task_links(task_id),
 outcome_receipt_id uuid not null references command_receipts(id),
 consent_digest text not null check(length(consent_digest)=64),
 sealed text,
 state text not null default 'pending' check(state in ('pending','saved','cancelled','superseded','expired')),
 expires_at timestamptz not null,
 receipt_id uuid unique references command_receipts(id),
 check ((state='pending')=(sealed is not null)),
 check ((state='saved')=(receipt_id is not null))
);
create unique index consultation_conversion_pending on consultation_conversion_reviews(task_id) where state='pending';
create index consultation_conversion_expiry on consultation_conversion_reviews(expires_at) where state='pending';
