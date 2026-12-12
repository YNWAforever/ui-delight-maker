create table sales_briefs (
 id uuid primary key default gen_random_uuid(),
 lead_id uuid references leads(id),client_id uuid references clients(id),
 created_by text not null references profiles(id),
 version integer not null default 0 check(version>=0),
 created_at timestamptz not null default now(),
 check(num_nonnulls(lead_id,client_id)=1)
);
create index sales_briefs_lead on sales_briefs(lead_id);
create index sales_briefs_client on sales_briefs(client_id);
create table sales_brief_versions(
 brief_id uuid not null references sales_briefs(id),
 version integer not null check(version>0),
 scope jsonb not null check(jsonb_typeof(scope)='object'),
 created_by text not null references profiles(id),created_at timestamptz not null default now(),
 primary key(brief_id,version)
);
create function keep_sales_brief_version() returns trigger language plpgsql as $$
begin raise exception 'Sales brief versions are immutable'; end
$$;
create trigger sales_brief_history before update or delete on sales_brief_versions for each row execute function keep_sales_brief_version();
create table sales_consultation_leads(
 member_id uuid primary key,session_id uuid not null,lead_id uuid not null references leads(id),
 created_by text not null references profiles(id),created_at timestamptz not null default now(),
 foreign key(session_id,member_id) references campaign_participation(session_id,member_id)
);
