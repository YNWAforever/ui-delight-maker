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

## Connect Grok Bot to the UAT sandbox

Use Streamable HTTP with `https://clientops-uat-20260930.vercel.app/api/mcp` after the UAT operator has applied migration 034, deployed the audited writer and enabled OAuth on that target. Connect with an invited salesperson's account. The OAuth connector grants `read`. The two existing proposal tools require a personal connector token with `write`. [Grok Bot MCP setup](https://docs.grok.com/grok-bot/mcp.md)

1. From the hosted Grok Bot, call `whoami`. Confirm that its profile matches the invited salesperson and that the token kind is `oauth`.
2. Ask it to read a synthetic record assigned to that salesperson. Have the UAT operator compare the resulting audit row with the acting profile and verified client ID, when supplied. Follow `mcp_tool_call_id` to the redacted trace. Discovery through `tools/list` does not produce that receipt.
3. Read an out-of-scope synthetic record. Check for a refusal in Grok and a corresponding error outcome in ClientOps. Keep the two audit row IDs with the UAT result. [Credential attribution](agent-observability.md)

## Connect with a personal token

1. In the app, open the agent/MCP settings and mint a token for the person the bot should act as.
   Use `read` for analysis-only bots; add `write` only when it should submit proposals. The raw
   value (`fmcp_…`) is shown once — store it in the client's secret store.
2. Point the client at:

   ```text
   Transport: Streamable HTTP (JSON responses, no session)
   URL:       https://<approved-clientops-host>/api/mcp
   Header:    Authorization: Bearer fmcp_…
   ```

3. Call `whoami` first. It returns the profile and scopes, which proves identity resolution works
   before any CRM read.
4. Useful first prompts: “Brief me on Apex Retail Group before my call”, “Which quotes are waiting
   on approval and who owns them?”, “List overdue tasks for my team”.

Personal tokens expire, can be revoked and are hashed at rest with SHA-256. Token lists show only the prefix. The request limit is shared across credentials for each acting profile. The audit row records the credential kind, profile, tool and outcome. Its linked trace records a redacted argument digest. [Audit storage](agent-observability.md)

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

The next pilot proposal is `propose_agent_dispatch` for a single `draft_reply` run. A different authorised person would approve dispatch in ClientOps, then a human would review the resulting draft. The planned `/assistant` will reuse the same tool registry. [AI CRM roadmap](ai-crm-roadmap.md)
