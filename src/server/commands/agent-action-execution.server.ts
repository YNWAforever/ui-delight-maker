import { AdminError } from "@/lib/admin/errors";
import type { HumanApproval } from "@/lib/types";
import { requireCapability, type RequestAuthorization } from "@/server/auth/authorization.server";
import type { Queryable } from "@/server/db/neon.server";
import { createActivityLog } from "@/server/repositories/activity-logs";
import {
  loadMessageSendTargetForUpdate,
  loadTouchpointClientTargetForUpdate,
  parseAgentActionProposalPayload,
  type ProposeTouchpointNotePayload,
  type RecordManualMessageSentPayload,
} from "@/server/repositories/agent-action-proposals";
import { createTouchpoint } from "@/server/repositories/touchpoints";
import { recordManualMessageSentCommand } from "./message-handoff.server";
import { queueGovernedReply } from "@/server/workflows/governed-reply-dispatch.server";

/**
 * Execute an approved agent action, inside the approval decision's own transaction.
 *
 * Called by `decideApprovalCommand` after `decideApprovalInTransaction` and only for an approved
 * `agent_action`. Everything here re-validates rather than trusting the proposal: the proposer is
 * re-read from the row, the action must be one the payload parser recognises, and each action
 * re-checks its own target and the *approver's* capability. Any mismatch throws, which rolls the
 * whole decision back — the proposal stays pending and the reviewer sees the error, so an
 * approval can never half-apply.
 */
export async function applyAgentActionDecisionInTransaction(
  approval: HumanApproval,
  decisionContext: RequestAuthorization,
  db: Queryable,
): Promise<void> {
  if (approval.approval_type !== "agent_action" || approval.status !== "approved") return;

  const proposerProfileId = approval.requested_by_profile_id ?? null;
  if (!proposerProfileId) {
    throw new AdminError("CONFLICT", "The proposal has no recorded proposer");
  }
  // No override in v1: the person named as proposer can never execute their own proposal.
  if (proposerProfileId === decisionContext.actor.profileId) {
    throw new AdminError("FORBIDDEN", "A proposal cannot be approved by its proposer");
  }

  const payload = parseAgentActionProposalPayload(approval.context_data);
  if (!payload || payload.proposedByProfileId !== proposerProfileId) {
    throw new AdminError("CONFLICT", "The proposal payload is unavailable");
  }

  switch (payload.action) {
    case "record_manual_message_sent":
      return applyProposedManualMessageSend(payload, approval, decisionContext, db);
    case "propose_touchpoint_note":
      return applyProposedTouchpointNote(payload, approval, decisionContext, db);
    case "propose_agent_dispatch":
      return queueGovernedReply(db, decisionContext, approval.id, payload.leadId);
  }
}

/**
 * `record_manual_message_sent`: hand the send reference to the supervised command that owns the
 * receipt key, capability check and handoff CAS.
 */
async function applyProposedManualMessageSend(
  payload: RecordManualMessageSentPayload,
  approval: HumanApproval,
  decisionContext: RequestAuthorization,
  db: Queryable,
): Promise<void> {
  // Fail closed on any target drift since the proposal was created: another decision, a renewed
  // approval, or an already recorded send all make the proposal stale.
  const target = await loadMessageSendTargetForUpdate(db, payload.targetApprovalId);
  if (
    !target ||
    target.approval.approval_type !== "message_send" ||
    target.approval.status !== "approved" ||
    !target.handoff ||
    target.handoff.handoff_status !== "awaiting_manual_send"
  ) {
    throw new AdminError("CONFLICT", "The proposal target changed before the decision");
  }

  // The existing supervised command, under the *approver's* authorization and in this same
  // transaction. It owns the receipt key, capability check, handoff CAS and its own audit row.
  await recordManualMessageSentCommand(
    decisionContext,
    {
      approvalId: payload.targetApprovalId,
      reference: payload.reference,
      idempotencyKey: `agent_action:${approval.id}`,
    },
    db,
  );

  // Execution evidence, ids and outcome only — the reference already lives in the target
  // command's activity log and a terminal approval row cannot be updated to carry it.
  await createActivityLog(
    {
      actor_type: "user",
      actor_id: decisionContext.actor.profileId,
      action: "applied proposed manual message send",
      object_type: "approval",
      object_id: approval.id,
      diff_data: {
        proposal_id: approval.id,
        target_approval_id: payload.targetApprovalId,
        action: payload.action,
        outcome: "manual_send_recorded",
      },
    },
    db,
  );
}

/**
 * `propose_touchpoint_note`: insert exactly one new client touchpoint, as the approver.
 *
 * The approver's `engagements.create` on the client is the gate the UI applies in
 * `createTouchpoint` (src/server-functions/touchpoints.ts); `touchpoints` is client-scoped, so the
 * client named by the proposal is the same id the insert uses and no account is resolved in
 * between. The client row is re-loaded for update: if it disappeared since the proposal was made,
 * the decision fails closed. The insert goes through the shared repository inside this
 * transaction. Nothing here updates or deletes a touchpoint: the action is insert-only, so
 * re-deciding an approval can only ever add rows the reviewer saw.
 */
async function applyProposedTouchpointNote(
  payload: ProposeTouchpointNotePayload,
  approval: HumanApproval,
  decisionContext: RequestAuthorization,
  db: Queryable,
): Promise<void> {
  await requireCapability(
    "engagements.create",
    { resourceType: "client", resourceId: payload.clientId },
    decisionContext,
  );

  // Fail closed when the client the reviewer authorised changed since the proposal was made.
  const lookup = await loadTouchpointClientTargetForUpdate(db, payload.clientId);
  if (lookup.kind !== "ready") {
    throw new AdminError("CONFLICT", "The proposal target changed before the decision");
  }

  const touchpoint = await createTouchpoint(
    {
      client_id: lookup.target.clientId,
      type: "note",
      notes: payload.note,
      occurred_at: payload.occurredAt,
      logged_by: decisionContext.actor.profileId,
    },
    db,
  );

  // Execution evidence: the proposal, the client the reviewer authorised, the outcome and the
  // inserted row. The note itself lives on the touchpoint and in the proposal payload.
  await createActivityLog(
    {
      actor_type: "user",
      actor_id: decisionContext.actor.profileId,
      action: "applied proposed touchpoint note",
      object_type: "approval",
      object_id: approval.id,
      diff_data: {
        proposal_id: approval.id,
        client_id: lookup.target.clientId,
        action: payload.action,
        outcome: "touchpoint_logged",
        touchpoint_id: touchpoint.id,
      },
    },
    db,
  );
}
