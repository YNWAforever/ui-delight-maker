-- Earlier audit rows were written by the personal-token connector. The default also
-- allows older personal-token writers to run during a rolling deployment.
alter table mcp_tool_calls
  add column if not exists credential_kind text not null default 'personal',
  add column if not exists oauth_client_id text;

-- Deleting a personal token can clear its foreign key. An OAuth client ID may be
-- absent from verified claims. The credential kind survives either case.
alter table mcp_tool_calls drop constraint if exists mcp_tool_calls_credential_check;
alter table mcp_tool_calls add constraint mcp_tool_calls_credential_check check (
  (credential_kind = 'personal' and oauth_client_id is null) or
  (credential_kind = 'oauth' and token_id is null)
);
