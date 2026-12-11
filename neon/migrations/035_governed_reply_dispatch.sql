-- A committed approval owns at most one run and one outbound delivery attempt.
-- The run already owns the immutable attempt UUID and the bound subject/workflow.
create table governed_reply_dispatches (
  proposal_id uuid primary key references human_approvals(id),
  agent_run_id uuid not null unique references agent_runs(id),
  state text not null default 'queued'
    check (state in ('queued', 'dispatching', 'accepted', 'unconfirmed', 'received', 'closed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table human_approvals drop constraint human_approvals_approval_type_check;
alter table human_approvals add constraint human_approvals_approval_type_check
  check (approval_type in ('quote_send', 'message_send', 'discount', 'qualification_review',
    'campaign_send', 'forecast_review', 'cs_risk_review', 'agent_action', 'reply_draft_review'));

create unique index human_approvals_reply_draft_review_run_uidx on human_approvals (agent_run_id)
  where approval_type = 'reply_draft_review';
