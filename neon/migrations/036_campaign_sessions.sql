-- Session-specific event evidence. Existing campaign_members remain unchanged.
create table campaign_pilot_access (
 profile_id text primary key references profiles(id) on delete cascade,
 can_prepare boolean not null default false,
 can_reconcile boolean not null default false,
 expires_at timestamptz not null
);
create table campaign_sessions (
 id uuid primary key default gen_random_uuid(),
 campaign_id uuid not null references campaigns(id) on delete cascade,
 title text not null check (length(trim(title)) between 1 and 160),
 timezone text not null, starts_at timestamptz not null, ends_at timestamptz not null,
 report_version integer not null default 0,
 attendance_imported_at timestamptz,
 finalized_at timestamptz, finalized_by text references profiles(id),
 updated_at timestamptz not null default now(),
 unique (id,campaign_id),check (ends_at > starts_at)
);
create index campaign_session_parent on campaign_sessions(campaign_id,starts_at);
create unique index campaign_member_pair on campaign_members(id,campaign_id);
create table campaign_participation (
 session_id uuid not null, campaign_id uuid not null, member_id uuid not null,
 external_id text, registration text not null default 'unknown' check(registration in ('unknown','registered','cancelled')),
 attendance text not null default 'unknown' check(attendance in ('unknown','attended','no_show')),
 unresolved boolean not null default false, consultation boolean not null default false,
 registration_at timestamptz, attendance_at timestamptz,
 primary key(session_id,member_id),unique(session_id,external_id),
 foreign key(session_id,campaign_id) references campaign_sessions(id,campaign_id) on delete cascade,
 foreign key(member_id,campaign_id) references campaign_members(id,campaign_id) on delete cascade
);
create table campaign_session_events(
 id uuid primary key default gen_random_uuid(), session_id uuid not null references campaign_sessions(id) on delete cascade,
 actor_id text not null references profiles(id), event_type text not null, digest text not null,
 created_at timestamptz not null default now(), unique(session_id,digest)
);
