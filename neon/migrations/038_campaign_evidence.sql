-- Keep participant identity out of the general campaign member projection.
create table campaign_private_people(
 member_id uuid primary key, campaign_id uuid not null, email text, display_name text,
 foreign key(member_id,campaign_id) references campaign_members(id,campaign_id) on delete cascade,
 unique(campaign_id,email), check (email=lower(trim(email)))
);
alter table campaign_participation add column evidence_version integer not null default 1;
create table campaign_report_issues(
 import_id uuid primary key, session_id uuid not null references campaign_sessions(id) on delete cascade,
 mode text not null, recorded_at timestamptz not null default now(),
 resolved_at timestamptz, resolved_by text references profiles(id)
);
create table campaign_reviewed_recipients(
 campaign_id uuid not null, member_id uuid not null, channel text not null,
 reviewed_by text not null references profiles(id), audience_version text not null, reviewed_at timestamptz not null default now(),
 foreign key(member_id,campaign_id) references campaign_members(id,campaign_id) on delete cascade,
 primary key(campaign_id,member_id,channel,reviewed_by,audience_version)
);
create function campaign_endpoint(text,text) returns text language sql immutable strict as $fn$
 select case when $1='email' then lower(trim($2)) else regexp_replace($2,'[[:space:]().-]','','g') end
$fn$;
create unique index campaign_canonical_permission on campaign_channel_permissions(channel,purpose,campaign_endpoint(channel,endpoint));
-- A later clean import must never silently clear an unresolved conflict.
create function campaign_record_import_issue() returns trigger language plpgsql as $fn$
declare target uuid;
begin
 if new.kind<>'event' or new.source_namespace is null or new.source_namespace !~ '^webinar:[0-9a-f-]{36}:(registration|attendance)$' or new.committed_at is null then return new; end if;
 if not exists(select 1 from import_session_rows where session_id=new.id and status in ('invalid','ambiguous','stale','forbidden','failed')) then return new; end if;
 select id into target from campaign_sessions where id::text=split_part(new.source_namespace,':',2) and campaign_id=new.campaign_id;
 if target is null then return new; end if;
 insert into campaign_report_issues(import_id,session_id,mode) values(new.id,target,split_part(new.source_namespace,':',3)) on conflict do nothing;
 if found then
 update campaign_sessions set finalized_at=null,finalized_by=null,updated_at=now(),report_version=report_version+1 where id=target;
 end if;
 return new;
end
$fn$;
create trigger campaign_capture_report_errors after update of state on import_sessions for each row execute function campaign_record_import_issue();
