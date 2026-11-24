# Grok bot connector (read + proposals)

ClientOps exposes a stateless MCP endpoint, so a Grok bot (or Claude, Cursor, or any MCP-capable
client) can read the CRM under a real user's authorization and _propose_ changes. It cannot approve
its own proposals and it cannot write a record directly — that is enforced server-side, not by
prompting.

## What the bot can do

| Kind                               | Tools                                                                                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Read                               | `whoami`, `search`, `list_accounts`, `get_account`, `list_clients`, `get_client`, `list_leads`, `get_lead`, `list_job_sheets`, `get_job_sheet`, `list_tasks`, `get_quote` |
| Propose (write-scoped tokens only) | `propose_manual_message_sent`, `propose_touchpoint_note`                                                                                    |
| Inspect its own proposals          | `list_my_proposals`                                                                                                                         |

There is **no** tool that approves, decides, or executes an approval. A proposal lands on
`/approvals` for a person with `approvals.decide`; approval executes the existing command inside the
decision transaction under the approver's authorization, denies self-approval, and is receipted.
The refusal is structural: `src/lib/mcp/__tests__/tools.test.ts` asserts the registry contains no
approval-deciding tool.

## Connect

1. In the app, open the agent/MCP settings and mint a token for the person the bot should act as.
   Use `read` for analysis-only bots; add `write` only when it should submit proposals. The raw
   value (`fmcp_…`) is shown once — store it in the client's secret store.
2. Point the client at:

   ```text
   Transport: Streamable HTTP (JSON responses, no session)
   URL:       https://ui-delight-maker.vercel.app/api/mcp
   Header:    Authorization: Bearer fmcp_…
   ```

3. Call `whoami` first. It returns the profile and scopes, which proves identity resolution works
   before any CRM read.
4. Useful first prompts: “Brief me on Apex Retail Group before my call”, “Which quotes are waiting
   on approval and who owns them?”, “List overdue tasks for my team”.

Tokens are per-user, hashed at rest (SHA-256), prefixed in every list call, expiring, revocable, and
rate-limited (60 requests/minute per token with a bounded number of active tokens). Every tool call
is recorded in `mcp_tool_calls` with a redacted argument digest — never raw arguments or results.

## Scope and rows

A token inherits the user's capabilities and row scope: a `sales` token cannot read a quote the UI
would deny, and a read-only token cannot call the write tool even if a prompt asks it to. Scope is
resolved from the token, never from tool arguments.

## Proposals

`propose_manual_message_sent` validates the draft, checks the caller's capability on the target, and
records a `human_approvals` row with `approval_type='agent_action'`. The tool returns
`pending_approval` with the approval id — never a silent success. `propose_touchpoint_note` takes
`{client_id, note, occurred_at, idempotency_key}`: `touchpoints` is client-scoped
(`touchpoints.client_id`), so the proposal names the client directly and is gated on the caller's
`engagements.create` **on that client**; approval inserts one touchpoint and never edits an existing
one. Rejection never executes; a failed execution rolls back the whole decision.

`list_my_proposals` lets the bot report status back without reading the approvals inbox.

## Roadmap position

This is tranche A plus the write slice from `docs/ai/ai-crm-roadmap.md`: a manual-send reference
and, since the touchpoint slice, an insert-only `propose_touchpoint_note` proposal. Next in order:
`propose_agent_dispatch`, then OAuth 2.1 so hosted clients hold no long-lived token
(`docs/ai/mcp-connector.md`, Phase 2). The assistant surface (`/assistant`) reuses the same
registry, so the governance here applies to it unchanged.
