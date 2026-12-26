alter table sales_call_reviews
  add column if not exists target_key text check (length(target_key) between 1 and 80),
  add column if not exists client_digest text check (length(client_digest) = 64),
  add column if not exists subject_digest text check (length(subject_digest) = 64);

alter table sales_call_reviews
  alter column target_key drop not null,
  alter column client_digest drop not null,
  alter column subject_digest drop not null,
  alter column created_at set default clock_timestamp(),
  drop constraint if exists sales_call_reviews_owner_id_fkey,
  add constraint sales_call_reviews_owner_id_fkey
    foreign key (owner_id) references profiles(id) on delete restrict,
  drop constraint if exists sales_call_reviews_state_check,
  add constraint sales_call_reviews_state_check
    check (state in ('pending','saved','cancelled','superseded','expired')),
  drop constraint if exists sales_call_reviews_expiry_check,
  add constraint sales_call_reviews_expiry_check check (expires_at > created_at),
  add constraint sales_call_reviews_layout_check check (
    (target_key is null and client_digest is not null and subject_digest is not null)
    or (target_key is not null and client_digest is null and subject_digest is null)
  );

create index if not exists sales_call_review_owner on sales_call_reviews(owner_id, expires_at);
create unique index if not exists sales_call_review_subject
  on sales_call_reviews(owner_id, subject_digest) where state = 'pending';
create unique index if not exists sales_call_reviews_pending_uidx
  on sales_call_reviews(owner_id, target_key) where state = 'pending';
create index if not exists sales_call_reviews_owner_idx
  on sales_call_reviews(owner_id, created_at desc);
create index if not exists sales_call_reviews_expiry_idx
  on sales_call_reviews(expires_at) where state = 'pending';

create table if not exists sales_call_logs (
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

create index if not exists sales_call_logs_actor_occurred_idx
  on sales_call_logs(actor_id, occurred_at desc);
create index if not exists sales_call_logs_target_occurred_idx
  on sales_call_logs(actor_id, target_kind, target_id, occurred_at desc);

create or replace function guard_sales_call_log_immutable()
returns trigger language plpgsql as $$
begin
  raise exception 'Saved sales calls are immutable and retained with their receipt' using errcode = '23514';
end;
$$;

drop trigger if exists sales_call_logs_immutable on sales_call_logs;
create trigger sales_call_logs_immutable
before update or delete on sales_call_logs
for each row execute function guard_sales_call_log_immutable();

create or replace function guard_sales_call_review_immutable()
returns trigger language plpgsql as $$
begin
  if old.target_key is not null and (old.state = 'saved' or old.receipt_id is not null) then
    raise exception 'Saved sales call review is immutable' using errcode = '23514';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

drop trigger if exists sales_call_reviews_saved_immutable on sales_call_reviews;
create trigger sales_call_reviews_saved_immutable
before update or delete on sales_call_reviews
for each row execute function guard_sales_call_review_immutable();

create table if not exists campaign_sales_task_links (
  member_id uuid primary key references campaign_members(id) on delete cascade,
  task_id uuid not null unique references tasks(id) on delete restrict
);
