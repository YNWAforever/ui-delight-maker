create table proposal_option_reviews (
  id uuid primary key,
  owner_id text not null references profiles(id),
  opportunity_id uuid not null references deals(id) on delete restrict,
  client_digest text not null check (length(client_digest) = 64),
  consent_digest text not null check (length(consent_digest) = 64),
  sealed text,
  state text not null default 'pending'
    check (state in ('pending', 'cancelled', 'superseded', 'saved')),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  unique (owner_id, id),
  check ((state = 'pending') = (sealed is not null)),
  check (expires_at > created_at)
);

create unique index proposal_option_reviews_pending
  on proposal_option_reviews(owner_id, opportunity_id) where state = 'pending';

create function valid_proposal_option_ids(options jsonb)
returns boolean language sql immutable as $$
  select case when jsonb_typeof(options) = 'array' then
    jsonb_array_length(options) between 2 and 4
    and jsonb_array_length(options) = (
      select count(distinct option_id) from jsonb_to_recordset(options) as item(option_id uuid)
    )
  else false end
$$;

create table proposal_option_sets (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null references profiles(id),
  opportunity_id uuid not null references deals(id) on delete restrict,
  review_id uuid not null unique,
  receipt_id uuid not null unique references command_receipts(id) on delete restrict,
  snapshot jsonb not null check (valid_proposal_option_ids(snapshot->'options')),
  created_at timestamptz not null default clock_timestamp(),
  unique (owner_id, id),
  foreign key (owner_id, review_id) references proposal_option_reviews(owner_id, id) on delete restrict
);

create index proposal_option_sets_owner on proposal_option_sets(owner_id, created_at desc);

create table proposal_option_promotion_reviews (
  id uuid primary key,
  owner_id text not null references profiles(id),
  option_set_id uuid not null,
  option_id uuid not null,
  opportunity_id uuid not null references deals(id) on delete restrict,
  target_draft_id uuid references quotes(id) on delete restrict,
  target_digest text check (length(target_digest) = 64),
  client_digest text not null check (length(client_digest) = 64),
  consent_digest text not null check (length(consent_digest) = 64),
  sealed text,
  state text not null default 'pending'
    check (state in ('pending', 'cancelled', 'superseded', 'saved')),
  result_quote_id uuid references quotes(id) on delete restrict,
  receipt_id uuid unique references command_receipts(id) on delete restrict,
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  unique (owner_id, id),
  foreign key (owner_id, option_set_id) references proposal_option_sets(owner_id, id) on delete restrict,
  check ((state = 'pending') = (sealed is not null)),
  check (expires_at > created_at),
  check (target_draft_id is null or target_digest is not null),
  check ((state = 'saved') = (result_quote_id is not null)),
  check ((state = 'saved') = (receipt_id is not null)),
  check (target_draft_id is null or result_quote_id = target_draft_id)
);

create unique index proposal_option_promotion_reviews_pending
  on proposal_option_promotion_reviews(owner_id, opportunity_id) where state = 'pending';

create table proposal_option_promotions (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null references profiles(id),
  option_set_id uuid not null,
  option_id uuid not null,
  review_id uuid not null unique,
  receipt_id uuid not null unique references command_receipts(id) on delete restrict,
  opportunity_id uuid not null references deals(id) on delete restrict,
  quote_id uuid not null references quotes(id) on delete restrict,
  brief_id uuid not null references sales_briefs(id) on delete restrict,
  created_at timestamptz not null default clock_timestamp(),
  foreign key (owner_id, option_set_id) references proposal_option_sets(owner_id, id) on delete restrict,
  foreign key (owner_id, review_id) references proposal_option_promotion_reviews(owner_id, id) on delete restrict
);

create index proposal_option_promotions_by_set
  on proposal_option_promotions(owner_id, option_set_id, created_at desc);

create or replace function guard_proposal_option_review()
returns trigger language plpgsql as $$
declare
  result_fields text[] := array['state', 'sealed', 'result_quote_id', 'receipt_id'];
begin
  if tg_op = 'DELETE' or (tg_op = 'UPDATE' and old.state <> 'pending') then
    raise exception 'Proposal reviews cannot be deleted or reopened' using errcode = '23514';
  end if;
  if tg_op = 'UPDATE' and (
    new.state = 'pending' or
    (to_jsonb(new) - result_fields) is distinct from (to_jsonb(old) - result_fields)
  ) then
    raise exception 'Proposal review binding is immutable' using errcode = '23514';
  end if;
  if new.state in ('pending', 'saved') then
    perform 1 from deals
    where id = new.opportunity_id and owner = new.owner_id and status = 'open'
      and renewal_engagement_id is null
      and not exists (select 1 from sales_renewal_drafts where deal_id = new.opportunity_id)
    for share;
    if not found then
      raise exception 'Proposal review requires an eligible owned opportunity' using errcode = '23514';
    end if;
    if new.state = 'saved' and new.expires_at <= clock_timestamp() then
      raise exception 'Expired proposal review cannot be saved' using errcode = '23514';
    end if;
  end if;
  if tg_op = 'INSERT' and tg_table_name = 'proposal_option_promotion_reviews' then
    perform 1 from proposal_option_sets saved,
      jsonb_to_recordset(saved.snapshot->'options') as item(option_id uuid)
    where saved.id = new.option_set_id and saved.owner_id = new.owner_id
      and saved.opportunity_id = new.opportunity_id and item.option_id = new.option_id;
    if not found then
      raise exception 'Option does not belong to this saved proposal' using errcode = '23514';
    end if;
    if new.target_draft_id is not null then
      perform 1 from quotes draft join deals deal on deal.id = new.opportunity_id
      where draft.id = new.target_draft_id and draft.created_by = new.owner_id
        and (deal.quote_id is null or deal.quote_id = draft.id)
        and (draft.deal_id = deal.id or (draft.deal_id is null and deal.quote_id = draft.id))
      for share of draft;
      if not found then
        raise exception 'Target draft does not belong to this opportunity and owner' using errcode = '23514';
      end if;
    end if;
  end if;
  return new;
end;
$$;

create trigger proposal_option_reviews_integrity
before insert or update or delete on proposal_option_reviews
for each row execute function guard_proposal_option_review();

create trigger proposal_option_promotion_reviews_integrity
before insert or update or delete on proposal_option_promotion_reviews
for each row execute function guard_proposal_option_review();

create function guard_saved_proposal_option()
returns trigger language plpgsql as $$
begin
  raise exception 'Saved proposal sets and promotions are immutable' using errcode = '23514';
end;
$$;

create trigger proposal_option_sets_immutable
before update or delete on proposal_option_sets
for each row execute function guard_saved_proposal_option();

create trigger proposal_option_promotions_immutable
before update or delete on proposal_option_promotions
for each row execute function guard_saved_proposal_option();

create function check_proposal_option_save()
returns trigger language plpgsql as $$
declare
  reviewed_id uuid;
begin
  if tg_table_name in ('proposal_option_reviews', 'proposal_option_promotion_reviews') then
    reviewed_id := new.id;
  else
    reviewed_id := new.review_id;
  end if;
  if tg_table_name in ('proposal_option_reviews', 'proposal_option_sets') then
    perform 1 from proposal_option_reviews review
    join proposal_option_sets saved on saved.review_id = review.id
      and saved.opportunity_id = review.opportunity_id
    join command_receipts receipt on receipt.id = saved.receipt_id
      and receipt.scope = 'proposal.options.save' and receipt.actor_id = review.owner_id
      and receipt.idempotency_key = review.id::text and receipt.result is not null
    where review.id = reviewed_id and review.state = 'saved'
    for share of receipt;
  else
    perform 1 from proposal_option_promotion_reviews review
    join proposal_option_promotions promotion on promotion.review_id = review.id
      and promotion.opportunity_id = review.opportunity_id
      and promotion.option_set_id = review.option_set_id and promotion.option_id = review.option_id
      and promotion.receipt_id = review.receipt_id and promotion.quote_id = review.result_quote_id
    join command_receipts receipt on receipt.id = promotion.receipt_id
      and receipt.scope = 'proposal.options.promote' and receipt.actor_id = review.owner_id
      and receipt.idempotency_key = review.id::text and receipt.result is not null
    join deals deal on deal.id = promotion.opportunity_id and deal.quote_id = promotion.quote_id
    join quotes quote on quote.id = promotion.quote_id and quote.created_by = promotion.owner_id
      and quote.sales_brief_id = promotion.brief_id and (quote.deal_id is null or quote.deal_id = deal.id)
    join sales_briefs brief on brief.id = promotion.brief_id and brief.created_by = promotion.owner_id
    where review.id = reviewed_id and review.state = 'saved'
    for share of receipt, deal, quote, brief;
  end if;
  if not found then
    raise exception 'Proposal result must match its saved review and completed receipt' using errcode = '23514';
  end if;
  return null;
end;
$$;

create constraint trigger proposal_option_review_saved
after insert or update on proposal_option_reviews deferrable initially deferred
for each row when (new.state = 'saved') execute function check_proposal_option_save();

create constraint trigger proposal_option_set_saved
after insert on proposal_option_sets deferrable initially deferred
for each row execute function check_proposal_option_save();

create constraint trigger proposal_option_promotion_review_saved
after insert or update on proposal_option_promotion_reviews deferrable initially deferred
for each row when (new.state = 'saved') execute function check_proposal_option_save();

create constraint trigger proposal_option_promotion_saved
after insert on proposal_option_promotions deferrable initially deferred
for each row execute function check_proposal_option_save();
