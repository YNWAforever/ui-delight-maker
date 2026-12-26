-- Owner-confirmed sales calls and their dated follow-up tasks.
-- Call history and saved receipts are immutable; existing CRM records are not rewritten.
create table sales_call_reviews (
  id uuid primary key,
  owner_id text not null references profiles(id) on delete restrict,
  target_key text not null check (length(target_key) between 1 and 80),
  consent_digest text not null check (length(consent_digest) = 64),
  sealed text,
  state text not null default 'pending'
    constraint sales_call_reviews_state_check check (state in ('pending','saved','cancelled','superseded','expired')),
  expires_at timestamptz not null,
  receipt_id uuid unique references command_receipts(id) on delete restrict,
  created_at timestamptz not null default clock_timestamp(),
  constraint sales_call_reviews_expiry_check check (expires_at > created_at),
  constraint sales_call_reviews_sealed_check check ((state = 'pending') = (sealed is not null)),
  constraint sales_call_reviews_receipt_check check ((state = 'saved') = (receipt_id is not null))
);

create unique index sales_call_reviews_pending_uidx
  on sales_call_reviews(owner_id, target_key) where state = 'pending';
create index sales_call_reviews_owner_idx
  on sales_call_reviews(owner_id, created_at desc);
create index sales_call_reviews_expiry_idx
  on sales_call_reviews(expires_at) where state = 'pending';

create table sales_call_logs (
  id uuid primary key default gen_random_uuid(),
  review_id uuid not null unique references sales_call_reviews(id) on delete restrict,
  actor_id text not null references profiles(id) on delete restrict,
  target_kind text not null
    constraint sales_call_logs_target_kind_check check (target_kind in ('lead','engagement','quote','general')),
  target_id uuid,
  outcome text not null
    constraint sales_call_logs_outcome_check check (outcome in ('connected','no_answer','voicemail','follow_up','not_interested')),
  summary text not null
    constraint sales_call_logs_summary_check check (length(btrim(summary)) between 1 and 1200),
  occurred_at timestamptz not null,
  next_task_title text not null
    constraint sales_call_logs_next_task_title_check check (length(btrim(next_task_title)) between 1 and 255),
  task_id uuid not null unique references tasks(id) on delete restrict,
  task_due_date date not null,
  receipt_id uuid not null unique references command_receipts(id) on delete restrict,
  created_at timestamptz not null default clock_timestamp(),
  constraint sales_call_logs_target_check check ((target_kind = 'general') = (target_id is null)),
  constraint sales_call_logs_occurred_check check (occurred_at <= created_at + interval '5 minutes')
);

create index sales_call_logs_actor_occurred_idx
  on sales_call_logs(actor_id, occurred_at desc);
create index sales_call_logs_target_occurred_idx
  on sales_call_logs(actor_id, target_kind, target_id, occurred_at desc);

create or replace function guard_sales_call_log_immutable()
returns trigger language plpgsql as $$
begin
  raise exception 'Saved sales calls are immutable and retained with their receipt' using errcode = '23514';
end;
$$;

create trigger sales_call_logs_immutable
before update or delete on sales_call_logs
for each row execute function guard_sales_call_log_immutable();

create or replace function guard_sales_call_review_immutable()
returns trigger language plpgsql as $$
begin
  if old.state = 'saved' or old.receipt_id is not null then
    raise exception 'Saved sales call review is immutable' using errcode = '23514';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

create trigger sales_call_reviews_saved_immutable
before update or delete on sales_call_reviews
for each row execute function guard_sales_call_review_immutable();

create table campaign_sales_task_links (
  member_id uuid primary key references campaign_members(id) on delete cascade,
  task_id uuid not null unique references tasks(id) on delete restrict
);
