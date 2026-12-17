create table guided_quote_approval_reviews (
  id uuid primary key,
  owner_id text not null references profiles(id),
  quote_id uuid not null references quotes(id) on delete restrict,
  reviewer_id text not null references profiles(id),
  brief_version integer not null,
  snapshot_digest text not null check (snapshot_digest ~ '^[a-f0-9]{64}$'),
  state text not null default 'pending'
    check (state in ('pending','confirmed','cancelled','superseded')),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  confirmed_at timestamptz,
  approval_id uuid unique references human_approvals(id) on delete restrict,
  receipt_id uuid unique references command_receipts(id) on delete restrict,
  check (expires_at > created_at),
  check (state <> 'confirmed' or (confirmed_at is not null and approval_id is not null and receipt_id is not null)),
  check (state = 'confirmed' or (confirmed_at is null and approval_id is null and receipt_id is null))
);

create unique index guided_quote_approval_reviews_pending_uidx
  on guided_quote_approval_reviews(owner_id, quote_id)
  where state = 'pending';

create index guided_quote_approval_reviews_expiry_idx
  on guided_quote_approval_reviews(expires_at)
  where state <> 'confirmed';

create or replace function guard_guided_quote_approval_reviews_integrity()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Guided quote approval reviews cannot be deleted' using errcode = '23514';
  end if;
  if old.state = 'confirmed' then
    raise exception 'Confirmed guided quote approval review is immutable' using errcode = '23514';
  end if;
  if old.state <> 'pending' then
    raise exception 'Closed guided quote approval review is immutable' using errcode = '23514';
  end if;
  if new.id is distinct from old.id
    or new.owner_id is distinct from old.owner_id
    or new.quote_id is distinct from old.quote_id
    or new.reviewer_id is distinct from old.reviewer_id
    or new.brief_version is distinct from old.brief_version
    or new.snapshot_digest is distinct from old.snapshot_digest
    or new.created_at is distinct from old.created_at
    or new.expires_at is distinct from old.expires_at
  then
    raise exception 'Guided quote approval review binding is immutable' using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger guided_quote_approval_reviews_integrity
before update or delete on guided_quote_approval_reviews
for each row execute function guard_guided_quote_approval_reviews_integrity();

create or replace function guard_guided_approval_receipt_integrity()
returns trigger language plpgsql as $$
begin
  if old.scope = 'quote.guided_approval_request' and old.result is not null then
    raise exception 'Completed guided approval receipt is immutable' using errcode = '23514';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

create trigger command_receipts_guided_approval_immutable
before update or delete on command_receipts
for each row execute function guard_guided_approval_receipt_integrity();
