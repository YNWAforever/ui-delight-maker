create table callback_task_links (
 task_id uuid primary key references tasks(id) on delete restrict,
 callback_review_id uuid not null unique references callback_reviews(id),
 creation_receipt_id uuid not null unique references command_receipts(id),
 actor_id text not null references profiles(id),
 campaign_id uuid not null,
 session_id uuid not null,
 member_id uuid not null unique,
 foreign key(session_id,campaign_id) references campaign_sessions(id,campaign_id),
 foreign key(member_id,campaign_id) references campaign_members(id,campaign_id)
);
create index callback_task_links_actor on callback_task_links(actor_id);
create table callback_outcome_reviews (
 id uuid primary key,
 task_id uuid not null references callback_task_links(task_id),
 actor_id text not null references profiles(id),
 consent_digest text not null check(length(consent_digest)=64),
 sealed text,
 state text not null default 'pending' check(state in ('pending','saved','cancelled','superseded','expired')),
 expires_at timestamptz not null,
 receipt_id uuid unique references command_receipts(id),
 check ((state='pending')=(sealed is not null)),
 check ((state='saved')=(receipt_id is not null))
);
create unique index callback_outcome_pending on callback_outcome_reviews(task_id) where state='pending';
create index callback_outcome_expiry on callback_outcome_reviews(expires_at) where state='pending';
create table callback_outcomes (
 task_id uuid not null references callback_task_links(task_id),
 version integer not null check(version>0),
 review_id uuid not null unique references callback_outcome_reviews(id),
 actor_id text not null references profiles(id),
 outcome text not null check(outcome in ('no_answer','call_later','interested','not_interested','wrong_contact','stop_contact')),
 snapshot text not null,
 correction_of integer,
 created_at timestamptz not null default now(),
 primary key(task_id,version),
 foreign key(task_id,correction_of) references callback_outcomes(task_id,version),
 check(correction_of is null or correction_of=version-1)
);
create table callback_contact_holds (
 review_id uuid not null references callback_outcome_reviews(id),
 member_id uuid not null references campaign_members(id),
 channel text not null check(channel in ('member','email','whatsapp')),
 endpoint_digest text not null,
 created_at timestamptz not null default now(),
 released_at timestamptz,
 released_by text references profiles(id),
 primary key(review_id,channel,endpoint_digest),
 check((channel='member' and endpoint_digest='') or (channel<>'member' and length(endpoint_digest)=64)),
 check((released_at is null)=(released_by is null))
);
create index callback_holds_endpoints on callback_contact_holds(channel,endpoint_digest) where released_at is null;
create index callback_holds_member on callback_contact_holds(member_id) where released_at is null and channel='member';
create table callback_hold_epoch (
 singleton boolean primary key default true check(singleton),
 revision bigint not null default 0
);
insert into callback_hold_epoch default values;
