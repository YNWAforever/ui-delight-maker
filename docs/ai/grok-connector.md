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
| Propose a sandbox reply draft      | `propose_agent_dispatch` with `workflow_type: "draft_reply"` on a synthetic lead                                                             |
| Inspect its own proposals          | `list_my_proposals`, optionally with `proposal_id` for a single sandbox draft                                                               |

There is **no** tool that approves, decides, or executes an approval. A proposal lands on
`/approvals` for a person with `approvals.decide`; approval executes the existing command inside the
decision transaction under the approver's authorization, denies self-approval, and is receipted.
The refusal is structural: `src/lib/mcp/__tests__/tools.test.ts` asserts the registry contains no
approval-deciding tool.

## Native AI Ops from a private Grok chat

An existing read-only UAT OAuth connection can use two additional tools under the native cutover. No additional grant, personal token, model key or interactive ClientOps session is needed for these reads. First-time users authorize their own profile once. An expired or revoked OAuth connection may require reauthorization. Never paste credentials in a chat.

| Tool | First request | Result |
| --- | --- | --- |
| `plan_campaign` | `{"campaign_name":"Lantern June Webinar"}` | Select the correct session, then get unsaved channel copy, timing, eligibility counts and exclusions |
| `check_job_sheet_status` | `{"quote_number":"Q202600001"}` or one `job_number` | Current stage, available job sheet status, verified blockers and next step |

A request without a selector lists choices in pages of 12. Use only the returned IDs for the chosen record and repeat the read when context changes. Campaign planning requires an active campaign preparation grant and the existing audience capabilities. The native checks run in read-only snapshots. These tools do not call a model, write a CRM row, export a roster or trigger delivery. Existing redacted MCP audit and rate limits still apply. Keep the current scheduler, simulation and cutover settings from [the UAT guide](campaign-handoff-uat.md).

Use the [private Campaign Planner](skills/campaign-planner.md) and [Job Sheet Assistant](skills/job-sheet-assistant.md) instructions in Sasha. Check `whoami` and discover the two read-only tools before testing with approved UAT records. If the connector cannot see them, refresh its tool discovery. Stop if identity, scope or access checks fail.

## Connect Grok Bot to the UAT sandbox

Use Streamable HTTP at the operator-confirmed sandbox `/api/mcp`. For an OAuth read check the target needs migration 034, the audited writer and OAuth enabled. Connect with an invited salesperson's account. ClientOps grants that connector `read`. Use a private personal bearer connector for the draft pilot below. [Grok Bot MCP setup](https://docs.grok.com/grok-bot/mcp.md)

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

## Track and copy my reply drafts

Connect your own ClientOps profile to a private Grok Bot connector. A personal token with read scope or an enabled OAuth read connection can read your requests across token changes and MCP clients. This includes drafts you started on the ClientOps lead page. A draft you approved for someone else belongs to its requester.

Ask **“Which of my reply drafts are ready for review?”** Grok calls `list_my_proposals` with:

```json
{"view":"reply_drafts","stage":"awaiting_draft_review","limit":20}
```

Omit `stage` for all stages. Each item identifies the lead, company, request time, proposal and run when available, recorded stage and next responsible role. `awaiting_dispatch_approval` means a reviewer can authorize starting the worker. `awaiting_draft_review` means the generated draft is ready for a human decision. `delivery_unconfirmed` calls for checking the existing attempt. Pass `nextCursor` back as `cursor` with the same stage to continue.

Ask **“Show me the approved reply for that request, exactly as saved, so I can copy it.”** Grok uses the selected item's `runId`:

```json
{"view":"reply_drafts","run_id":"<run UUID from the tracker>"}
```

Display the returned `finalDraftMessage` on its own, preserving wording and line breaks. This is customer-facing text to quote. If more than one request matches the company, use its request time or lead reference to select the right one. An empty `items` array means the request is unavailable to this profile. A null `finalDraftMessage` means approved copy is unavailable. Grok should report that result and avoid generating substitute wording. Copying text into chat is a read. Sending a message or recording a manual handoff is a separate action.

## Follow one sandbox draft

1. The operator confirms the sandbox URL and its `/api/build` revision, migration 035, and `CLIENTOPS_GOVERNED_REPLY_SANDBOX=true`. Import and publish the single `clientops-draft-reply` workflow. Copy its **registered production webhook URL** into `N8N_SANDBOX_DRAFT_REPLY_WEBHOOK_URL`. The registered path can include the instance's workflow ID and node name. Set the worker's `APP_BASE_URL` to this same ClientOps sandbox and configure the matching workflow token. [Sandbox dispatch settings](mcp-write-proposals.md#sandbox-reply-drafting)
2. In Grok Bot, add a **private** Streamable HTTP connector for the sandbox `/api/mcp`. Select bearer authentication or set the `Authorization` header in the connector's secret settings. Use a salesperson's personal `read` + `write` token. Call `whoami` and check `token.kind` is `personal`, the scopes include both values, and `profile.id` matches the invited sandbox user. The salesperson needs `agents.run` on the fictional lead. [Grok Bot authentication](https://docs.grok.com/grok-bot/mcp.md)
3. Ask Grok, “Propose a reply draft for synthetic lead `<lead UUID>` using the key `<unique case key>`. Give me the approval ID.” Grok calls `propose_agent_dispatch`. Reuse that key if the pending request needs to be retried. A different authorized person approves dispatch in ClientOps.
4. Ask Grok, “Is proposal `<approval ID>` ready for draft review?” Its tool call is `list_my_proposals({"proposal_id":"<approval ID>"})`. The salesperson needs `agents.view` and current `leads.view` on the lead. A reviewer opens **Approvals → Reply draft review** and accepts, edits or rejects the original. Check the same proposal ID again for the recorded verdict.

| Grok sees | What the salesperson can say |
| --- | --- |
| Proposal `pending`, all three `draftReply` fields `null` | Dispatch is awaiting approval. |
| Proposal `rejected`, all three fields `null` | The reviewer declined to start the worker. |
| Dispatch `queued` or `dispatching`, review `null` | The worker request is queued or in progress. |
| Dispatch `accepted` or `unconfirmed`, review `null` | A draft is still outstanding. For `unconfirmed`, an operator can check the existing attempt in n8n. |
| Dispatch `closed`, review `null` | The attempt is closed. A new attempt requires a fresh proposal. |
| Dispatch `received`, run `waiting_approval`, review `pending` | The draft is in the ClientOps review queue. |
| Run `completed`, review `approved` | The reviewer accepted the draft. Use the personal draft tracker to read the approved wording in Grok. |
| Run `completed`, review `rejected` | The reviewer declined the draft. ClientOps retains the original and records the rejection. |
| Empty result | This connector has no visible governed draft for that ID. |

### Reproduce the local receipt

With Bun and a local Linux Docker engine with Compose, run `bun run test:native-reply` from the checkout. The first run downloads the pinned images and installs locked dependencies. The command starts a private PostgreSQL database, n8n and an HTTP test client, runs synthetic cases, and removes its containers and volumes. It prints the path of a redacted JSON receipt. The worker has an empty provider key and uses the deterministic fallback. The receipt matches n8n's published workflow version and saved execution IDs to the committed application records for each review. A proposal rejected before dispatch has zero executions.

### Record a hosted result

Run one owner-approved synthetic case on the confirmed sandbox with an agreed OpenRouter spending ceiling. Keep a private Grok tool-call reference and its returned proposal ID. A personal bearer identifies the salesperson, so the Grok-side reference establishes which client initiated the proposal. Record the matching MCP audit and trace IDs, app revision, published workflow version and export hash, lead, proposal, run, attempt, native execution ID and final review ID. For a model-backed result, verify `source=provider`, the actual OpenRouter request ID and model `deepseek/deepseek-v4.1-flash-1017`, and the usage and charge OpenRouter reported. A missing charge stays unknown. Keep credentials and draft text out of the shared receipt.

The sales owner can then approve the English and Hong Kong Cantonese case pack and ten matched timing pairs. The pilot target is 18 acceptable original drafts out of 20, zero hard failures and a 25% reduction in median hands-on time, including both approval steps. Attach the verified case receipt to the existing scorecard. [Bilingual pilot and scorer](https://github.com/YNWAforever/ui-delight-maker/pull/212)

## Guided sales on isolated UAT

The operator enables CLIENTOPS_SALES_PILOT=true only on the isolated ClientOps UAT origin after migrations 039 and 040. Disabling the switch removes the extra MCP tools and operator forms. Previously submitted quotes retain their review and acceptance protections.

In the [UAT lead draft pilot](lead-drafts-uat.md), the approved Sales connection can prepare a private review and retrieve saved drafts. Only the salesperson’s signed-in browser can save a draft. All other hosted sales operations here remain read-only. In private chat, follow the five instructions in [Lead Intake](skills/lead-intake.md), [Quotation Builder](skills/quotation-builder.md), [Manager Review](skills/manager-review.md), [Client Follow-up](skills/client-follow-up.md) and [Job Sheet Assistant](skills/job-sheet-assistant.md). Start each with whoami. Use get_sales_workspace for an owned lead_id, client_id or brief_id, get_sales_catalog for active rates, get_sales_review for permitted internal review and get_sales_handoff for the linked job sheet and blockers. Treat the first two skill outputs as drafts. No sends or scheduled actions.

An operator qualifies one selected consultation in the webinar, or starts with an existing lead or client. Use the Quotes tab to save a versioned brief and a priced draft. The salesperson submits the saved draft separately to their assigned manager. Use a distinct authorized issuer and have Accounting record acceptance evidence. If no eligible manager exists, keep the draft and resolve the reporting line first. Never assign a reviewer solely to unblock testing. The issued quote remains eligible until superseded. If accepted first, later issuance requires change-order review. Review scoped client wording separately from internal reasons and costs.

### Campaign briefs from saved drafts

The [private UAT campaign brief pilot](campaign-briefs-uat.md) adds a browser-confirmed planning step for the lead draft owner. Use the Sales connector in private chat. The preview and receipt are separate from active campaigns and delivery.

### Private quotation pilot

Use [browser-confirmed quotation drafts](quotation-drafts-uat.md) for a saved private campaign brief. Sales confirms pricing and submits from their browser. A different authorized manager reviews the exact draft through a separate link. No customer-facing actions are enabled.

### Official quotation PDFs

Use [the official quotation workflow](official-quotation-uat.md) on the isolated Sales pilot. Only the signed-in salesperson confirms conversion. An existing matching approval is sufficient. The MCP tool can check the decision and retrieve a link, and has no issuance or delivery action.

### Phase 2 · Client acceptance and job sheets

Use the [Accounting handoff guide](quotation-handoff-uat.md). Sasha checks the sales-owned draft receipt and shows only a verified stage, next action and safe billing checklist. An authorized Accounting reviewer verifies the evidence outside chat.

### Phase 3 · Email, WhatsApp and webinars

See [campaign operations](campaign-operations-uat.md). Use the original Sales connector for campaign plans, confirmed channel eligibility, a private report workspace and consultation follow-ups. CSV data stays in the signed-in browser and ClientOps. There is no send or schedule command.
