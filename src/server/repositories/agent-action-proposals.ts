import type { AgentActionProposalSummary } from "@/lib/agent-actions";
import {
  AGENT_ACTION_NOTE_MAX_LENGTH,
  AGENT_ACTION_REFERENCE_MAX_LENGTH,
  AGENT_ACTION_REFERENCE_MIN_LENGTH,
  isAgentActionType,
  normalizeAgentActionOccurredAt,
} from "@/lib/agent-actions";
import { AdminError } from "@/lib/admin/errors";
import type { ApprovalStatus, HumanApproval } from "@/lib/types";
import type { MessageHandoff } from "@/server/commands/message-handoff.server";
import { query, type Queryable } from "@/server/db/neon.server";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROPOSAL_STATUSES: readonly ApprovalStatus[] = [
  "pending",
  "approved",
  "rejected",
  "escalated",
  "superseded",
];

export function isApprovalUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/**
 * The persisted proposal payload, one variant per allowlisted action.
 *
 * `context_data` is the only store for a proposal's action and its target; it is read back at
 * decision time and re-validated there (fail closed on any drift). Keys are snake_case because
 * `context_data` is exposed to the existing approval surfaces untouched. A payload that does not
 * match one of these variants exactly is unavailable — never coerced into a guessed action.
 */
type AgentActionProposalPayloadBase = {
  proposalKey: string;
  proposedByProfileId: string;
  proposedByTokenId: string;
  tokenName: string;
};

export type RecordManualMessageSentPayload = AgentActionProposalPayloadBase & {
  action: "record_manual_message_sent";
  targetApprovalId: string;
  reference: string;
};

export type ProposeTouchpointNotePayload = AgentActionProposalPayloadBase & {
  action: "propose_touchpoint_note";
  accountId: string;
  note: string;
  occurredAt: string;
};

export type AgentActionProposalPayload =
  | RecordManualMessageSentPayload
  | ProposeTouchpointNotePayload;

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseProposalPayloadBase(
  payload: Record<string, unknown>,
): AgentActionProposalPayloadBase | null {
  const proposalKey = nonEmptyString(payload.proposal_key);
  const proposedByProfileId = nonEmptyString(payload.proposed_by_profile_id);
  const proposedByTokenId = payload.proposed_by_token_id;
  const tokenName = nonEmptyString(payload.token_name);
  if (!proposalKey || !proposedByProfileId || !isApprovalUuid(proposedByTokenId) || !tokenName) {
    return null;
  }
  return { proposalKey, proposedByProfileId, proposedByTokenId, tokenName };
}

/** Strict reader: a malformed payload is an unavailable proposal, never a guessed action. */
export function parseAgentActionProposalPayload(value: unknown): AgentActionProposalPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  const action = payload.action;
  if (!isAgentActionType(action)) return null;
  const base = parseProposalPayloadBase(payload);
  if (!base) return null;

  switch (action) {
    case "record_manual_message_sent": {
      const targetApprovalId = payload.target_approval_id;
      const reference = nonEmptyString(payload.reference);
      if (
        !isApprovalUuid(targetApprovalId) ||
        !reference ||
        reference.length < AGENT_ACTION_REFERENCE_MIN_LENGTH ||
        reference.length > AGENT_ACTION_REFERENCE_MAX_LENGTH
      ) {
        return null;
      }
      return { action, targetApprovalId, reference, ...base };
    }
    case "propose_touchpoint_note": {
      const accountId = payload.account_id;
      const note = nonEmptyString(payload.note);
      const occurredAt = normalizeAgentActionOccurredAt(payload.occurred_at);
      if (
        !isApprovalUuid(accountId) ||
        !note ||
        note.length > AGENT_ACTION_NOTE_MAX_LENGTH ||
        !occurredAt
      ) {
        return null;
      }
      return { action, accountId, note, occurredAt, ...base };
    }
  }
}

export function agentActionProposalSummary(
  approval: HumanApproval,
): AgentActionProposalSummary | null {
  const payload = parseAgentActionProposalPayload(approval.context_data);
  if (!payload) return null;
  const isTouchpointNote = payload.action === "propose_touchpoint_note";
  return {
    id: approval.id,
    action: payload.action,
    targetApprovalId: isTouchpointNote ? null : payload.targetApprovalId,
    accountId: isTouchpointNote ? payload.accountId : null,
    note: isTouchpointNote ? payload.note : null,
    status: approval.status,
    createdAt: approval.created_at,
    decidedAt: approval.decided_at,
    reviewerNotes: approval.reviewer_notes,
    summary: approval.context_summary,
  };
}

/**
 * Proposals for the token owner only: the MCP `list_my_proposals` tool is personal, so the
 * profile id is the server-derived proposer id and never a tool argument. Rows whose payload
 * no longer parses are omitted rather than returned with an invented action.
 */
export async function listAgentActionProposalsForProfile(
  profileId: string,
  input: { status?: ApprovalStatus; limit?: number } = {},
): Promise<AgentActionProposalSummary[]> {
  if (!profileId) throw new AdminError("VALIDATION_FAILED", "A proposing profile is required");
  if (input.status !== undefined && !PROPOSAL_STATUSES.includes(input.status)) {
    throw new AdminError("VALIDATION_FAILED", "Invalid proposal status");
  }
  const limit = Math.min(50, Math.max(1, Math.trunc(input.limit ?? 20)));
  const rows = await query<HumanApproval>(
    `select * from human_approvals
     where requested_by_profile_id=$1
       and approval_type='agent_action'
       and ($2::text is null or status=$2)
     order by created_at desc, id desc
     limit $3`,
    [profileId, input.status ?? null, limit],
  );
  return rows.flatMap((row) => {
    const summary = agentActionProposalSummary(row);
    return summary ? [summary] : [];
  });
}

export type MessageSendTarget = {
  approval: HumanApproval;
  handoff: MessageHandoff | null;
};

/**
 * The supervised target of a proposal, locked for the rest of the transaction.
 *
 * A proposal is only meaningful while the target is an approved `message_send` approval whose
 * handoff is still `awaiting_manual_send`; callers must check that themselves so the failure
 * message can say which condition failed. Lock order (approval, then handoff) matches the
 * manual-send command so concurrent proposal/execution paths cannot deadlock.
 */
export async function loadMessageSendTargetForUpdate(
  db: Queryable,
  targetApprovalId: string,
): Promise<MessageSendTarget | null> {
  const approval = (
    await db.query<HumanApproval>("select * from human_approvals where id=$1 for update", [
      targetApprovalId,
    ])
  ).rows[0];
  if (!approval) return null;
  const handoff = (
    await db.query<MessageHandoff>(
      "select * from approval_message_handoffs where approval_id=$1 for update",
      [targetApprovalId],
    )
  ).rows[0];
  return { approval, handoff: handoff ?? null };
}

export type TouchpointTarget = {
  accountId: string;
  accountName: string;
  /**
   * The client-360 record that owns the touchpoint (`touchpoints.client_id`). The MCP surface
   * exposes accounts, while touchpoints hang off the account's single linked client workspace.
   */
  clientId: string;
};

/**
 * Why a target cannot be written. `account_missing` reads as a validation failure (the caller
 * named an account that does not exist); the other two are conflicts with the current state.
 */
export type TouchpointTargetFailure =
  | { kind: "account_missing" }
  | { kind: "client_missing" }
  | { kind: "client_ambiguous" };

export type TouchpointTargetLookup =
  | { kind: "ready"; target: TouchpointTarget }
  | TouchpointTargetFailure;

/**
 * Resolve the insert target of a touchpoint proposal: the account the reviewer authorised plus
 * the one client workspace that owns touchpoints.
 *
 * The account row is share-locked for the rest of the transaction so a concurrent delete cannot
 * turn the check into a dangling insert. Anything other than exactly one linked client is
 * reported instead of guessed — the executor fails closed on it.
 */
export async function loadTouchpointTarget(
  db: Queryable,
  accountId: string,
): Promise<TouchpointTargetLookup> {
  const account = (
    await db.query<{ id: string; name: string }>(
      "select id, name from accounts where id=$1 for share",
      [accountId],
    )
  ).rows[0];
  if (!account) return { kind: "account_missing" };
  const clients = await db.query<{ id: string }>(
    "select id from clients where account_id=$1 order by created_at asc, id asc",
    [accountId],
  );
  if (clients.rows.length === 0) return { kind: "client_missing" };
  if (clients.rows.length > 1) return { kind: "client_ambiguous" };
  return {
    kind: "ready",
    target: { accountId: account.id, accountName: account.name, clientId: clients.rows[0].id },
  };
}

/** The open proposal for one agent intent, used to collapse duplicate concurrent inserts. */
export async function findOpenAgentActionProposalByKey(
  db: Queryable,
  proposalKey: string,
): Promise<HumanApproval | null> {
  const row = (
    await db.query<HumanApproval>(
      `select * from human_approvals
       where approval_type='agent_action'
         and status in ('pending','escalated')
         and context_data->>'proposal_key'=$1
       for update`,
      [proposalKey],
    )
  ).rows[0];
  return row ?? null;
}

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}
