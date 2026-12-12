-- This pilot owns only operational data. Legacy business and agent records stay intact.
create table native_ops_policies (
 role_key text not null check (role_key in ('health','quality','approvals')),
 version integer not null check(version>0), paused boolean not null,
 changed_by text not null references profiles(id), reason text not null check(length(trim(reason)) between 10 and 500),
 created_at timestamptz not null default now(), primary key(role_key,version)
);
create table native_ops_jobs (
 id uuid primary key default gen_random_uuid(), actor_id text not null references profiles(id),
 role_key text not null check (role_key in ('health','quality','approvals')),
 request_key text not null check(length(request_key) between 8 and 180),
 origin text not null check (origin in ('manual','schedule')),
 policy_version integer not null, state text not null default 'queued' check(state in ('queued','running','retry','completed','failed','blocked')),
 attempts int not null default 0 check(attempts between 0 and 3),
 due_at timestamptz not null default now(), lease_until timestamptz, attempt_id uuid,
 outcome text, created_at timestamptz not null default now(),finished_at timestamptz,
 unique(actor_id,request_key)
);
create index native_ops_pending on native_ops_jobs(due_at,created_at) where state in ('queued','running','retry');
create index native_ops_recent on native_ops_jobs(actor_id,created_at desc);
create table native_ops_attempts (
 id uuid primary key, job_id uuid not null references native_ops_jobs(id),
 attempt integer not null, started_at timestamptz not null default now(),ended_at timestamptz,
 outcome text, unique(job_id,attempt)
);
create table native_ops_findings (
 id uuid primary key default gen_random_uuid(), actor_id text not null references profiles(id),role_key text not null,
 rule_key text not null,subject_id uuid not null, evidence text not null,
 state text not null default 'open' check(state in ('open','acknowledged','expected','closed')),
 version integer not null default 1,expected_until timestamptz, first_seen timestamptz not null default now(),
 last_seen timestamptz not null default now(), job_id uuid not null references native_ops_jobs(id),
 unique(actor_id,role_key,rule_key,subject_id)
);
create index native_ops_visible on native_ops_findings(actor_id,state,role_key);
create table native_ops_decisions (
 id uuid primary key default gen_random_uuid(),finding_id uuid not null references native_ops_findings(id),
 actor_id text not null references profiles(id),version integer not null,action text not null check(action in ('acknowledged','expected')),
 reason text not null check(length(trim(reason)) between 10 and 500), created_at timestamptz not null default now(),unique(finding_id,version)
);
create table native_ops_explanations (
 id uuid primary key, finding_id uuid not null references native_ops_findings(id), actor_id text not null references profiles(id),
 finding_version int not null, model text not null,actual_model text, input_tokens int, output_tokens int,
 reserved_micros integer not null check(reserved_micros>0), estimated_micros integer check(estimated_micros>=0),
 outcome text not null default 'reserved', created_at timestamptz not null default now()
);
create index native_ops_budget on native_ops_explanations(created_at);
create table native_ops_checkpoints (
 role_key text primary key,last_window timestamptz not null,last_actor text,updated_at timestamptz not null default now()
);
