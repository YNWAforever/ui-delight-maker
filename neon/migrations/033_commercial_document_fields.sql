create table if not exists quote_number_years (
  year integer primary key check (year between 1 and 9999),
  last_number integer not null check (last_number between 1 and 99999)
);

-- Existing references can include duplicates. Reserve their sequence range without rewriting them.
insert into quote_number_years (year, last_number)
select substring(number from 2 for 4)::integer, max(right(number, 5)::integer)
from quotes
where number ~ '^Q[0-9]{9}$'
  and substring(number from 2 for 4) <> '0000'
  and right(number, 5) <> '00000'
group by 1
on conflict (year) do update
set last_number = greatest(quote_number_years.last_number, excluded.last_number);

alter table quotes add column if not exists number_generated boolean not null default false
  constraint quotes_number_generated_check
  check (not number_generated or (number is not null and number ~ '^Q[0-9]{9}$' and right(number, 5) <> '00000'));
create unique index if not exists quotes_generated_number_unique on quotes (number)
  where number_generated;

alter table quote_templates add column if not exists business_unit text unique
  check (business_unit in ('fimmick', 'adfocate', 'fimmick_crm', 'eldage', 'kinnso'));
alter table quote_templates add column if not exists default_terms_and_conditions text;
alter table quotes add column if not exists business_unit text
  check (business_unit in ('fimmick', 'adfocate', 'fimmick_crm', 'eldage', 'kinnso'));
alter table quotes add column if not exists terms_and_conditions text;

insert into quote_templates (business_unit, name) values
  ('fimmick', 'Fimmick'),
  ('adfocate', 'Adfocate'),
  ('fimmick_crm', 'Fimmick CRM'),
  ('eldage', 'Eldage'),
  ('kinnso', 'Kinnso')
on conflict (business_unit) do nothing;

alter table accounts add column if not exists client_code text check (char_length(client_code) between 1 and 100);
alter table job_sheets add column if not exists job_number text check (char_length(job_number) between 1 and 100);

create or replace function guard_quote_commercial_integrity()
returns trigger language plpgsql as $$
begin
  if new.number_generated is distinct from old.number_generated or
     (old.number_generated and new.number is distinct from old.number) then
    raise exception 'Generated quotation numbers are immutable' using errcode = '23514';
  end if;
  if (old.status not in ('draft','revised') or new.status not in ('draft','revised')) and (
    new.number is distinct from old.number or
    new.lead_id is distinct from old.lead_id or
    new.client_id is distinct from old.client_id or
    new.contact_id is distinct from old.contact_id or
    new.account_id is distinct from old.account_id or
    new.deal_id is distinct from old.deal_id or
    new.total_value is distinct from old.total_value or
    new.currency is distinct from old.currency or
    new.valid_until is distinct from old.valid_until or
    new.line_items is distinct from old.line_items or
    new.quote_template_id is distinct from old.quote_template_id or
    new.business_unit is distinct from old.business_unit or
    new.document_sections is distinct from old.document_sections or
    new.cover_text is distinct from old.cover_text or
    new.assumptions is distinct from old.assumptions or
    new.payment_terms is distinct from old.payment_terms or
    new.terms_and_conditions is distinct from old.terms_and_conditions or
    new.parent_quote_id is distinct from old.parent_quote_id or
    new.change_order_reason is distinct from old.change_order_reason
  ) then
    raise exception 'Quote commercial content is immutable after approval request'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

create or replace function guard_accepted_job_sheet_header()
returns trigger language plpgsql as $$
begin
  if old.status = 'accepted' or old.locked_at is not null then
    if new.status is distinct from old.status
       or new.locked_at is distinct from old.locked_at
       or new.accepted_at is distinct from old.accepted_at
       or new.accepted_by is distinct from old.accepted_by
       or new.quote_id is distinct from old.quote_id
       or new.accepted_quote_version_id is distinct from old.accepted_quote_version_id
       or new.account_id is distinct from old.account_id
       or new.client_id is distinct from old.client_id
       or new.contact_id is distinct from old.contact_id
       or new.sales_owner is distinct from old.sales_owner
       or new.total_amount is distinct from old.total_amount
       or new.currency is distinct from old.currency
       or new.job_number is distinct from old.job_number
       or new.po_number is distinct from old.po_number
       or new.no_po_reason is distinct from old.no_po_reason
       or new.client_order_number is distinct from old.client_order_number
       or new.accepted_scope_summary is distinct from old.accepted_scope_summary
    then
      raise exception 'Accepted Job Sheet commercial handoff is locked';
    end if;
  end if;
  return new;
end $$;
