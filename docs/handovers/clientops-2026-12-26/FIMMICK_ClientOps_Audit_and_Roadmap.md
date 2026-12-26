# FIMMICK ClientOps · Repository audit and four-team roadmap

26 December 2026 · YNWAforever/ui-delight-maker · main at f53a206e3e6d

[Source snapshot](https://github.com/YNWAforever/ui-delight-maker/tree/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db) · [Sales project PR](https://github.com/YNWAforever/ui-delight-maker/pull/261) · [Accounting handoff PR](https://github.com/YNWAforever/ui-delight-maker/pull/262)

## 01 · FIMMICK ClientOps

*Decision brief*

Give every qualified enquiry a named owner, a due date and a verifiable next step. Keep commercial approval and Accounting sign-off independent.

> **First release   /   Sales follow-up**
>
> Extend the existing Sales Action Centre and Grok’s Daily Guide. Show three actions that need attention, let the owner log a call and schedule the next step in one confirmation, then show the saved result. Start with synthetic UAT. Hold production automation.

### Three fixes before wider use

| Order | Decision | What changes for Fimmickers |
| --- | --- | --- |
| 01 | Verify the release and user roles | Match the 61 migration paths to the deployed schema. Verify the running build and complete the Sales, manager, issuer and Accounting walkthrough with separate logins. |
| 02 | Give Sales and Finance one lock rule | Finish #262. Ignore cancelled amounts, require complete active schedules and show the same decision in Sales and Accounting. |
| 03 | Make overdue reviews actionable | Choose one scheduler per environment. Route each overdue item to an eligible reviewer and monitor unresolved items, including MCP proposals without agent runs. |

### Why these come first

An event import can yield a task invisible in Today. A rep’s general client note can refresh several unrelated renewals. A quote marked sent can mean issued. A weighted helper can return a single number for HKD and USD. These are daily decisions that the existing code can improve without replacing the stack.

| Evidence at 26 Dec 2026 | Observed result |
| --- | --- |
| main  ·  f53a206e3e6d | 5,124 tests passed in GitHub’s PostgreSQL job. The UAT sync job skipped its deploy and verification steps. |
| Open #261 → #262 | The second PR builds on the first. Its CI passed 5,193 tests. The hosted commercial walkthrough is still pending. |
| Local synthetic checks | 14 observations on each revision. Seven differed from proposed expectations on main and four on #262. These are targeted cases, not defect rates. |

**Evidence**  [Source snapshot](https://github.com/YNWAforever/ui-delight-maker/tree/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db) · [#261 · Sales projects](https://github.com/YNWAforever/ui-delight-maker/pull/261) · [#262 · Sales handoff](https://github.com/YNWAforever/ui-delight-maker/pull/262) · [Review finding](https://github.com/YNWAforever/ui-delight-maker/pull/262#discussion_r5056446946)

Scope covers source, migrations, PR changes, GitHub jobs and isolated TypeScript logic. No live customer data, provider calls, database changes, deployment or outbound contact. Effort estimates and pilot thresholds are proposals.

## 02 · What the build actually proves

*01   /   Audit     •     Release engineering*

Critical means a release or financial sign-off should stop. High means material workflow or decision risk. Medium means adoption, maintenance or scale friction.

### Critical   /   Release evidence is incomplete   ·   All teams

The README lists registration through 032 and gates through 033. The checked-in manifest matches all 61 SQL paths in order. The runner serializes migrations with an advisory lock, logs paths and commits each file separately. A file on disk proves neither application nor equivalence to the deployed schema.

The verifier inspects named relations, columns, constraints, indexes and triggers. It does not compare the complete ledger or all pilot objects. For example, proposal_option_sets from 061 and campaign_sessions from 036 are absent from its relations list. A passing readiness check alone cannot qualify those features.

**Evidence**  [README.md:43-44](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/README.md#L43-L44) · [src/lib/clientops-relationship-schema.ts:7-69](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/clientops-relationship-schema.ts#L7-L69) · [src/server/db/clientops-migrations.ts:28-71](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/db/clientops-migrations.ts#L28-L71) · [src/server/db/clientops-schema-contract.ts:126-179](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/db/clientops-schema-contract.ts#L126-L179) · [src/server/db/clientops-schema-contract.ts:479-529](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/db/clientops-schema-contract.ts#L479-L529)

| Gate | Evidence inspected | Release decision |
| --- | --- | --- |
| Source | Types, runtime types, lint, Vite, bundle budget and browser collector passed on main. | Keep these checks on the final integrated commit. Collector coverage does not establish role acceptance. |
| Database | Main passed 505 files and 5,124 tests. PG17 with pgvector ran the no-skip gate and isolated build/seed replay. | Add upgrade tests from 028 and a partial ledger. Fresh database replay misses pre-existing inconsistencies. |
| Delivery | UAT sync reported success after skipping deployment and SHA verification. The main Vercel status says the build was ignored. | Require the served SHA and a recorded role walk. A separately described PR deployment is independent evidence. |

**Evidence**  [Main checks](https://github.com/YNWAforever/ui-delight-maker/actions/runs/51113529092) · [Database job](https://github.com/YNWAforever/ui-delight-maker/actions/runs/51113529021/job/157839917981) · [UAT skip](https://github.com/YNWAforever/ui-delight-maker/actions/runs/51113529157) · [#262 database job](https://github.com/YNWAforever/ui-delight-maker/actions/runs/51826368471/job/160224779645) · [Commit status](https://github.com/YNWAforever/ui-delight-maker/commit/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/checks)

### Medium   /   Keep history separate from active build tooling

Five Supabase files are historical. Keep the Neon-only test and a provenance note, then archive after checking script and documentation paths. Review the two .lovable metadata files separately. Vite imports @lovable.dev/vite-tanstack-config 2.7.1. Keep that dependency until a tested replacement is justified. Generate migration and tool inventories from code.

**Evidence**  [src/lib/__tests__/neon-only-boundary.test.ts:10-30](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/__tests__/neon-only-boundary.test.ts#L10-L30) · [vite.config.ts:1-5](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/vite.config.ts#L1-L5) · [package.json:73](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/package.json#L73) · [scripts/clientops/measure-supabase-surface.ts](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/scripts/clientops/measure-supabase-surface.ts) · [README.md:23-37](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/README.md#L23-L37)

> **Open PRs   /   Integrate in order**
>
> Draft #261 adds /sales-projects, project detail and /quotation-reviews for the assigned manager. #262 adds the read-only Sales handoff, stale portion-save checks and billing fixes. Resolve the outstanding cancellation review first. Recheck both branches together and repeat role acceptance against the resulting commit.

**Evidence**  [#261 · project view and review queue](https://github.com/YNWAforever/ui-delight-maker/pull/261) · [#262 · commercial handoff](https://github.com/YNWAforever/ui-delight-maker/pull/262) · [#262 · open discussion](https://github.com/YNWAforever/ui-delight-maker/pull/262#discussion_r5056446946)

## 03 · Reconcile the release in order

*01   /   Audit     •     Database operations*

Use the deployed ledger and object inventory to decide which changes remain. Do not blindly replay 029–033 or mark a manually created object as applied.

| Migration | What to establish before enabling dependants |
| --- | --- |
| 029 · Connector | Verify access-token and tool-call tables, scope defaults, lifecycle indexes and grant posture. Test a read-only identity, expiry, suspension and revocation. |
| 030 · Proposals | Check agent_action support, proposer identity, open-key uniqueness and the queue index. Two simultaneous submissions must return one open proposal. |
| 031 · Trace | Check the MCP link, source, duration, status, indexes and restricted trace table access. Verify that no raw request or result is needed to trace a call. |
| 032 · SLA | Verify the nullable escalation stamp and notification type. No scheduling yet. Rerunning an overdue batch must preserve approval status. |
| 033 · Commercial | Compare the yearly high-water marks with existing quote numbers, generated-only uniqueness, BU templates, terms, client_code, job_number and lock triggers. |
| 034–061 · Current | Check credential attribution, reply governance, campaigns, briefs, callbacks, private quotes, issuance, renewals, approvals and proposal options against enabled features. Verify foreign keys and receipts, including 036, 045, 058 and 061. |

**Evidence**  [neon/migrations/029_mcp_access_tokens.sql](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/029_mcp_access_tokens.sql) · [neon/migrations/030_governed_agent_actions.sql](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/030_governed_agent_actions.sql) · [neon/migrations/031_agent_tool_call_trace.sql](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/031_agent_tool_call_trace.sql) · [neon/migrations/032_approval_sla_escalation.sql](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/032_approval_sla_escalation.sql) · [neon/migrations/033_commercial_document_fields.sql](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/033_commercial_document_fields.sql) · [neon/migrations/061_proposal_alternatives.sql](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/061_proposal_alternatives.sql)

### Operator sequence   ·   Engineering and database owner

1. Pin the approved commit, target project, branch, database and effective runtime role. Compare clientops_schema_migrations against the sorted manifest and actual catalog. Stop on a gap, unknown path, duplicate business reference or unexplained drift. Establish a recoverable restore point and rehearse on a disposable copy.

2. Run only the reviewed missing set in dependency order under the existing lock. Preserve production refusal in the build wrapper. Use a separate approved database operation for production. Capture applied, skipped and failed paths. If a file fails, earlier files may already be committed.

3. Run bun run clientops:verify-schema plus ledger, catalog and feature checks. Repeat on the rehearsal copy with zero new applications. Validate role sessions and /api/build before enabling features. On failure, pause affected writes and return to compatible code. Preserve receipts and reconcile before resuming.

**Evidence**  [src/lib/clientops-relationship-schema.ts:281-320](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/clientops-relationship-schema.ts#L281-L320) · [scripts/clientops/apply-client-relationship-schema.ts:7-51](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/scripts/clientops/apply-client-relationship-schema.ts#L7-L51) · [scripts/clientops/verify-clientops-schema.ts:4-18](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/scripts/clientops/verify-clientops-schema.ts#L4-L18) · [vercel.json](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/vercel.json) · [package.json:10-15](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/package.json#L10-L15)

## 04 · Prove the four-team boundaries

*01   /   Audit     •     Access and sign-off*

High   /   Application policy is the primary evidence of team scope. The deployed Neon roles, RLS policies and verified-email setting remain unconfirmed.

Neon Auth distinguishes identities already bound by ID from first-time email linking. Email linking requires a verified address. Confirm the project requires verification, a new invite cannot enter before verification, suspended users lose access, and already-bound accounts behave as intended.

Session and MCP authorization share an actor context. In general visibility SQL the manager receives an ownership/reporting filter. Other roles with a grant can have a wider view unless overrides or a narrower reader apply. The Sales Guide adds owner restrictions. Decide explicitly which lists are shared and which are private.

**Evidence**  [src/lib/auth/neon-auth.server.ts:152-186](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/auth/neon-auth.server.ts#L152-L186) · [src/server/auth/authorization.server.ts:42-70](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/auth/authorization.server.ts#L42-L70) · [src/server/auth/visibility-scope.server.ts:128-196](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/auth/visibility-scope.server.ts#L128-L196) · [src/lib/admin/policy.ts:29-137](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/admin/policy.ts#L29-L137)

| Persona | Default fit and proposed acceptance test |
| --- | --- |
| Sales | Can request quote approval and view reports. Prove the personal queue contains only owned work, supports reassignments and denies self-decision. Test shared CRM lists separately. |
| Marketing | There is no Marketing role. client_success has campaign management and import. Manager has management without the base import grant. Give scoped campaign access without unrelated client or financial powers. |
| Ops / Accounting | Accounting can accept sheets and maintain billing, but lacks general account update. Sales can edit accounts. Move verified codes to a narrow Finance capability. Test that ordinary edits cannot change verified mappings. |
| Directors / reviewers | Separate aggregate reporting from approval power. Test manager, direct report, unrelated team, inactive reviewer, unassigned work and an explicit deny. A director viewing totals need not be an administrator. |

### Database and application verification

In the 61 Neon files, explicit RLS enablement appears in 022, 027, 028, 029 and 031. No CREATE POLICY statement was found. PostgreSQL normally exempts table owners and applies default deny to ordinary roles on enabled tables without policies. This says nothing conclusive about production role membership or external configuration.

Record owner, effective grants, row-security flags and policies for the actual runtime and migration roles. Rehearse with equivalent non-owner roles. For each new table, specify service access, revoke unnecessary public grants and test scoped SQL and command checks. Verify the same allowed rows in lists, detail, CSV, aggregates, MCP and notifications.

**Evidence**  [src/server/db/neon.server.ts:79-117](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/db/neon.server.ts#L79-L117) · [neon/migrations/022_neon_domain_storage.sql:114-116](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/022_neon_domain_storage.sql#L114-L116) · [neon/migrations/029_mcp_access_tokens.sql:43-45](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/029_mcp_access_tokens.sql#L43-L45) · [src/server/auth/__tests__/visibility-scope.integration.test.ts:54-120](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/auth/__tests__/visibility-scope.integration.test.ts#L54-L120)

**Evidence**  [PostgreSQL 17 · row security policies](https://www.postgresql.org/docs/17/ddl-rowsecurity.html)

## 05 · One scheduler, one accountable reviewer

*01   /   Audit     •     Approvals*

High   /   Sales and Management can wait on an invisible request. The two scheduling modes have different behaviour and different coverage.

| Mode | Current behaviour | Safe next step |
| --- | --- | --- |
| Legacy n8n | Every 15 minutes. The workflow posts to /api/workflows/approval-sla. A valid request gets 503 until runtime gates pass. The writer stamps overdue rows, writes activity and sends in-app notifications. | Only use where legacy workflows remain active. Verify duration and reviewer routing on synthetic work before activation. Keep production scheduling separate from the local/staging installer. |
| Native UAT | The cutover retires legacy workflow endpoints with 410. Native Approval Coordinator produces findings. It does not make an approval decision or run the legacy escalation writer. | Keep the native tick as sole scheduler there. Add the missing proposal subjects and a deduplicated notification step if alerts are required. Do not reactivate the legacy schedule beside it. |

**Evidence**  [src/lib/native-cutover.ts:3-13](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/native-cutover.ts#L3-L13) · [src/server/workflows/assert-workflow-token.server.ts:17-23](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/workflows/assert-workflow-token.server.ts#L17-L23) · [docs/ai/native-cutover-uat.md:3-17](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/docs/ai/native-cutover-uat.md#L3-L17) · [scripts/clientops/apply-n8n-workflows.ts:31-60](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/scripts/clientops/apply-n8n-workflows.ts#L31-L60)

### Two different ways a reviewer can miss work

An agent_action can have no agent_run_id. The native check derives its subject from quote_send or a joined run and drops rows without a current subject. Resolve the typed proposal target through the same visibility rules. Send unresolvable items to a restricted routing queue.

The legacy writer stamps first and loops over active approver roles, excluding the proposer. That can notify too broadly or leave a stamped row with no eligible recipient. Recheck the assigned reviewer, then a scoped fallback. Store an explicit routing exception if none qualify. Keep notifications minimal and open the authorized detail.

**Evidence**  [src/server/commands/agent-action-proposal.server.ts:210-223](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/agent-action-proposal.server.ts#L210-L223) · [src/server/native-ops/checks.server.ts:101-144](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/native-ops/checks.server.ts#L101-L144) · [src/server/workflows/approval-sla.server.ts:92-171](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/workflows/approval-sla.server.ts#L92-L171) · [src/server/repositories/notifications.ts:69-90](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/repositories/notifications.ts#L69-L90)

### Canary and stop conditions

Verify platform duration first. On the legacy path only, require CLIENTOPS_APPROVAL_SLA_ENABLED=1 and CLIENTOPS_APPROVAL_SLA_RUNTIME_VERIFIED=1. Set CLIENTOPS_APPROVAL_SLA_MAX_DURATION_SECONDS to the verified 30–900 second value. The loop uses min(55, seconds − 5), checked between batches. Start with a small batch and a measured timeout margin.

Test 4h ±1s and equality. The chip breaches at equality, while the writer selects strictly older rows. Monitor complete=false even when ok=true, oldest pending, zero-recipient cases and missed ticks. Pause the schedule and disable the writer on misrouting or duplicates. A reminder must never decide a request.

**Evidence**  [src/routes/api/workflows/approval-sla.ts:11-33](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/routes/api/workflows/approval-sla.ts#L11-L33) · [n8n/workflows/clientops-approval-sla.json:9-70](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/n8n/workflows/clientops-approval-sla.json#L9-L70) · [src/lib/approval-sla.ts:13-31](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/approval-sla.ts#L13-L31)

> **Alert contract**
>
> Begin with one overdue assigned synthetic approval. Verify one audit event and one eligible recipient. Replay, then decide independently. Track the last successful tick, number scanned, number notified and unresolved queue. Alert the operator on two missed 15-minute ticks.

## 06 · What Grok can do today

*02   /   Value gaps     •     Sales*

High   /   The repository has a substantial guided UAT workflow. Discovery, credential scope and deployment flags determine what a specific rep can actually use.

Start each private session with whoami and tools/list. The stateless POST /api/mcp handler rebuilds authorization. Check the active rep, scope and advertised tools. The specialist callback connector has its own restricted catalogue. Use a normal Sales connection for the day’s work.

| Connection | Available workflow and friction |
| --- | --- |
| Personal read | Use search, list_leads, get_lead, list_accounts, get_account, list_clients, get_client, list_tasks, get_quote, list_job_sheets and get_job_sheet. The base catalogue lacks a general open-quote list and a stale-by-last-contact filter. |
| Personal write | propose_manual_message_sent records evidence only. propose_touchpoint_note proposes a client note. Gated propose_agent_dispatch prepares a sandbox draft_reply. Use list_my_proposals for status. A different eligible human decides. Dispatch can require a second wording review. |
| Sales OAuth | The grant is read-scoped. Under specific pilot controls, get_daily_sales_briefing, get_client_360, get_client_session, plan_renewal and check_job_sheet_status add context. Separate prepare tools stage a review. The human acts in the signed-in browser. |
| UAT constraints | Native cutover, owner/client binding, consent, branch and origin checks constrain guided work. Keep these protections. Build a separate per-person production entitlement for a small read-only cohort after UAT, with immediate revocation and a kill switch. |

**Evidence**  [src/routes/api/mcp.ts:17-36](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/routes/api/mcp.ts#L17-L36) · [src/lib/mcp/tools.server.ts:153-181](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/mcp/tools.server.ts#L153-L181) · [src/server/mcp/protocol.server.ts:277-341](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/mcp/protocol.server.ts#L277-L341) · [src/server/mcp/oauth-access.server.ts:90-101](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/mcp/oauth-access.server.ts#L90-L101) · [src/server/mcp/lead-draft-access.server.ts:12-64](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/mcp/lead-draft-access.server.ts#L12-L64) · [src/server/commands/sales-brief.server.ts:21-25](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/sales-brief.server.ts#L21-L25)

### Medium   /   Make discovery and approvals reflect actual work

Compatibility tests preserve some proposal names for read-only callers even though execution checks scope. Add a versioned catalogue or callable/blocked metadata for Grok. Retain all server checks. Regenerate the connection guide and show why a tool is unavailable.

The general approval page opens a confirmation dialog. For an eligible reviewer already viewing a complete, current diff, allow one explicit decision with an expected version, reason where required and idempotent receipt. Never turn a link visit into a decision. Separate queue wait from tool time and review time. No live latency was measured.

**Evidence**  [src/server/mcp/__tests__/protocol.test.ts:254-270](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/mcp/__tests__/protocol.test.ts#L254-L270) · [src/routes/approvals.tsx:847-898](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/routes/approvals.tsx#L847-L898) · [src/server/commands/approval-decision.server.ts:24-78](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/approval-decision.server.ts#L24-L78) · [docs/ai/mcp-write-proposals.md:9-16](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/docs/ai/mcp-write-proposals.md#L9-L16)

For offboarding, deactivate the profile, revoke personal tokens and OAuth access, and reassign pending work. Test future calls with approved fixtures. Use correlation IDs, tool names, safe outcomes and timings. Keep sensitive payloads out of operational dashboards.

## 07 · From a morning prompt to a receipt

*02   /   Value gaps     •     Sales*

“Follow up with stale leads, draft a quote for Client X using BU terms, log the call and flag renewals due within 60 days.”

| Rep intent | Reuse in the current pilot | Proposed change |
| --- | --- | --- |
| Find stale leads | Use get_daily_sales_briefing with view=guide for three actions or view=actions for details. The lead reader finds blank next steps without a competing task or live quote. | Extend the same reader with last meaningful contact, overdue date and a configurable inactivity rule. Exclude held contacts, won/lost work and future commitments. Preview text without sending. |
| Open quotes | Use view=deals, get_quote and get_client_session for the chosen record. Recheck the latest quote family and show expiry and waiting owner. | Add a paged open_quotes filter on the briefing. Rank expiring issued quotes and promised follow-ups. Distinguish issued, manually sent, viewed and accepted. |
| Quote Client X | Disambiguate owned records via get_client_360 or the session. Use get_sales_workspace and get_sales_catalog. prepare_quotation_draft currently expects a campaign receipt or a specific approval case. | Extend the guided existing-client brief with exact account, deal, BU and template version. Confirm rates, discount reason, payment terms, validity and exclusions. Freeze the complete terms before review. |
| Log the call | prepare_callback_outcome serves linked consultation callbacks. A generic proposed note is saved as a note under the approver and can touch all active engagements. | New prepare_call_log and get_call_receipt. Capture actual rep, occurred time, outcome, one engagement or lead, next date and task in one owner confirmation. Keep reviewer identity separate. |
| Protect renewals | Use plan_renewal, prepare_renewal_draft and list_my_renewal_drafts. The UI’s 60 bucket covers days 31–60. Native scanning and planning differ on paused work. | Add an inclusive 0–60 day filter across both buckets. Keep overdue, paused and missing dates separate. Deduplicate per engagement and window. Show the relevant touchpoint and risk reason. |

**Evidence**  [src/server/native-ops/briefing-inbox.server.ts:135-169](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/native-ops/briefing-inbox.server.ts#L135-L169) · [src/server/mcp/native-workforce.server.ts:375-488](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/mcp/native-workforce.server.ts#L375-L488) · [src/server/mcp/quotation-drafts.server.ts:27-56](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/mcp/quotation-drafts.server.ts#L27-L56) · [src/server/repositories/engagements.ts:208-257](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/repositories/engagements.ts#L208-L257) · [src/server/repositories/touchpoints.ts:58-62](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/repositories/touchpoints.ts#L58-L62) · [src/server/commands/agent-action-execution.server.ts:142-150](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/agent-action-execution.server.ts#L142-L150)

> **Proof of completion**
>
> Use get_quotation_approval_status or get_quotation_handoff on the correct path. After a review link, recheck and verify the returned ID and version. Never treat “done” as a receipt. An unavailable source should say unavailable, not zero.

**Evidence**  [docs/ai/client-session-uat.md:5-18](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/docs/ai/client-session-uat.md#L5-L18) · [src/server/mcp/callback-outcomes.server.ts:200-235](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/mcp/callback-outcomes.server.ts#L200-L235) · [src/server/mcp/renewal-drafts.server.ts:14-55](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/mcp/renewal-drafts.server.ts#L14-L55)

High priority for Sales. Confirm a call only after it occurred. A reminder, a draft or a proposed note never proves contact.

## 08 · Turn attendance into owned work

*02   /   Value gaps     •     Marketing*

High   /   The standard campaign workflow can finish successfully without putting a dated next step in front of Sales.

Campaigns already have an objective, lifecycle, event dates, member matching and a follow-up summary. The isolated webinar pilot adds participation, permissions, drafts, evidence and consultation review. Preserve its holds and confirmed callback links. General event imports and webinar sessions take different paths.

### The handoff breaks in three places

| Observed behaviour | Operational consequence |
| --- | --- |
| Imports use the actor as follow_up_owner. Bulk creation uses that owner or the actor. It puts a member reference in free text and supplies no lead or deadline. | Marketing can appear to own Sales work. Tasks default to a null due date. Both Today and the dated action reader can miss the handoff. |
| The page displays filtered attendees. Bulk creation supplies only campaignId. The zero-created message says everyone already has a task. | A marketer cannot see which eligible records will change. Held or session-managed members can be mistaken for completed follow-ups. |
| The converted counter includes any non-none outcome, including client activity. CSV intake records csv as the lead source. | Engagement can be mistaken for sales. The generic path does not prove acquisition channel, spend, booking or profit. |

**Evidence**  [src/server/imports/import-actions.server.ts:567-594](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/imports/import-actions.server.ts#L567-L594) · [src/server/repositories/campaign-follow-ups.ts:39-108](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/repositories/campaign-follow-ups.ts#L39-L108) · [src/server/repositories/tasks.ts:86-106](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/repositories/tasks.ts#L86-L106) · [src/routes/campaigns.$id.tsx:270-286](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/routes/campaigns.$id.tsx#L270-L286) · [src/lib/sales-workspace.ts:86-92](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/sales-workspace.ts#L86-L92) · [src/server/repositories/campaigns.ts:205-231](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/repositories/campaigns.ts#L205-L231)

### A campaign owner’s working view

Plan the BU, owner, audience, objective, dates, approved budget and target MQLs. Generate a campaign link with validated utm_source, utm_medium, utm_campaign, utm_content and utm_term. Record an immutable touch with source, timestamp and event ID before identity matching. Preserve raw and normalized values. Track actual spend by channel, date and currency.

Preview selected vs all eligible members and show held, duplicate and unmatched counts. Require a Sales owner, qualification reason and due date. In one transaction, link a verified member to an existing or confirmed lead and one task. The rep accepts or recycles with a reason. Record first response separately from acceptance.

Keep the source campaign and influence list distinct. One primary campaign gets credit per accepted booking. Existing relationships retain original acquisition credit. Show influenced renewals separately. Unmatched work stays visible in an exception queue.

**Evidence**  [neon/migrations/003_client_relationship_360.sql:47-82](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/003_client_relationship_360.sql#L47-L82) · [neon/migrations/022_neon_domain_storage.sql:12-56](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/022_neon_domain_storage.sql#L12-L56) · [src/server/commands/campaign-callbacks.server.ts:250-289](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/campaign-callbacks.server.ts#L250-L289) · [src/server/commands/sales-brief.server.ts:191-267](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/sales-brief.server.ts#L191-L267)

> **Show the funnel as separate events**
>
> Registration → attendance → marketing-qualified lead → Sales acceptance → issued quote → verified booking → realized gross profit. Show counts, drop-offs and the owner of the next action. Record recycled reasons so Marketing can improve targeting.

## 09 · Keep one commercial history

*02   /   Value gaps     •     Commercial integrity*

High   /   Sales, Marketing and Management need one link from the campaign member to the accepted quotation and job, even after revisions.

### Preserve the parts that already work

The normal quote insert allocates QYYYYNNNNN using a transactional Hong Kong year counter, with an exhaustion guard at 99,999. Migration 033 reserves historical maxima and applies generated-number uniqueness. Keep the existing concurrency and rollback tests. Separate private draft references from official quotation numbers. Never recycle a void number.

The lifecycle command records an issued snapshot and can set sent at issue. Acceptance validates the issued version, saves the accepted snapshot and creates the job sheet in one transaction. The database constrains quote and accepted version together. Treat issuance, a reported send, delivery, client acceptance and Accounting sign-off as separate events.

On the standard new quote screen, failed account resolution can fall back to null. Keep unsaved work editable, but require an explicit mapping decision before commitment. Never infer the client, source or opportunity from a similar name.

**Evidence**  [src/server/repositories/quotes.ts:298-351](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/repositories/quotes.ts#L298-L351) · [neon/migrations/033_commercial_document_fields.sql:1-47](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/033_commercial_document_fields.sql#L1-L47) · [src/server/commands/quote-lifecycle.server.ts:268-286](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/quote-lifecycle.server.ts#L268-L286) · [src/server/commands/quote-lifecycle.server.ts:517-562](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/quote-lifecycle.server.ts#L517-L562) · [neon/migrations/005_quote_to_cash_accounting_handoff.sql:101-129](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/005_quote_to_cash_accounting_handoff.sql#L101-L129) · [src/routes/quotes.new.tsx:293-309](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/routes/quotes.new.tsx#L293-L309) · [src/server/db/__tests__/quote-lifecycle-atomic.integration.test.ts:189-249](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/db/__tests__/quote-lifecycle-atomic.integration.test.ts#L189-L249)

### Two paths need explicit reconciliation

| Path | Evidence and remedy |
| --- | --- |
| Private → official | Private UAT conversion deliberately refuses matching names, creates a manual lead and supplies null terms, suppressing template defaults. Its PDF uses Helvetica and UAT markings. Keep that test path isolated. For Client X, select the existing record and use the guided path with full terms before approval. Test Traditional Chinese, English and long terms in the final PDF. |
| Quote → deal | Guided approval records the accepted quote on its brief. The standard acceptance command does not itself mark a linked deal won. The renewal command performs a guarded win. Reuse the pattern for an exact open opportunity match and flag ambiguous cases. Keep accepted deals out of forecast while reconciling. |

**Evidence**  [src/server/commands/official-quotation.server.ts:125-150](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/official-quotation.server.ts#L125-L150) · [src/server/commands/official-quotation.server.ts:188-218](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/official-quotation.server.ts#L188-L218) · [src/server/commands/quotation-pdf.server.ts:29-52](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/quotation-pdf.server.ts#L29-L52) · [src/server/commands/sales-quote.server.ts:158-199](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/sales-quote.server.ts#L158-L199) · [src/server/commands/sales-guard.server.ts:282-291](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/sales-guard.server.ts#L282-L291) · [src/server/commands/renewal-acceptance.server.ts:282-309](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/renewal-acceptance.server.ts#L282-L309)

> **Attribution rule**
>
> Keep member → lead → deal → quote family → accepted version → job → portions as explicit keys. Store the primary campaign at acceptance with its evidence. A second session, revised quote or split invoice never adds another booking. Use adjustments for corrections and separate opportunities for new scope.

## 10 · Make a locked job trustworthy

*02   /   Value gaps     •     Ops and Accounting*

Critical   /   The Accounting acceptance calculation and the Sales handoff can produce different answers for the same commercial plan.

Accounting checks the active owner, accepted snapshot amount and currency, and PO or exception. On main the shared helper counts cancelled amounts and omits per-line currency and date checks. #262 corrects the first two issues. Its handoff reader still rejects any cancellation and its Sales projection tests the resulting title string.

| Synthetic HKD 100 job | Main lock | #262 lock | #262 handoff | Required |
| --- | --- | --- | --- | --- |
| 100 active, date supplied | Pass | Pass | Ready | Pass |
| 60 active + 40 cancelled | Pass | Block | Blocked | Block |
| 100 active + 40 cancelled | Block | Pass | Blocked | Pass |
| USD 100 active | Pass | Block | Blocked | Block |
| 100 active, no date | Pass | Pass | Blocked | Block |

These results cover isolated lock and handoff checks, with a valid PO and active owner. No live job was locked. A returned blocker is shown as blocked.

**Evidence**  [src/lib/quote-to-cash.ts:96-152](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/quote-to-cash.ts#L96-L152) · [src/server/repositories/job-sheets.ts:554-617](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/repositories/job-sheets.ts#L554-L617) · [src/server/native-ops/handoff.server.ts:126-172](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/native-ops/handoff.server.ts#L126-L172) · [src/server/native-ops/handoff.server.ts:599-619](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/native-ops/handoff.server.ts#L599-L619) · [#262 · src/lib/quote-to-cash.ts:100-149](https://github.com/YNWAforever/ui-delight-maker/blob/1e66082383bc5163bbdca308847048e293f10c20/src/lib/quote-to-cash.ts#L100-L149) · [#262 · src/server/native-ops/sales-project-commercial.server.ts:141-149](https://github.com/YNWAforever/ui-delight-maker/blob/1e66082383bc5163bbdca308847048e293f10c20/src/server/native-ops/sales-project-commercial.server.ts#L141-L149)

### High   /   Finance owns commercial identifiers

Client Code and Job Number are nullable, length-checked fields. A renewal result substitutes the JS number when the job number is missing. Sales can edit account codes through general account changes. Show separate labels for sheet ID, verified Finance Job Number and Account Client Code. Display Pending allocation instead of substituting an ID.

Finance should select the authority for each issuing entity. Reserve, verify and assign both references before lock because 033 freezes job_number. Enforce normalized uniqueness within that namespace after duplicate cleanup. Correct older locked sheets through approved linked mappings, preserving the original evidence. Block export until both references are verified.

### Medium   /   The sheet number can truncate

The JS sheet reference uses a sequence padded to four characters. PostgreSQL truncates longer inputs. Use minimum-width formatting and the business year, then test 9,999, 10,000 and 10,001 with concurrent creation. Existing IDs stay unchanged.

**Evidence**  [neon/migrations/033_commercial_document_fields.sql:38-39](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/033_commercial_document_fields.sql#L38-L39) · [src/server/commands/renewal-acceptance.server.ts:330-342](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/renewal-acceptance.server.ts#L330-L342) · [src/server/repositories/job-sheets.ts:259-268](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/repositories/job-sheets.ts#L259-L268) · [src/server/repositories/accounts.ts:196-201](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/repositories/accounts.ts#L196-L201) · [neon/migrations/033_commercial_document_fields.sql:76-99](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/033_commercial_document_fields.sql#L76-L99)

**Evidence**  [PostgreSQL 17 · lpad](https://www.postgresql.org/docs/17/functions-string.html) · [#262 · cancellation review](https://github.com/YNWAforever/ui-delight-maker/pull/262#discussion_r5056446946)

## 11 · Control delivery, invoices and cost

*02   /   Value gaps     •     Ops and Accounting*

High   /   Recording an external invoice reference, migrating history and reconciling a provider payment are three different operations.

The selected-page CSV is a summary. The Xero confirmation command records human evidence, checks a portion version and uses a receipt. It can confirm a planned portion on a sheet that is still under review. WorkflowMax supports history staging, including invoices, payments and time, but its documented live integration remains draft-only.

**Evidence**  [src/routes/job-sheets.tsx:136-155](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/routes/job-sheets.tsx#L136-L155) · [src/server/commands/billing-portion.server.ts:134-183](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/billing-portion.server.ts#L134-L183) · [src/routes/job-sheets.$id.tsx:1280-1308](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/routes/job-sheets.$id.tsx#L1280-L1308) · [docs/workflowmax-history.md:1-27](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/docs/workflowmax-history.md#L1-L27) · [src/server/workflowmax/store.server.ts:422-451](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/workflowmax/store.server.ts#L422-L451)

### Three independent statuses on /job-sheets

| Owner and state | Next action and evidence |
| --- | --- |
| Commercial · Sales → Finance | At acceptance, open one review for the exact version. Require owner, instructions, PO or documented exception, valid active lines and invoice dates. Finance signs and locks. Correct through linked amendments. Never silently rewrite accepted evidence. |
| Delivery · Business Ops | Track planned, active, on hold, completed and closed separately. Store baseline hours by role and supplier commitments. Approved timesheets use effective cost rates. Match supplier bills to POs to release commitments without counting costs twice. |
| Billing · Accounting | Track scheduled, due, ready, exported, acknowledged, part paid, paid and disputed as evidence events. Reconcile credits and reversals. Permit manual entry only against a locked active portion or an explicitly reviewed historical exception. |

### From manual handoff to a safe integration

First export only eligible portions. Show the exclusions. Bind entity, client code, job number, quote version, portion ID, currency, due date, amount, tax mapping and external customer ID to an immutable batch. Require an Accounting confirmation. Save receipt, row count and currency totals. Repeating a batch returns the prior receipt.

Then import provider acknowledgements with an organization-scoped external ID. A timeout with an unknown result goes to reconciliation before retry. Allocate partial payments and split invoices explicitly. Retain unresolved multi-job amounts in suspense. Keep WorkflowMax history isolated from accepted bookings and live invoice status.

> **Job margin on the weekly review**
>
> For delivery, compare contracted value with estimated final cost. For actual gross profit use Finance-confirmed recognized revenue less approved labour and external costs for the same period. Show missing time, rate or cost as incomplete. Never infer 100% margin from absent data.

**Evidence**  [neon/migrations/027_wfm_history_scaffold.sql:40-91](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/027_wfm_history_scaffold.sql#L40-L91) · [docs/workflowmax-history.md:63-82](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/docs/workflowmax-history.md#L63-L82) · [src/server/repositories/projects.ts:14-26](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/repositories/projects.ts#L14-L26) · [neon/migrations/005_quote_to_cash_accounting_handoff.sql:132-148](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/005_quote_to_cash_accounting_handoff.sql#L132-L148)

## 12 · A Revenue Desk directors can act on

*02   /   Value gaps     •     Management*

High   /   Preserve verified totals, label the time window and rank urgent work across the entire authorized population before applying a page limit.

Dashboard totals cover scoped records, but the worklist samples 40 leads, 40 quotes, 60 tasks and 30 approvals before selecting 12 actions. The route supplies no clients to its renewal branch. Owner choices are empty in the loaded-row filter. Age can lose to input order. Use a scoped, server-ranked queue with total counts, oldest action and direct links.

Reports use accepted snapshots by currency and a recently updated open-quote window. Current conversion counts won leads from a creation cohort. Review workload groups by display name. The separate deal and campaign helpers pool currencies. Keep verified bookings and show their exceptions. Label the lead measure accurately.

**Evidence**  [src/server/read-models/dashboard.ts:15-23](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/read-models/dashboard.ts#L15-L23) · [src/server/read-models/dashboard.ts:225-263](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/read-models/dashboard.ts#L225-L263) · [src/routes/revenue-desk.tsx:199-206](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/routes/revenue-desk.tsx#L199-L206) · [src/routes/revenue-desk.tsx:484-515](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/routes/revenue-desk.tsx#L484-L515) · [src/lib/sales-workspace.ts:108-162](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/sales-workspace.ts#L108-L162) · [src/server/read-models/operations.ts:177-237](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/read-models/operations.ts#L177-L237) · [src/lib/lifecycle-utils.ts:140-188](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/lifecycle-utils.ts#L140-L188)

### Proposed metric definitions   ·   one drill-down per figure

| Decision | Calculation and exception handling |
| --- | --- |
| Weighted pipeline | Sum open deal value × probability / 100 by currency, owner, BU and expected close month. Exclude accepted matches. Show missing close dates and unlinked quotes separately. Never add open quote value to the same deal. |
| Quote-to-close | Distinct first-issued families accepted by the cutoff ÷ distinct families first issued in the cohort. Show elapsed days, open and lost separately. A revision does not restart the clock. |
| Bookings to cash | Book one validated accepted snapshot. Keep issued, accepted, locked, invoiced, recognized and collected amounts separate. Show unresolved joins and invoice ageing. Finance owns recognition. |
| Marketing return | Sourced bookings ÷ spend is a bookings multiple. ROI = (attributed realized gross profit − actual campaign spend) ÷ actual spend. With zero spend, missing costs or unconverted currency, show unavailable. Keep influence separate. |
| Retention and margin | Use active engagement value due in 0–30, 31–60 and 61–90 days, plus overdue and unknown. Attach owner and last contact. Show projected job margin and actual margin only on their respective cost bases. |
| Approval SLA | By reviewer ID, team and type, show pending, unassigned, overdue, oldest age, median and p90 time to decision. Link the oldest actionable item. Expose partial sources and refresh time. |

Use shared scoped SQL for /reports and /revenue-desk. Refresh on relevant writes and on focus, with a proposed 60-second visible-tab refresh. Display as-of time and provider lag. Reconcile totals by currency before introducing any Finance-approved FX conversion.

**Evidence**  [src/server/read-models/operations.ts:323-346](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/read-models/operations.ts#L323-L346) · [src/server/read-models/operations.ts:362-398](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/read-models/operations.ts#L362-L398) · [src/server-functions/deals.ts:60-67](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server-functions/deals.ts#L60-L67) · [src/server/read-models/__tests__/revenue-currency.integration.test.ts:84-158](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/read-models/__tests__/revenue-currency.integration.test.ts#L84-L158)

## 13 · Weeks 1–4   /   Stabilize and pilot

*03   /   Roadmap     •     Now*

Assume two engineers, a part-time QA lead and named business reviewers. Estimates are engineering days, exclude waiting for approvals and are not commitments.

| Work and teams | Concrete change and technical fit | Effort and impact |
| --- | --- | --- |
| N1 · Release evidence<br>All teams | Reconcile the Neon manifest and production contract. Make an unverified UAT sync visibly incomplete. Validate /api/build, Auth and the four-role flow on the stacked PR candidate. Keep the build source-only. | 4–6 days<br>Critical · prevents a false release. |
| N2 · One lock rule<br>Sales, Ops, Accounting | Align the #262 acceptance predicate with Sales and job detail. Add versioned, receipted commands for header, plan and sign-off. Require active dates and correct currency. Reconcile older locks by exception. | 5–7 days<br>Critical · fewer incorrect locks. |
| N3 · Review alerts<br>Sales, Management, Ops | Route proposal subjects using current permissions. Add an unassigned queue and a monitored canary. Use the native tick or a verified legacy n8n schedule, with one committed notification per eligible target. | 4–6 days<br>High · fewer stranded quotes. |
| N4 · Daily follow-up<br>Sales, Marketing | Extend /sales-actions and get_daily_sales_briefing with stale leads, open quote families and 0–60 day renewals. Give eligible campaign tasks a Sales owner and date. Add the owner-confirmed call and next task on one record. | 8–11 days<br>High · daily adoption and retention. |
| N5 · Approval and quote clarity<br>Sales, Management | Reflect effective MCP tools per grant. Show the exact BU terms and expiry on the existing guided review. Add one decision button for the assigned human after reviewing the current diff. Keep issue and send separate. | 4–6 days<br>High · less rework and waiting. |

### Sequence and release gate

Days 1–5 pair N1 and N2. In week two, close the reviewer and data gaps and start the read-only queue. In weeks three and four, pilot N4 and N5 on disposable work, then permit the approved cohort only after evidence passes. The 25–36 day estimate fits a four-week schedule. With two weeks, restrict delivery to critical fixes and a read-only preview.

> **What success looks like**
>
> Every pilot follow-up has an owner and date. One replay yields one call and one task. One accepted version produces one job. The Sales projection agrees with the locked sheet. An overdue approval reaches an eligible reviewer or appears as unrouteable. No client messages are sent.

**Evidence**  [src/routes/sales-actions.tsx](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/routes/sales-actions.tsx) · [src/server/native-ops/briefing.server.ts:185-240](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/native-ops/briefing.server.ts#L185-L240) · [src/server/commands/approval-decision.server.ts:24-78](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/approval-decision.server.ts#L24-L78) · [src/server-functions/job-sheets.ts:91-135](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server-functions/job-sheets.ts#L91-L135)

## 14 · Months 1–3   /   Connect the teams

*03   /   Roadmap     •     Next*

Use the same transaction, identity, approval and reporting conventions across the TanStack routes. Finish the handoffs in dependency order.

| Work and teams | Concrete change and technical fit | Effort and impact |
| --- | --- | --- |
| X1 · Campaign plan and handoff<br>Marketing, Sales | Add spend and UTM touch records, immutable source IDs and an accept/recycle state to the existing campaign workspace. Reuse consultation links, task creation, duplicate checks and contact holds. Check campaign and target access for each action. | 9–13 days<br>High · fewer unworked leads. |
| X2 · Quote lineage<br>Sales, Marketing, Management | Extend existing-client Sales briefs and the quote editor with deliberate deal and campaign links. Freeze BU terms and pricing. At acceptance close one verified deal in the existing transaction, or record an exception. Test bilingual PDFs and amended scope. | 8–12 days<br>High · reliable bookings. |
| X3 · Job control<br>Ops, Accounting, Sales | Add Finance-owned identifiers and immutable mapping history. Introduce separate delivery status, PO commitments, cost baselines and approved hours. Gate invoice readiness on the single sheet rule. Add an amendment trail for locked work. | 11–15 days<br>High · margin and fewer billing errors. |
| X4 · Finance batch<br>Accounting, Ops | Build a scoped TanStack export preview over locked portions. Confirm through a Finance command with a unique batch receipt. Reconcile provider acknowledgements from fixtures, count amounts by currency and quarantine mismatches. | 7–10 days<br>High · faster invoicing. |
| X5 · Revenue Desk<br>Management, all teams | Reuse dashboard and operations SQL. Rank all eligible actions server-side. Add per-currency weighted pipeline, issued-family cohorts, campaign return, cost coverage, renewal risk and decision waits. Invalidate queries on confirmed events. | 10–14 days<br>High · dependable weekly review. |

### Schema and write pattern for all five items

Use additive Neon migrations after the actual latest registered version. Add typed foreign keys, uniqueness at the business event and indexes for owner, status and due date. Document runtime access and RLS intent. Use the existing visibility predicates for reads and capability checks inside locked server commands for writes. MCP may prepare a review or read its receipt. The browser and MCP must agree on the same outcome.

> **Exit test**
>
> Two sessions, one member, one existing lead, one deal, two quote revisions and two billing portions produce one credited booking. A duplicate import changes no totals. An incomplete cost record suppresses ROI. Every aggregate links to permitted underlying records.

**Evidence**  [src/server/repositories/campaigns.ts:184-231](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/repositories/campaigns.ts#L184-L231) · [src/server/commands/quote-lifecycle.server.ts:517-562](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/quote-lifecycle.server.ts#L517-L562) · [src/server/read-models/operations.ts:177-237](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/read-models/operations.ts#L177-L237) · [src/server/commands/billing-portion.server.ts:134-183](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/billing-portion.server.ts#L134-L183)

## 15 · Months 3–6   /   Add proactive assistance

*03   /   Roadmap     •     Later*

Automate only when the underlying records reconcile. Start with deterministic signals. Any model-assisted output remains advisory and attributable to its source records.

| Work and teams | Workflow and technical fit | Effort and impact |
| --- | --- | --- |
| L1 · Renewal watch<br>Sales, Management | Extend native health findings with stage age, confirmed activity, unresolved issues and renewal value. Show the reason, last verified touch and one suggested action in Grok. Dedupe by episode, let the owner dismiss with reason, and compare against a rules-only baseline. | 8–12 days<br>High · earlier saves. Measure timely contact and false alerts. |
| L2 · Weekly director brief<br>Management, Sales, Marketing, Finance | Generate a role-scoped snapshot from the same report queries. Show week-over-week movement, source lag, stalled quotes, risk, margin and three decisions. Validate every figure against drill-downs before showing an in-app brief. Require authorization for any external distribution. | 6–10 days<br>High · shorter review preparation. |
| L3 · Scope and pricing guidance<br>Sales, Ops, Management | Match completed, costed jobs by BU, service, units and currency. Show historical range, sample size, exclusions, scope overrun and realized margin. Withhold sparse matches. Offer a draft adjustment with a reason. Preserve commercial review and the original rate snapshot. | 12–18 days<br>High if cost coverage is good. Track override rate and estimate error. |
| L4 · Accounting pilot<br>Accounting, Ops, Management | After Finance chooses the source of truth, map one entity and one flow. Start with read-only reconciliation. Use an outbox for approved outbound entries, idempotent keys, provider receipts and an unresolved-results queue. Keep WorkflowMax history separate from the live provider. | 20–35 days<br>High potential, highest dependency. Track unmatched sums and duplicate entries. |

### Release criteria for assistance

Every suggestion links to authorized, current records. Test role changes after generation and withhold stale results. Store decision, reason, version, time and receipt. Track review time, correction rate and cost per useful action. Pause on wrong recipients, duplicate entries or irreconcilable balances. No model is required for the initial release.

> **Defer until there is evidence**
>
> Defer unrestricted bot writes, automatic customer sends, autonomous discounts, two-way ERP synchronization and a separate data warehouse. The immediate need is consistent evidence from lead to payment.

**Evidence**  [src/server/native-ops/renewal.server.ts:32-68](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/native-ops/renewal.server.ts#L32-L68) · [src/server/native-ops/renewal-planning.server.ts:61-74](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/native-ops/renewal-planning.server.ts#L61-L74) · [src/server/read-models/operations.ts:323-398](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/read-models/operations.ts#L323-L398) · [neon/migrations/041_native_ai_ops.sql](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/neon/migrations/041_native_ai_ops.sql) · [docs/workflowmax-history.md:63-82](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/docs/workflowmax-history.md#L63-L82)

## 16 · The first three fixes

*04   /   Immediate action     •     Engineering*

Work from a reviewed integration of #261 and #262 in order. Recheck the combined diff after rebasing. Passing isolated checks alone does not authorize release.

### 1   /   Establish a release record   ·   Engineering lead + QA

Update README.md and .github/workflows/uat-sync.yml. Make skip, deployed and verified separate outcomes. Add a read-only manifest and catalog comparison to the schema verification script and extend the schema contract. Preserve the production build hold and separate database procedure.

Verify fresh PG17, a 028 upgrade, a partially applied ledger, missing 061 tables and a repeat run. Check plan vs actual target before any operator action. On isolated UAT, verify the served SHA and distinct Sales, assigned manager, authorized issuer and Accounting identities. Record only stage, time, counts and receipt endings.

**Evidence**  [.github/workflows/uat-sync.yml:28-80](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/.github/workflows/uat-sync.yml#L28-L80) · [scripts/clientops/verify-clientops-schema.ts](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/scripts/clientops/verify-clientops-schema.ts) · [src/server/db/clientops-schema-contract.ts:608-615](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/db/clientops-schema-contract.ts#L608-L615) · [src/lib/__tests__/clientops-relationship-schema.test.ts:34-106](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/__tests__/clientops-relationship-schema.test.ts#L34-L106) · [#262 · docs/ai/sales-project-handoff-uat.md](https://github.com/YNWAforever/ui-delight-maker/blob/1e66082383bc5163bbdca308847048e293f10c20/docs/ai/sales-project-handoff-uat.md)

### 2   /   Share the billing rules   ·   Finance lead + backend engineer

Extract evaluateBillingPlan in src/lib/quote-to-cash.ts. Return typed blockers for Finance, Sales, native handoff and the PR project projection. Exclude cancelled lines from allocation and preserve their history. Require positive dated active amounts, matching currency, valid instructions, owner, PO or exception and an exact snapshot match. Use a stable stage code instead of comparing the English title.

Pass the aggregate expectedVersion through header, portion and acceptance schemas. Reauthorize after locking and claim a command receipt. Test two concurrent editors, a stale acceptance, duplicate confirmation, corrected history, missing dates, mixed currencies and changes after lock. Every reader must agree.

**Evidence**  [src/server-functions/job-sheets.ts:91-135](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server-functions/job-sheets.ts#L91-L135) · [src/lib/operations/input-schemas.ts:233-264](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/operations/input-schemas.ts#L233-L264) · [src/server/commands/sales-quote.server.ts:480-498](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/commands/sales-quote.server.ts#L480-L498) · [src/server-functions/__tests__/job-sheet-handoff.integration.test.ts](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server-functions/__tests__/job-sheet-handoff.integration.test.ts) · [src/lib/__tests__/quote-to-cash.test.ts](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/__tests__/quote-to-cash.test.ts)

### 3   /   Close the approval loop   ·   Sales Ops + integration engineer

Share a typed subject and eligible-reviewer resolver across approval creation, native checks and the SLA writer. Preserve SKIP LOCKED, dedupe keys and human decision semantics. Update the workflow failure branch to signal incomplete runs and failure counts, with redacted operator alerts.

Verify a no-run MCP proposal, reassignment, inactive reviewer, no eligible reviewer, self-exclusion, two simultaneous ticks and a human decision during scan. Repeat after a deadline stop. Expect zero false decisions, duplicate notices or audience mismatches.

**Evidence**  [src/server/repositories/approvals.ts:373-406](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/repositories/approvals.ts#L373-L406) · [src/server/native-ops/checks.server.ts:101-144](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/native-ops/checks.server.ts#L101-L144) · [src/server/workflows/approval-sla.server.ts:92-171](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/workflows/approval-sla.server.ts#L92-L171) · [src/server/workflows/__tests__/approval-sla.integration.test.ts](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/workflows/__tests__/approval-sla.integration.test.ts) · [src/routes/api/workflows/__tests__/approval-sla-route.test.ts](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/routes/api/workflows/__tests__/approval-sla-route.test.ts)

> **Hosted acceptance scenario**
>
> Sales submits one private quotation. The assigned manager decides. Sales confirms conversion. An authorized issuer freezes the version. Accounting verifies disposable client evidence, then separately signs off on the sheet. Reopen Sales after each step. Replays return the same IDs. Repeat with a stale version and an unrelated identity. Neither may advance the workflow.

## 17 · Ship a daily follow-up loop

*04   /   Immediate action     •     First feature*

Answer “Who needs me today?” in the current Sales Action Centre and Grok. Finishing an item must leave a verifiable next step, an explicit close or a named handoff.

> **Example   /   synthetic UAT data**
>
> Client X · proposal expires tomorrow · last call 12 days ago. Open the issued version, review the follow-up draft, then record “Spoke with buyer, revised scope requested, call Friday.” One owner confirmation saves a call against the selected engagement and a Friday task. Sales sees the receipt and the item moves to its next state.

| Step | File-level implementation and acceptance |
| --- | --- |
| 1 · Read | Extend briefing-inbox.server.ts and briefing-sales.server.ts. Join the latest qualifying contact and open commitment. Start with seven calendar days of inactivity as a configurable pilot threshold. Rank overdue promises, expiring issued quotes and near-term renewals. Suppress duplicates by subject and quote family. |
| 2 · Capture | In campaign-follow-ups.ts require a Sales owner and a due date for the pilot. Add a structured member-to-task link with a unique active handoff key. Keep held, unmatched and ambiguous rows in a separate queue. Do not turn an import into automatic outreach. |
| 3 · Present | Update sales-actions.ts and sales-action-centre.tsx. Show three priorities with reason, owner, last contact, due date, currency and one action. Put Waiting on others below. Preserve the full paged view and existing project links. Mirror rank and wording through native-workforce.server.ts. |
| 4 · Confirm | Add commands/call-log.server.ts and mcp/call-log.server.ts under src/server. Register prepare_call_log and get_call_receipt in protocol.server.ts. Reuse signed review and command receipts. Save the call and dated task atomically. Without an eligible engagement, use a lead activity or explicit general note that changes no unrelated renewal clock. |
| 5 · Verify | Refresh the affected queries. Recheck receipt, actor, task ID and next date. Test double click, backdated call, two engagements, contact hold, reassignment, revoked scope, offline retry, 0/30/31/60/61 days and one superseded quote. A failed task write rolls back the call. |

### Decision policy

No approval for scoped reads, sorting and unsaved previews. One owner confirmation for a factual call and own task. One eligible independent reviewer action on a fully displayed pricing or terms change. Re-review changed versions. Keep issuance, external send, acceptance and Finance lock as explicit separate actions.

**Evidence**  [src/server/native-ops/briefing-sales.server.ts:42-69](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/native-ops/briefing-sales.server.ts#L42-L69) · [src/lib/sales-actions.ts](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/lib/sales-actions.ts) · [src/components/sales/sales-action-centre.tsx](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/components/sales/sales-action-centre.tsx) · [src/server/mcp/protocol.server.ts:333-341](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/mcp/protocol.server.ts#L333-L341) · [src/server/mcp/__tests__/sales-action-centre.integration.test.ts](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/mcp/__tests__/sales-action-centre.integration.test.ts) · [src/server/repositories/__tests__/campaign-follow-ups.test.ts](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/src/server/repositories/__tests__/campaign-follow-ups.test.ts)

## 18 · How to judge the pilot

*04   /   Verification     •     Evidence and measures*

Measure the baseline for one working week, then compare the same cohort for two weeks. The thresholds below are suggested launch criteria, not observed FIMMICK performance.

| Owner | Pilot measure and proposed gate |
| --- | --- |
| Sales lead | At least 70% of invited reps complete one verified action on three or more days per week. Median first useful action under two minutes. Run on eligible active workdays. |
| Marketing lead | 100% of accepted handoffs have a named owner, dated task and member link. Measure handoff-to-acceptance and first response separately. Report unworked MQLs at the next business day. |
| Accounting lead | Zero duplicate jobs, billing exports or receipts with conflicting amounts. Every locked job agrees with its Sales view and accepted version. Monitor lock-to-invoice time. |
| Directors | Every reported booking reconciles by currency to one valid snapshot. Show unmatched and missing-cost rates. Measure approval p50 and p90, share over four hours and time to first alert. Review outliers by team. |

### Evidence trail   /   independently reproducible scope

Main f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db. Draft #261 bcf3c4a4116e17e4c18542f82ec9097f796b2a7d. Open #262 1e66082383bc5163bbdca308847048e293f10c20 targets the #261 branch. Its hosted walkthrough lacked distinct manager, issuer and Accounting sessions. The PR description’s earlier 5,192 total differs from the newer CI log of 5,193.

GitHub supplied the source, PR diffs and job logs. Direct Git cloning was unavailable in this workspace. Full type, lint, Vite and PostgreSQL results come from GitHub Actions. Locally, 53 tests from seven selected files passed using Bun 1.3.14 with the Vitest import adapted to bun:test. The runner logged a parent-directory permission warning and exited zero.

The attached checks use synthetic data and the actual pure functions. On both revisions, the mixed-currency forecast returned 70 for HKD 100 × 50% and USD 100 × 20%. An undated follow-up returned no Today row. Equal-priority approvals kept the newest input first. The five separate handoff cases use the extracted billingChecks function. No end-to-end deployment, live SLA latency, Grok account or ERP result is claimed.

### Rerun after integration

Use bun install --frozen-lockfile, bun run typecheck, bun run typecheck:runtime, bun run lint, bunx vite build and bun run performance:bundles. Execute the serial database workflow against disposable PG17 with pgvector and zero skips. Re-run the audit checks and the role walkthrough. Reserve bun run build for the isolated migration and seed rehearsal.

**Evidence**  [Main source](https://github.com/YNWAforever/ui-delight-maker/tree/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db) · [PR #261](https://github.com/YNWAforever/ui-delight-maker/pull/261) · [PR #262](https://github.com/YNWAforever/ui-delight-maker/pull/262) · [Main contract](https://github.com/YNWAforever/ui-delight-maker/actions/runs/51113529021/job/157839917981) · [Candidate contract](https://github.com/YNWAforever/ui-delight-maker/actions/runs/51826368471/job/160224779645) · [UAT steps](https://github.com/YNWAforever/ui-delight-maker/actions/runs/51113529157)

**Evidence**  [.github/workflows/checks.yml:17-43](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/.github/workflows/checks.yml#L17-L43) · [.github/workflows/database-contract.yml:35-87](https://github.com/YNWAforever/ui-delight-maker/blob/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db/.github/workflows/database-contract.yml#L35-L87)
