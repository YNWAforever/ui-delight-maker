import { nativeCutover } from "@/lib/native-cutover";
import {
  AGENT_ACTION_IDEMPOTENCY_KEY_MAX_LENGTH,
  AGENT_ACTION_IDEMPOTENCY_KEY_MIN_LENGTH,
  AGENT_ACTION_NOTE_MAX_LENGTH,
  AGENT_ACTION_NOTE_MIN_LENGTH,
  AGENT_ACTION_PENDING_MESSAGE,
  AGENT_ACTION_REFERENCE_MAX_LENGTH,
  AGENT_ACTION_REFERENCE_MIN_LENGTH,
  AGENT_ACTION_TOKEN_NAME_MAX_LENGTH,
  GOVERNED_REPLY_WORKFLOW_TYPE,
  isAgentActionType,
  normalizeAgentActionOccurredAt,
  type AgentActionProposalInput,
  type AgentActionProposalResult,
} from "@/lib/agent-actions";
import { AdminError } from "@/lib/admin/errors";
import type { HumanApproval } from "@/lib/types";
import {
  requireCapability,
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { transaction, type Queryable } from "@/server/db/neon.server";
import { createActivityLog } from "@/server/repositories/activity-logs";
import { createApproval } from "@/server/repositories/approvals";
import {
  findOpenAgentActionProposalByKey,
  isApprovalUuid,
  isUniqueViolation,
  loadLeadDispatchTargetForUpdate,
  loadMessageSendTargetForUpdate,
  loadTouchpointClientTargetForUpdate,
  type TouchpointClientTargetFailure,
} from "@/server/repositories/agent-action-proposals";
import { isGovernedReplyEnabled } from "@/server/workflows/governed-reply-config.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";

/** Longest entity name / text quote kept in the queue summary; the full value is in the payload. */
const SUMMARY_NAME_MAX_LENGTH = 80;
const SUMMARY_NOTE_MAX_LENGTH = 140;

/** The verified credential evidence, common to every action. */
type ValidatedProposalEvidence = {
  idempotencyKey: string;
  tokenId: string;
  tokenName: string;
};

type ValidatedMessageSendProposal = ValidatedProposalEvidence & {
  action: "record_manual_message_sent";
  targetApprovalId: string;
  reference: string;
};

type ValidatedTouchpointNoteProposal = ValidatedProposalEvidence & {
  action: "propose_touchpoint_note";
  clientId: string;
  note: string;
  occurredAt: string;
};

type ValidatedAgentDispatchProposal = ValidatedProposalEvidence & {
  action: "propose_agent_dispatch";
  leadId: string;
  workflowType: typeof GOVERNED_REPLY_WORKFLOW_TYPE;
};

type ValidatedProposal =
  | ValidatedMessageSendProposal
  | ValidatedTouchpointNoteProposal
  | ValidatedAgentDispatchProposal;

/**
 * Input validation is deliberately here, not only at the MCP schema: the command is the
 * authorization boundary and a future BFF caller must not be able to skip it. The token id and
 * name are evidence of the credential that proposed, never an identity claim — the proposer is
 * `context.actor.profileId`, derived from the resolved token.
 */
function validateProposalEvidence(input: AgentActionProposalInput): ValidatedProposalEvidence {
  const idempotencyKey = input.idempotencyKey.trim();
  if (
    idempotencyKey.length < AGENT_ACTION_IDEMPOTENCY_KEY_MIN_LENGTH ||
    idempotencyKey.length > AGENT_ACTION_IDEMPOTENCY_KEY_MAX_LENGTH
  ) {
    throw new AdminError("VALIDATION_FAILED", "Invalid idempotency key");
  }
  const tokenId = input.tokenId.trim();
  if (!isApprovalUuid(tokenId)) {
    throw new AdminError("VALIDATION_FAILED", "The proposing token is unavailable");
  }
  const tokenName = input.tokenName.trim();
  if (tokenName.length < 1 || tokenName.length > AGENT_ACTION_TOKEN_NAME_MAX_LENGTH) {
    throw new AdminError("VALIDATION_FAILED", "The proposing token name is unavailable");
  }
  return { idempotencyKey, tokenId, tokenName };
}

function validateProposalInput(input: AgentActionProposalInput): ValidatedProposal {
  if (!isAgentActionType(input.action)) {
    throw new AdminError("VALIDATION_FAILED", "Unsupported agent action");
  }
  const evidence = validateProposalEvidence(input);

  switch (input.action) {
    case "record_manual_message_sent": {
      const targetApprovalId = input.targetApprovalId.trim();
      if (!isApprovalUuid(targetApprovalId)) {
        throw new AdminError("VALIDATION_FAILED", "A valid target approval is required");
      }
      const reference = input.reference.trim();
      if (
        reference.length < AGENT_ACTION_REFERENCE_MIN_LENGTH ||
        reference.length > AGENT_ACTION_REFERENCE_MAX_LENGTH
      ) {
        throw new AdminError("VALIDATION_FAILED", "A manual send reference is required");
      }
      return { action: input.action, targetApprovalId, reference, ...evidence };
    }
    case "propose_touchpoint_note": {
      const clientId = input.clientId.trim();
      if (!isApprovalUuid(clientId)) {
        throw new AdminError("VALIDATION_FAILED", "A valid client is required");
      }
      const note = input.note.trim();
      if (
        note.length < AGENT_ACTION_NOTE_MIN_LENGTH ||
        note.length > AGENT_ACTION_NOTE_MAX_LENGTH
      ) {
        throw new AdminError("VALIDATION_FAILED", "A touchpoint note is required");
      }
      const occurredAt = normalizeAgentActionOccurredAt(input.occurredAt);
      if (!occurredAt) {
        throw new AdminError("VALIDATION_FAILED", "A valid occurred-at date is required");
      }
      return { action: input.action, clientId, note, occurredAt, ...evidence };
    }
    case "propose_agent_dispatch": {
      const leadId = input.leadId.trim();
      if (!isApprovalUuid(leadId)) {
        throw new AdminError("VALIDATION_FAILED", "A valid lead is required");
      }
      // The action is single-workflow by construction: anything else is a bad caller, not a
      // request to dispatch a different agent.
      if (input.workflowType !== GOVERNED_REPLY_WORKFLOW_TYPE) {
        throw new AdminError("VALIDATION_FAILED", "Unsupported governed workflow");
      }
      return {
        action: input.action,
        leadId,
        workflowType: GOVERNED_REPLY_WORKFLOW_TYPE,
        ...evidence,
      };
    }
  }
}

function proposalResult(
  approval: HumanApproval,
  targetApprovalId: string | null,
): AgentActionProposalResult {
  return {
    status: "pending_approval",
    approvalId: approval.id,
    targetApprovalId,
    requiresApproval: true,
    message: AGENT_ACTION_PENDING_MESSAGE,
  };
}

/** Trims display text to a queue-sized quote; the full value stays in the payload. */
function summarizeText(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized;
}

/** The proposer's manager, when that profile exists and is active; otherwise the queue pool. */
async function assignedManagerProfileId(db: Queryable, profileId: string): Promise<string | null> {
  const row = (
    await db.query<{ manager_profile_id: string }>(
      `select p.manager_profile_id
       from profiles p
       join profiles manager
         on manager.id=p.manager_profile_id and manager.status='active'
       where p.id=$1`,
      [profileId],
    )
  ).rows[0];
  return row?.manager_profile_id ?? null;
}

type InsertOutcome = { approval: HumanApproval; replayedOpenProposal: boolean };

/**
 * Insert the proposal, collapsing a concurrent duplicate to the existing open row.
 *
 * The unique index only covers open proposals, so a 23505 here means another transaction won
 * the same `proposal_key`. The transaction is already aborted at that point, hence the
 * savepoint: roll back to it and return the winner instead of surfacing a 500 to the agent.
 */
async function insertProposalOrReturnOpen(
  db: Queryable,
  input: {
    actorProfileId: string;
    contextData: Record<string, unknown>;
    contextSummary: string;
    proposalKey: string;
  },
): Promise<InsertOutcome> {
  const assignedTo = await assignedManagerProfileId(db, input.actorProfileId);
  await db.query("savepoint agent_action_proposal_insert");
  try {
    const approval = await createApproval(
      {
        approval_type: "agent_action",
        requested_by: input.actorProfileId,
        requested_by_profile_id: input.actorProfileId,
        assigned_to: assignedTo,
        context_data: input.contextData,
        context_summary: input.contextSummary,
      },
      db,
    );
    await db.query("release savepoint agent_action_proposal_insert");
    return { approval, replayedOpenProposal: false };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    await db.query("rollback to savepoint agent_action_proposal_insert");
    const open = await findOpenAgentActionProposalByKey(db, input.proposalKey);
    if (!open) {
      throw new AdminError("CONFLICT", "The proposal conflicted with another request; retry");
    }
    return { approval: open, replayedOpenProposal: true };
  }
}

/** The reason a touchpoint proposal cannot target a client, as an MCP-safe command error. */
function touchpointClientTargetError(lookup: TouchpointClientTargetFailure): AdminError {
  switch (lookup.kind) {
    case "client_invalid":
      return new AdminError("VALIDATION_FAILED", "A valid client is required");
    case "client_missing":
      return new AdminError("VALIDATION_FAILED", "The client does not exist");
  }
}

/**
 * `record_manual_message_sent`: unchanged from the first slice.
 *
 * The proposal is allowed only where the token owner may already see the target; deciding
 * still requires approvals.decide at the target row (the executor re-reads it as a human).
 */
async function proposeManualMessageSend(
  context: RequestAuthorization,
  db: Queryable,
  validated: ValidatedMessageSendProposal,
): Promise<{ result: AgentActionProposalResult }> {
  await requireCapability(
    "approvals.view",
    { resourceType: "human_approval", resourceId: validated.targetApprovalId },
    context,
  );

  const target = await loadMessageSendTargetForUpdate(db, validated.targetApprovalId);
  if (
    !target ||
    target.approval.approval_type !== "message_send" ||
    target.approval.status !== "approved" ||
    !target.handoff ||
    target.handoff.handoff_status !== "awaiting_manual_send"
  ) {
    throw new AdminError("CONFLICT", "The target message handoff is not awaiting a manual send");
  }

  const proposalKey = `${validated.tokenId}:${validated.idempotencyKey}`;
  const insertion = await insertProposalOrReturnOpen(db, {
    actorProfileId: context.actor.profileId,
    proposalKey,
    contextData: {
      action: validated.action,
      target_approval_id: validated.targetApprovalId,
      reference: validated.reference,
      proposal_key: proposalKey,
      proposed_by_profile_id: context.actor.profileId,
      proposed_by_token_id: validated.tokenId,
      token_name: validated.tokenName,
    },
    contextSummary:
      `Record the manual send reference proposed by MCP token "${validated.tokenName}" ` +
      "for an approved message draft",
  });

  if (!insertion.replayedOpenProposal) {
    await createActivityLog(
      {
        actor_type: "agent",
        actor_id: validated.tokenId,
        actor_name: validated.tokenName,
        action: "propose manual message send",
        object_type: "approval",
        object_id: insertion.approval.id,
        diff_data: {
          approval_id: insertion.approval.id,
          target_approval_id: validated.targetApprovalId,
          action: validated.action,
          reference: validated.reference,
          proposal_key: proposalKey,
        },
      },
      db,
    );
  }

  // The target moves into the executor branch on approval, never here.
  return { result: proposalResult(insertion.approval, validated.targetApprovalId) };
}

/**
 * `propose_touchpoint_note`: a reviewer decides whether a new touchpoint is logged.
 *
 * The capability is `engagements.create` on the client, exactly the gate the UI's touchpoint
 * logger applies in `createTouchpoint` (src/server-functions/touchpoints.ts): `touchpoints` is
 * client-scoped (`touchpoints.client_id`), so the client is the target and no account stands in
 * between. The client row must still exist and be locked for the rest of the transaction, so the
 * proposal cannot point at a client deleted before the reviewer decides. Nothing is written here:
 * the insert happens only on approval.
 */
async function proposeTouchpointNote(
  context: RequestAuthorization,
  db: Queryable,
  validated: ValidatedTouchpointNoteProposal,
): Promise<{ result: AgentActionProposalResult }> {
  await requireCapability(
    "engagements.create",
    { resourceType: "client", resourceId: validated.clientId },
    context,
  );

  const lookup = await loadTouchpointClientTargetForUpdate(db, validated.clientId);
  if (lookup.kind !== "ready") throw touchpointClientTargetError(lookup);

  const proposalKey = `${validated.tokenId}:${validated.idempotencyKey}`;
  const insertion = await insertProposalOrReturnOpen(db, {
    actorProfileId: context.actor.profileId,
    proposalKey,
    contextData: {
      action: validated.action,
      client_id: lookup.target.clientId,
      note: validated.note,
      occurred_at: validated.occurredAt,
      proposal_key: proposalKey,
      proposed_by_profile_id: context.actor.profileId,
      proposed_by_token_id: validated.tokenId,
      token_name: validated.tokenName,
    },
    contextSummary:
      `Log a touchpoint note on client "${summarizeText(lookup.target.clientName, SUMMARY_NAME_MAX_LENGTH)}" ` +
      `proposed by MCP token "${validated.tokenName}": ` +
      `"${summarizeText(validated.note, SUMMARY_NOTE_MAX_LENGTH)}"`,
  });

  if (!insertion.replayedOpenProposal) {
    await createActivityLog(
      {
        actor_type: "agent",
        actor_id: validated.tokenId,
        actor_name: validated.tokenName,
        action: "propose touchpoint note",
        object_type: "approval",
        object_id: insertion.approval.id,
        diff_data: {
          approval_id: insertion.approval.id,
          client_id: lookup.target.clientId,
          action: validated.action,
          occurred_at: validated.occurredAt,
          proposal_key: proposalKey,
        },
      },
      db,
    );
  }

  return { result: proposalResult(insertion.approval, null) };
}

/**
 * `propose_agent_dispatch`: a different authorised person decides whether the governed
 * `draft_reply` run may be dispatched for this lead.
 *
 * Creation is gated by the shared governed-reply switch and by the same `agents.run` capability
 * the UI's reply-draft trigger applies (`requireCapability("agents.run", {resourceType:"lead"})`),
 * so lead ownership follows the existing agents.run ownership policy and nothing here invents a
 * second one. The lead row is re-read and locked so a deleted lead cannot be proposed. Nothing is
 * dispatched in this command: the run starts only when a person approves, inside the decision
 * transaction.
 */
async function proposeAgentDispatch(
  context: RequestAuthorization,
  db: Queryable,
  validated: ValidatedAgentDispatchProposal,
): Promise<{ result: AgentActionProposalResult }> {
  if (!isGovernedReplyEnabled()) {
    throw new AdminError("FORBIDDEN", "Governed reply dispatch is not enabled");
  }

  // The owner is read under the same row lock the proposal is built on. Authorizing against an
  // unlocked lookup would let a lead reassigned in between be proposed by its previous owner;
  // `requireResolvedCapability` evaluates the policy with this locked owner and spends no second
  // ownership query. The lock is released with the transaction when anything below throws.
  const lookup = await loadLeadDispatchTargetForUpdate(db, validated.leadId);
  if (nativeCutover()) {
    if (lookup.kind !== "ready" || lookup.target.assignedToProfileId !== context.actor.profileId)
      throw new AdminError("FORBIDDEN", "Use a lead you own for this request");
    requireResolvedCapability(context, "leads.view", {
      resourceType: "lead",
      resourceId: validated.leadId,
      ownerProfileId: context.actor.profileId,
    });
  }
  if (lookup.kind !== "ready") {
    throw new AdminError("VALIDATION_FAILED", "The lead does not exist");
  }
  requireResolvedCapability(
    context,
    "agents.run",
    lookup.target.assignedToProfileId
      ? {
          resourceType: "lead",
          resourceId: lookup.target.leadId,
          ownerProfileId: lookup.target.assignedToProfileId,
        }
      : { resourceType: "lead", resourceId: lookup.target.leadId },
  );

  const proposalKey = `${validated.tokenId}:${validated.idempotencyKey}`;
  const insertion = await insertProposalOrReturnOpen(db, {
    actorProfileId: context.actor.profileId,
    proposalKey,
    contextData: {
      action: validated.action,
      lead_id: lookup.target.leadId,
      ...(nativeCutover()
        ? {
            lead_owner_id: lookup.target.assignedToProfileId,
            lead_version: (
              await db.query<{ version: string }>(
                "select row_version::text as version from leads where id=$1",
                [lookup.target.leadId],
              )
            ).rows[0].version,
          }
        : {}),
      workflow_type: validated.workflowType,
      proposal_key: proposalKey,
      proposed_by_profile_id: context.actor.profileId,
      proposed_by_token_id: validated.tokenId,
      token_name: validated.tokenName,
    },
    contextSummary:
      `Dispatch the draft_reply agent for lead "${summarizeText(lookup.target.companyName, SUMMARY_NAME_MAX_LENGTH)}" ` +
      `proposed by MCP token "${validated.tokenName}"`,
  });

  if (!insertion.replayedOpenProposal) {
    await createActivityLog(
      {
        actor_type: "agent",
        actor_id: validated.tokenId,
        actor_name: validated.tokenName,
        action: "propose agent dispatch",
        object_type: "approval",
        object_id: insertion.approval.id,
        diff_data: {
          approval_id: insertion.approval.id,
          lead_id: lookup.target.leadId,
          workflow_type: validated.workflowType,
          action: validated.action,
          proposal_key: proposalKey,
        },
      },
      db,
    );
  }

  return { result: proposalResult(insertion.approval, null) };
}

/** The action-specific fields a replayed receipt must match, so two intents never share a key. */
function proposalReceiptPayload(validated: ValidatedProposal): Record<string, unknown> {
  switch (validated.action) {
    case "record_manual_message_sent":
      return {
        action: validated.action,
        targetApprovalId: validated.targetApprovalId,
        reference: validated.reference,
        tokenId: validated.tokenId,
      };
    case "propose_touchpoint_note":
      return {
        action: validated.action,
        clientId: validated.clientId,
        note: validated.note,
        occurredAt: validated.occurredAt,
        tokenId: validated.tokenId,
      };
    case "propose_agent_dispatch":
      return {
        action: validated.action,
        leadId: validated.leadId,
        workflowType: validated.workflowType,
        tokenId: validated.tokenId,
      };
  }
}
/**
 * Create a pending human approval for one supervised agent action (docs/ai/mcp-write-proposals.md).
 *
 * One transaction: receipt, capability re-check, target validation, approval insert, audit. The
 * agent never writes the target; only a person with `approvals.decide` can, through the normal
 * decision command, which executes the action inside its own transaction. Each action is a
 * separate branch with its own capabilities, target shape and receipt payload — `context_data`
 * is data, and no branch executes anything.
 */
export async function proposeAgentActionCommand(
  context: RequestAuthorization,
  input: AgentActionProposalInput,
): Promise<AgentActionProposalResult> {
  const validated = validateProposalInput(input);

  return transaction(async (db) => {
    const claim = await claimCommandReceipt<AgentActionProposalResult>(db, {
      scope: "agent.proposal",
      actorId: context.actor.profileId,
      idempotencyKey: validated.idempotencyKey,
      payload: proposalReceiptPayload(validated),
    });
    if (claim.kind === "replay") return claim.result;

    const { result } =
      validated.action === "record_manual_message_sent"
        ? await proposeManualMessageSend(context, db, validated)
        : validated.action === "propose_touchpoint_note"
          ? await proposeTouchpointNote(context, db, validated)
          : await proposeAgentDispatch(context, db, validated);

    await completeCommandReceipt(db, claim.id, result);
    return result;
  });
}
