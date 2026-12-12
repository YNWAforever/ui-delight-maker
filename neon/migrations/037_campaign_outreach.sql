-- Entries require evidence supplied by an authorized operator. No implicit opt-in.
create table campaign_channel_permissions(
 endpoint text not null,channel text not null check(channel in ('email','whatsapp')),
 purpose text not null check(purpose in ('outreach','invitation','logistics','thanks','recording','all')),
 permitted boolean not null,source text not null check(length(trim(source))>0),
 recorded_at timestamptz not null default now(), withdrawn_at timestamptz,
 primary key(endpoint,channel,purpose),check(purpose<>'all' or not permitted)
);
create table campaign_outreach_drafts(
 id uuid primary key, campaign_id uuid not null references campaigns(id) on delete cascade,
 owner_id text not null references profiles(id), version integer not null, content jsonb not null,
 created_at timestamptz not null default now(),unique(campaign_id,version)
);
create table campaign_delivery_events(
 campaign_id uuid not null references campaigns(id) on delete cascade, channel text not null check(channel in ('email','whatsapp')),
 provider_event_id text not null,member_id uuid not null,
 outcome text not null check(outcome in ('sent','delivered','failed','replied')), occurred_at timestamptz not null,
 primary key(campaign_id,channel,provider_event_id),
 foreign key(member_id,campaign_id) references campaign_members(id,campaign_id) on delete cascade
);
