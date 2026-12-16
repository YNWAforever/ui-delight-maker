-- UAT-only manual quote send, follow-up and client outcome evidence.
create table guided_quotation_sends (
  id uuid primary key default gen_random_uuid(),
  quote_id uuid not null references quotes(id) on delete restrict,
  brief_id uuid not null references sales_briefs(id) on delete restrict,
  version_id uuid not null references quote_versions(id) on delete restrict,
  owner_id text not null references profiles(id) on delete restrict,
  channel text not null check (channel in ('email','whatsapp','other')),
  reported_sent_at timestamptz not null,
  external_reference text check (
    external_reference is null or char_length(btrim(external_reference)) between 1 and 120
  ),
  receipt_id uuid not null unique references command_receipts(id) on delete restrict,
  supersedes_id uuid unique references guided_quotation_sends(id) on delete restrict,
  superseded_at timestamptz,
  created_at timestamptz not null default now(),
  check (superseded_at is null or superseded_at >= created_at)
);
create unique index guided_quotation_one_active_send
  on guided_quotation_sends(version_id) where superseded_at is null;
create index guided_quotation_send_history
  on guided_quotation_sends(quote_id,created_at desc);

create or replace function guard_guided_quotation_send_integrity()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Guided quotation send is immutable' using errcode = '23514';
  end if;
  if new.quote_id is distinct from old.quote_id
    or new.brief_id is distinct from old.brief_id
    or new.version_id is distinct from old.version_id
    or new.owner_id is distinct from old.owner_id
    or new.channel is distinct from old.channel
    or new.reported_sent_at is distinct from old.reported_sent_at
    or new.external_reference is distinct from old.external_reference
    or new.receipt_id is distinct from old.receipt_id
    or new.supersedes_id is distinct from old.supersedes_id
    or new.created_at is distinct from old.created_at
  then
    raise exception 'Guided quotation send is immutable' using errcode = '23514';
  end if;
  return new;
end;
$$;
create trigger guided_quotation_send_integrity
before update or delete on guided_quotation_sends
for each row execute function guard_guided_quotation_send_integrity();

create table guided_quotation_outcomes (
  id uuid primary key default gen_random_uuid(),
  send_id uuid not null references guided_quotation_sends(id) on delete restrict,
  quote_id uuid not null references quotes(id) on delete restrict,
  brief_id uuid not null references sales_briefs(id) on delete restrict,
  version_id uuid not null references quote_versions(id) on delete restrict,
  owner_id text not null references profiles(id) on delete restrict,
  kind text not null check (kind in (
    'no_response','interested','changes_requested','client_indicated_acceptance',
    'declined','wrong_contact'
  )),
  summary text check (summary is null or char_length(btrim(summary)) between 1 and 1000),
  next_follow_up_date date,
  previous_outcome_id uuid references guided_quotation_outcomes(id) on delete restrict,
  is_correction boolean not null default false,
  receipt_id uuid not null unique references command_receipts(id) on delete restrict,
  superseded_at timestamptz,
  created_at timestamptz not null default now(),
  check (
    (kind in ('no_response','interested') and next_follow_up_date is not null)
    or (kind not in ('no_response','interested') and next_follow_up_date is null)
  ),
  check (
    (kind in ('changes_requested','declined','wrong_contact')
      and nullif(btrim(summary),'') is not null)
    or kind not in ('changes_requested','declined','wrong_contact')
  ),
  check (superseded_at is null or superseded_at >= created_at)
);
create index guided_quotation_outcome_sequence
  on guided_quotation_outcomes(send_id,created_at,id);
create unique index guided_quotation_uncorrected_current
  on guided_quotation_outcomes(previous_outcome_id)
  where superseded_at is null and is_correction;

create table guided_quotation_followups (
  id uuid primary key default gen_random_uuid(),
  quote_id uuid not null references quotes(id) on delete restrict,
  brief_id uuid not null references sales_briefs(id) on delete restrict,
  version_id uuid not null references quote_versions(id) on delete restrict,
  send_id uuid not null references guided_quotation_sends(id) on delete restrict,
  task_id uuid not null unique references tasks(id) on delete restrict,
  owner_id text not null references profiles(id) on delete restrict,
  due_date date not null,
  state text not null default 'active' check (state in ('active','completed','superseded')),
  last_outcome_id uuid references guided_quotation_outcomes(id) on delete restrict,
  receipt_id uuid not null unique references command_receipts(id) on delete restrict,
  created_at timestamptz not null default now(),
  closed_at timestamptz,
  check ((state = 'active') = (closed_at is null))
);
create unique index guided_quotation_one_active_followup
  on guided_quotation_followups(brief_id) where state = 'active';
create index guided_quotation_followup_due
  on guided_quotation_followups(owner_id,due_date) where state = 'active';

create or replace function guard_guided_quotation_outcome_integrity()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Guided quotation outcome is immutable' using errcode = '23514';
  end if;
  if new.send_id is distinct from old.send_id
    or new.quote_id is distinct from old.quote_id
    or new.brief_id is distinct from old.brief_id
    or new.version_id is distinct from old.version_id
    or new.owner_id is distinct from old.owner_id
    or new.kind is distinct from old.kind
    or new.summary is distinct from old.summary
    or new.next_follow_up_date is distinct from old.next_follow_up_date
    or new.previous_outcome_id is distinct from old.previous_outcome_id
    or new.is_correction is distinct from old.is_correction
    or new.receipt_id is distinct from old.receipt_id
    or new.created_at is distinct from old.created_at
  then
    raise exception 'Guided quotation outcome is immutable' using errcode = '23514';
  end if;
  return new;
end;
$$;
create trigger guided_quotation_outcome_integrity
before update or delete on guided_quotation_outcomes
for each row execute function guard_guided_quotation_outcome_integrity();
