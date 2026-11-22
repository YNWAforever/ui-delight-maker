# Governed agent actions (MCP write proposals)

Status: `record_manual_message_sent` shipped on `main` in PR #185 (migration 030 applied to
production out of band before deploy). `propose_touchpoint_note` is the second action on
`codex/touchpoint-proposal`; it is `context_data`-only, so it needs no new migration.
Audience: engineering, security review, operations.

## Why

The MCP connector v1 is read-only. Agents should be able to _propose_ an action a human already
has the authority to take, but never write directly. Every proposal is a normal human approval:
it lands in `/approvals`, a person with `approvals.decide` decides it, and only an approval
_executes_ the action — inside the same database transaction as the decision.

This is deliberately not a generic "agent can call any write" switch. The allowlist is exactly
these actions, each mapped to an existing supervised command:

| Proposal action              | Existing command                                                                   | Effect                                                                                                                                                               |
| ---------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `record_manual_message_sent` | `recordManualMessageSentCommand` (`src/server/commands/message-handoff.server.ts`) | Records the send reference on an approved `message_send` handoff and completes the waiting agent run. No message is sent and no delivery is claimed by the platform. |
| `propose_touchpoint_note`    | `createTouchpoint` (`src/server/repositories/touchpoints.ts`)                      | Inserts one new touchpoint note on the client (`touchpoints.client_id`). Insert-only: an existing touchpoint is never updated or deleted.                            |

`tidy_touchpoint_note` remains rejected as its own action: the product's note tidy is an AI text
transform (`src/server-functions/ai-note-tidy.ts`) with no supervised target and no note-update
write path; presenting it as a governed write would be misleading. What ships instead is
touchpoint _creation_ from a proposed note — the reviewer approves an insert, not an edit.
Candidate next actions are listed at the end.

## Flow

```
MCP agent (write-scoped token)
  │ tools/call propose_manual_message_sent {approval_id, reference, idempotency_key}
  ▼
proposeAgentActionCommand  (receipt: agent.proposal)
  │ validates: token write scope, approvals.view on the target approval,
  │           target is approved message_send, handoff awaiting, reference bounds
  │ dedupe: receipt replay or open proposal_key
  ▼
human_approvals row: approval_type='agent_action', status='pending',
  requested_by_profile_id=<token owner>, context_data={action, target_approval_id, reference,
  proposal_key, proposed_by_token_id, token_name}, assigned_to=<owner's manager or null>
  ▼
/approvals → human with approvals.decide (not the proposer) decides
  ▼
decideApprovalCommand (one transaction)
  │ decideApprovalInTransaction (CAS row_version, capability, ownership, terminal transition)
  │ if approved and type='agent_action': applyAgentActionDecisionInTransaction
  │    re-check self-approval, target status/handoff, approver's capability, expected version
  │    call recordManualMessageSentCommand(approver context, db, derived idempotency key)
  │ activity_logs: decision + execution evidence
  ▼
tool result for the proposing agent is "pending approval" at creation; status visible via
list_my_proposals. A failure during execution rolls the whole decision transaction back, so the
proposal stays pending and the reviewer sees an error — an approval can never half-apply.
```

```
MCP agent (write-scoped token)
  │ tools/call propose_touchpoint_note {client_id, note, occurred_at, idempotency_key}
  ▼
proposeAgentActionCommand  (receipt: agent.proposal)
  │ validates: token write scope, engagements.create on the client, the client exists,
  │           note bounds 1..2000,
  │           occurred_at is an ISO calendar date or instant
  │ dedupe: receipt replay or open proposal_key
  ▼
human_approvals row: context_data={action, client_id, note, occurred_at, proposal_key,
  proposed_by_token_id, token_name}, assigned_to=<owner's manager or null>
  ▼
/approvals → human with approvals.decide (not the proposer) decides
  ▼
decideApprovalCommand (one transaction)
  │ if approved: applyAgentActionDecisionInTransaction
  │    re-check self-approval, the approver's engagements.create on the client, client still resolvable
  │    createTouchpoint({client_id, type:"note", notes, occurred_at, logged_by=approver}, db)
  │ activity_logs: "applied proposed touchpoint note" with proposal, client, action, outcome
  ▼
one touchpoint row, or the decision rolls back and the proposal stays pending.
```

## Data model (migration 030)

Additive only:

- `human_approvals.approval_type` check gains `agent_action`.
- `human_approvals.requested_by_profile_id text references profiles(id) on delete set null` —
  the trustworthy proposer identity. `requested_by` stays for existing types; agent proposals
  also store the token owner there for display continuity.
- partial unique index `human_approvals_agent_action_open_key_uidx` on
  `(context_data->>'proposal_key')` where `approval_type='agent_action'` and
  `status in ('pending','escalated')` — one open proposal per agent intent.
- partial index for the queue: `(approval_type, status, created_at desc)` where agent_action.

No write/execution columns are added to `human_approvals`: the transition trigger makes terminal
rows immutable, so execution evidence is `activity_logs` + the target command's own receipt/state.
`propose_touchpoint_note` adds no schema at all — `action`, `client_id`, `note` and `occurred_at`
live in `context_data`, and its effect is a normal `touchpoints` row.

## Contracts

Shared (`src/lib/agent-actions.ts`):

```ts
export const AGENT_ACTION_TYPES = [
  "record_manual_message_sent",
  "propose_touchpoint_note",
] as const;
export type AgentActionType = (typeof AGENT_ACTION_TYPES)[number];
export type AgentActionProposalInput =
  | {
      action: "record_manual_message_sent";
      targetApprovalId: string; // uuid of an approved message_send approval
      reference: string; // trimmed, 3..255
      idempotencyKey: string; // trimmed, 8..128, caller-stable for retries
      tokenId: string;
      tokenName: string;
    }
  | {
      action: "propose_touchpoint_note";
      clientId: string; // uuid of the client the touchpoint belongs to
      note: string; // trimmed, 1..2000
      occurredAt: string; // ISO calendar date (midnight UTC) or ISO 8601 instant
      idempotencyKey: string;
      tokenId: string;
      tokenName: string;
    };
export type AgentActionProposalResult = {
  status: "pending_approval";
  approvalId: string;
  targetApprovalId: string | null; // null for actions with no approval target
  requiresApproval: true;
  message: string;
};
```

`AgentActionProposalPayload` (server repository) is the same discriminated union in snake_case,
persisted in `context_data` and parsed strictly per action: the action literal selects the variant,
every field that variant requires is validated (ids, bounds, dates), and a missing or malformed one
makes the payload unavailable. It is never coerced into a guessed action, and `context_data` is
data, never code — no branch executes it.

MCP tools (added to the registry):

- `propose_manual_message_sent` — `requiredScope: "write"`; schema
  `{approval_id: uuid, reference: 3..255, idempotency_key: 8..128}`; returns the result above as
  text content; safe error contract unchanged (`MCP_TOOL_ERROR_MESSAGES`).
- `propose_touchpoint_note` — `requiredScope: "write"`; schema
  `{client_id: uuid, note: 1..2000, occurred_at: ISO calendar date or instant, idempotency_key: 8..128}`;
  returns `{status, approvalId, action, clientId, requiresApproval, message}`.
- `list_my_proposals` — `requiredScope: "read"`; `{status?: "pending"|"approved"|"rejected"|"escalated", limit?: 1..50}`;
  returns only proposals whose `requested_by_profile_id` equals the token's profile: id, action,
  target approval id (null for the touchpoint variant), client id, status, created/decided
  timestamps, reviewer notes.

Commands:

- `proposeAgentActionCommand(context, input)` — one transaction; `claimCommandReceipt` scope
  `agent.proposal` keyed `(actor profile, idempotencyKey)` with the action's own receipt payload;
  then one branch per action:
  - `record_manual_message_sent`: `requireCapability("approvals.view",
{resourceType:"human_approval", resourceId: targetApprovalId})`, validates the target
    (`message_send`, `approved`, handoff `awaiting_manual_send`).
  - `propose_touchpoint_note`: `requireCapability("engagements.create",
{resourceType:"client", resourceId: clientId})`, requires the client to exist and locks its row
    for the transaction, bounds the note.

  Both derive `proposal_key` from token id + idempotency key, insert the approval via
  `createApproval`, write an activity log (`propose manual message send` /
  `propose touchpoint note`) and return the result; replays return the stored result.

- `applyAgentActionDecisionInTransaction(approval, decisionContext, db)` — only called for
  `approval_type='agent_action'` with decision `approved`; hard-deny
  `requested_by_profile_id === decisionContext.actor.profileId`; re-parse the payload per action,
  re-check the target state and the approver's capability, then call the supervised command in the
  decision transaction. `record_manual_message_sent` re-checks the approver's row scope by
  delegating to `recordManualMessageSentCommand`; `propose_touchpoint_note` re-checks
  `engagements.create` on the client and inserts the touchpoint as the approver
  (`logged_by = approver`). Activity logs carry ids/outcome only.

## Security controls

| Risk                 | Control                                                                                                                                                                                                                                                                                                                      |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Silent write         | Agents only create `pending` approvals; the tool result says `pending_approval`; no command path writes the target directly                                                                                                                                                                                                  |
| Privilege escalation | Proposal creation requires the action's capability on its target (`approvals.view` for a message send, `engagements.create` on the client for a touchpoint note); execution re-checks with the **approver's** context inside `decideApprovalCommand` (the same path humans use)                                              |
| Self-approval        | `requested_by_profile_id` is server-recorded; decision blocked when approver is the proposer (also hide the action in the UI); no override in v1                                                                                                                                                                             |
| Double apply         | decision receipt (`approval.decision`) + target command receipt (`message.manual_send`) + CAS on handoff for the message variant; one open proposal per `proposal_key`; the touchpoint variant is insert-only, so a retried decision cannot mutate an existing touchpoint                                                    |
| Stale/false target   | Both proposal creation and execution require the target to be in the expected state (message: `approved` + `awaiting_manual_send`; touchpoint: the client row still exists and is locked for the transaction); any state change since proposal makes execution fail closed (reviewer sees the error, proposal stays pending) |
| Prompt-injected text | The message `reference` is bounded 3..255 and the touchpoint `note` 1..2000; both are stored in `context_data`, rendered as text, and never used to build SQL or HTML                                                                                                                                                        |
| Touchpoint scope     | `touchpoints` is client-scoped (`touchpoints.client_id`), so the proposal, the capability gate and the insert all name the same `client_id`. There is no account-to-client resolution to guess at: the client must exist, and the caller and the approver each need `engagements.create` on that client                      |
| PII                  | `context_data` contains the action, ids, token name and — for the touchpoint variant only — the note the reviewer must read before it becomes a CRM record; no contacts or unrelated drafts                                                                                                                                  |
| Token scope          | write tools require the token's `write` scope; tokens default read-only; UI offers "read-only" vs "read + propose writes"; protocol instructions updated                                                                                                                                                                     |
| Stranded proposal    | assigned to the proposer's manager when known; admins see all; managers can claim through the standard queue                                                                                                                                                                                                                 |
| Recovery/escalation  | recovery only touches approvals with `agent_run_id` (proposals have none); executor runs only on `approved`, so rejected/escalated proposals never execute                                                                                                                                                                   |

## UI

- `/approvals` gains the `agent_action` type/filter/label and a plain-language "Proposed action"
  description. Detail renders the proposal's own fields: the action label from
  `AGENT_ACTION_LABELS`, target approval and reference for the message variant, client id and the
  proposed note for the touchpoint variant, plus the proposer. Raw `context_data` JSON is never
  dumped. The "Proposed action" consequence sentence is chosen per action
  (`AGENT_ACTION_PROPOSED_ACTION` in `src/lib/approval-types.ts`), and the action button text stays
  "Approve"/"Reject" (approving executes the recorded action).
- Account → Agent connector: token creation gains scope choice; the one-time reveal and list show
  "Read-only" vs "Read + propose writes" and explain that writes are proposals requiring approval.

## Operations

- Apply migration 030 out-of-band before deploying (same gate as 029); the touchpoint action needs
  no migration.
- Runbook queries: open proposals per token, proposals pending > SLA, execution failures
  (decision rolled back — reviewer retries after fixing the target), audit via `activity_logs`
  (`propose *` for the proposal, `applied proposed *` for the approved effect, plus the touchpoint
  repository's own `logged touchpoint (note)` row).
- Rollback: revoke write-scoped tokens (SQL in `mcp-connector.md`); proposals stop at creation
  because the MCP tools require the write scope.

## Tests

- Unit: proposal validation/allowlist per action, note/reference/occurred-at bounds, the
  `engagements.create` on the client vs `approvals.view` split, self-approval denial, per-action
  payload parsing (malformed/unknown rejected), execution inserting exactly one touchpoint under
  the approver with one audit row, rejected proposals never executing, read-scope vs write-scope
  tool gating, `list_my_proposals` profile filtering, token scope issuance.
- DB-gated integration: propose → approval pending → non-proposer approves → execution recorded
  on the target + activity log for both actions; replay returns the same approval; proposer cannot
  approve own proposal; rejected proposal never executes; target changed after proposal → execution
  fails, decision rolled back; escalation/recovery does not execute; a read-only profile cannot
  propose a touchpoint note.
- UI: approvals filter/detail/decision rendering for both `agent_action` variants; token scope
  selector and reveal copy.
- Contract: migration 030 registered (migration paths, tables/columns/constraints/indexes) and
  schema contract tests updated.

## Known limitations (v1.5)

- **Two actions only.** `record_manual_message_sent` and `propose_touchpoint_note` are the entire
  allowlist; a new action must map to an existing supervised command and be added to
  `AGENT_ACTION_TYPES` plus the executor allowlist. The proposal row is not a generic script
  runner and `context_data` is never executed.
- **Touchpoint targets are client ids.** `touchpoints` is client-scoped (`touchpoints.client_id`), so
  the proposal names a client directly; the client must exist and be readable under the caller's
  authorization, and the approver needs `engagements.create` on it. There is no account-native
  touchpoint: an account can own zero, one or many client workspaces and none of that is a
  touchpoint target. `success_touchpoints` (account-scoped success notes) is a separate surface.
- **Touchpoint type is fixed.** The action always inserts `type = 'note'` with a neutral sentiment;
  the agent cannot choose an engagement, contact or sentiment, and it cannot update or delete an
  existing touchpoint.
- **Manager row scope.** A manager can propose or decide only where the normal
  `approvals.view`/`approvals.decide` row scope allows it; an unassigned target message draft may
  require an admin. There is deliberately no override in v1.
- **Assignment.** Proposals are assigned to the proposer's active manager when one exists,
  otherwise left unassigned (admins see them; managers rely on the standard claim flow). There is
  no proposal-specific escalation or SLA writer yet (roadmap B1).
- **Execution retries are manual.** A failed execution rolls the decision back, leaving the
  proposal pending; the reviewer retries after fixing the target. No retry queue or partial
  execution state exists.
- **Notifications.** The existing approver roster is notified, which can include the proposer;
  self-decision is blocked server-side and the UI hides the affordances.
- **Client polling.** `list_my_proposals` reports status; there is no webhook/streaming
  notification for the agent. `superseded` proposals are omitted from the tool by design.
- **Trace prerequisite.** MCP calls are audited in `mcp_tool_calls`; the roadmap's unified
  `agent_tool_calls` writer (B1) is still open, so n8n/agent runs are not yet joined to tool calls.

## Next actions (after this slice)

1. `propose_agent_dispatch` — `agents.run` + policy/webhook re-check at execution.
2. `propose_approval_decision` — only with an explicit requester≠decider rule and a second
   approver class; never expose the existing decide command directly.
