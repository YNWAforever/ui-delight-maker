import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentActionProposalInput,
  ProposeAgentDispatchProposalInput,
  ProposeTouchpointNoteProposalInput,
  RecordManualMessageSentProposalInput,
} from "@/lib/agent-actions";
import { GOVERNED_REPLY_WORKFLOW_TYPE } from "@/lib/agent-actions";
import { AdminError } from "@/lib/admin/errors";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import type { Queryable } from "@/server/db/neon.server";
import type { HumanApproval } from "@/lib/types";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  requireCapability: vi.fn(),
  requireResolvedCapability: vi.fn(),
  isGovernedReplyEnabled: vi.fn(),
  createApproval: vi.fn(),
  createActivityLog: vi.fn(),
  createTouchpoint: vi.fn(),
  claimCommandReceipt: vi.fn(),
  completeCommandReceipt: vi.fn(),
  recordManualMessageSentCommand: vi.fn(),
}));

vi.mock("@/server/db/neon.server", () => ({
  transaction: mocks.transaction,
  query: vi.fn(),
  queryOne: vi.fn(),
}));
vi.mock("@/server/auth/authorization.server", () => ({
  requireCapability: mocks.requireCapability,
  requireResolvedCapability: mocks.requireResolvedCapability,
}));
vi.mock("@/server/workflows/governed-reply-config.server", () => ({
  isGovernedReplyEnabled: mocks.isGovernedReplyEnabled,
}));
vi.mock("@/server/repositories/approvals", () => ({
  createApproval: mocks.createApproval,
}));
vi.mock("@/server/repositories/activity-logs", () => ({
  createActivityLog: mocks.createActivityLog,
}));
vi.mock("@/server/repositories/touchpoints", () => ({
  createTouchpoint: mocks.createTouchpoint,
}));
vi.mock("@/server/commands/receipts.server", () => ({
  claimCommandReceipt: mocks.claimCommandReceipt,
  completeCommandReceipt: mocks.completeCommandReceipt,
}));
vi.mock("@/server/commands/message-handoff.server", () => ({
  recordManualMessageSentCommand: mocks.recordManualMessageSentCommand,
}));

import { proposeAgentActionCommand } from "@/server/commands/agent-action-proposal.server";
import { applyAgentActionDecisionInTransaction } from "@/server/commands/agent-action-execution.server";
import {
  agentActionProposalSummary,
  parseAgentActionProposalPayload,
} from "@/server/repositories/agent-action-proposals";

const tokenId = "11111111-1111-4111-8111-111111111111";
const targetApprovalId = "22222222-2222-4222-8222-222222222222";
const proposalId = "33333333-3333-4333-8333-333333333333";
const leadId = "44444444-4444-4444-8444-444444444444";
const clientId = "55555555-5555-4555-8555-555555555555";
const touchpointId = "66666666-6666-4666-8666-666666666666";
const idempotencyKey = "agent-key-0001";
const noteText = "Called the client about the renewal and confirmed the Q1 dates.";
const occurredAt = "2026-11-12T09:30:00.000Z";
const leadName = "Synthetic Lead";

function context(
  profileId: string,
  role: RequestAuthorization["actor"]["role"] = "sales",
): RequestAuthorization {
  return {
    session: { profile: { id: profileId } } as RequestAuthorization["session"],
    actor: {
      profileId,
      role,
      status: "active",
      managedDepartmentIds: [],
      managedTeamIds: [],
      directReportIds: [],
    },
    overrides: [],
    now: new Date(),
  };
}

const proposer = context("proposer-1");
const approver = context("approver-1", "admin");

function approvalRow(overrides: Partial<HumanApproval> = {}): HumanApproval {
  return {
    id: proposalId,
    agent_run_id: null,
    approval_type: "agent_action",
    requested_by: "proposer-1",
    requested_by_profile_id: "proposer-1",
    assigned_to: null,
    status: "pending",
    row_version: 0,
    superseded_by: null,
    context_data: proposalPayload(),
    context_summary: "Record the manual send reference",
    reviewer_notes: null,
    decided_at: null,
    created_at: "2026-11-12T00:00:00.000Z",
    ...overrides,
  };
}

function proposalPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: "record_manual_message_sent",
    target_approval_id: targetApprovalId,
    reference: "WA-12345",
    proposal_key: `${tokenId}:${idempotencyKey}`,
    proposed_by_profile_id: "proposer-1",
    proposed_by_token_id: tokenId,
    token_name: "Ops token",
    ...overrides,
  };
}

function touchpointPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: "propose_touchpoint_note",
    client_id: clientId,
    note: noteText,
    occurred_at: occurredAt,
    proposal_key: `${tokenId}:${idempotencyKey}`,
    proposed_by_profile_id: "proposer-1",
    proposed_by_token_id: tokenId,
    token_name: "Ops token",
    ...overrides,
  };
}

function touchpointApprovalRow(overrides: Partial<HumanApproval> = {}): HumanApproval {
  return approvalRow({
    context_data: touchpointPayload(),
    context_summary: 'Log a touchpoint note on client "Acme HK"',
    ...overrides,
  });
}

function dispatchPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: "propose_agent_dispatch",
    lead_id: leadId,
    workflow_type: GOVERNED_REPLY_WORKFLOW_TYPE,
    proposal_key: `${tokenId}:${idempotencyKey}`,
    proposed_by_profile_id: "proposer-1",
    proposed_by_token_id: tokenId,
    token_name: "Ops token",
    ...overrides,
  };
}

function dispatchApprovalRow(overrides: Partial<HumanApproval> = {}): HumanApproval {
  return approvalRow({
    context_data: dispatchPayload(),
    context_summary: `Dispatch the draft_reply agent for lead "${leadName}"`,
    ...overrides,
  });
}

function targetApproval(): HumanApproval {
  return {
    ...approvalRow(),
    id: targetApprovalId,
    approval_type: "message_send",
    status: "approved",
    requested_by: "Reply Draft Agent",
    requested_by_profile_id: null,
  };
}

type FakeRows = {
  target?: HumanApproval | null;
  handoff?: { handoff_status: string; sent_reference?: string | null } | null;
  open?: HumanApproval | null;
  client?: { id: string; company_name: string } | null;
  lead?: { id: string; company_name: string; assigned_to: string | null } | null;
};

function fakeDb(rows: FakeRows = {}): Queryable {
  let current = rows;
  const db = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes("from profiles p")) return { rows: [{ manager_profile_id: "manager-1" }] };
      if (sql.includes("from leads where id=$1 for update")) {
        return { rows: current.lead ? [current.lead] : [] };
      }
      if (sql.includes("from clients where id=$1 for update")) {
        return { rows: current.client ? [current.client] : [] };
      }
      if (sql.includes("from human_approvals where id=$1 for update")) {
        return { rows: current.target ? [current.target] : [] };
      }
      if (sql.includes("from approval_message_handoffs")) {
        return { rows: current.handoff ? [current.handoff] : [] };
      }
      if (sql.includes("context_data->>'proposal_key'")) {
        return { rows: current.open ? [current.open] : [] };
      }
      return { rows: [] };
    }),
    setRows(next: FakeRows) {
      current = next;
    },
  };
  return db as unknown as Queryable;
}

function defaultRows(): FakeRows {
  return {
    target: targetApproval(),
    handoff: { handoff_status: "awaiting_manual_send", sent_reference: null },
    open: null,
    client: { id: clientId, company_name: "Acme HK" },
    lead: { id: leadId, company_name: leadName, assigned_to: "proposer-1" },
  };
}

function validInput(
  overrides: Partial<RecordManualMessageSentProposalInput> = {},
): RecordManualMessageSentProposalInput {
  return {
    action: "record_manual_message_sent",
    targetApprovalId,
    reference: "WA-12345",
    idempotencyKey,
    tokenId,
    tokenName: "Ops token",
    ...overrides,
  };
}

function touchpointInput(
  overrides: Partial<ProposeTouchpointNoteProposalInput> = {},
): ProposeTouchpointNoteProposalInput {
  return {
    action: "propose_touchpoint_note",
    clientId,
    note: noteText,
    occurredAt,
    idempotencyKey,
    tokenId,
    tokenName: "Ops token",
    ...overrides,
  };
}

function dispatchInput(
  overrides: Partial<ProposeAgentDispatchProposalInput> = {},
): ProposeAgentDispatchProposalInput {
  return {
    action: "propose_agent_dispatch",
    leadId,
    workflowType: GOVERNED_REPLY_WORKFLOW_TYPE,
    idempotencyKey,
    tokenId,
    tokenName: "Ops token",
    ...overrides,
  };
}

async function expectAdminError(promise: Promise<unknown>, code: string, message?: string) {
  const error = await promise.then(
    () => {
      throw new Error("Expected the command to reject");
    },
    (rejection: unknown) => rejection,
  );
  expect(error).toMatchObject({ name: "AdminError", code });
  if (message) expect((error as Error).message).toBe(message);
}

let db: Queryable;

beforeEach(() => {
  vi.clearAllMocks();
  db = fakeDb(defaultRows());
  mocks.transaction.mockImplementation(async (work: (inner: Queryable) => Promise<unknown>) =>
    work(db),
  );
  mocks.requireCapability.mockResolvedValue({});
  mocks.requireResolvedCapability.mockImplementation(() => undefined);
  mocks.isGovernedReplyEnabled.mockReturnValue(true);
  mocks.claimCommandReceipt.mockResolvedValue({ kind: "new", id: "receipt-1" });
  mocks.createApproval.mockImplementation(
    async (input: {
      requested_by: string | null;
      requested_by_profile_id?: string | null;
      assigned_to?: string | null;
      context_data: unknown;
      context_summary?: string | null;
    }) => ({
      ...approvalRow(),
      requested_by: input.requested_by,
      requested_by_profile_id: input.requested_by_profile_id ?? null,
      assigned_to: input.assigned_to ?? null,
      context_data: input.context_data,
      context_summary: input.context_summary ?? null,
    }),
  );
  mocks.createTouchpoint.mockResolvedValue({
    id: touchpointId,
    client_id: clientId,
    type: "note",
    notes: noteText,
    occurred_at: occurredAt,
    logged_by: "approver-1",
  });
  mocks.recordManualMessageSentCommand.mockResolvedValue({
    approval_id: targetApprovalId,
    handoff_status: "manual_send_recorded",
    sent_reference: "WA-12345",
    recorded_by: "approver-1",
    recorded_at: "2026-11-12T00:00:00.000Z",
  });
});

describe("proposeAgentActionCommand", () => {
  it("records a pending approval with the proposer, manager assignment and audit row", async () => {
    const result = await proposeAgentActionCommand(proposer, validInput());

    expect(result).toEqual({
      status: "pending_approval",
      approvalId: proposalId,
      targetApprovalId,
      requiresApproval: true,
      message: expect.any(String),
    });
    expect(mocks.requireCapability).toHaveBeenCalledWith(
      "approvals.view",
      { resourceType: "human_approval", resourceId: targetApprovalId },
      proposer,
    );
    expect(mocks.createApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        approval_type: "agent_action",
        requested_by: "proposer-1",
        requested_by_profile_id: "proposer-1",
        assigned_to: "manager-1",
        context_data: expect.objectContaining({
          action: "record_manual_message_sent",
          target_approval_id: targetApprovalId,
          reference: "WA-12345",
          proposal_key: `${tokenId}:${idempotencyKey}`,
          proposed_by_profile_id: "proposer-1",
          proposed_by_token_id: tokenId,
          token_name: "Ops token",
        }),
      }),
      db,
    );
    expect(mocks.createActivityLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actor_type: "agent",
        actor_id: tokenId,
        actor_name: "Ops token",
        action: "propose manual message send",
        object_type: "approval",
        object_id: proposalId,
      }),
      db,
    );
    expect(mocks.completeCommandReceipt).toHaveBeenCalledWith(db, "receipt-1", result);
    expect(mocks.claimCommandReceipt).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        scope: "agent.proposal",
        actorId: "proposer-1",
        idempotencyKey,
        payload: expect.objectContaining({ targetApprovalId, tokenId }),
      }),
    );
    expect(mocks.createTouchpoint).not.toHaveBeenCalled();
  });

  it("records a pending touchpoint approval gated on the client's engagements.create", async () => {
    const result = await proposeAgentActionCommand(proposer, touchpointInput());

    expect(result).toEqual({
      status: "pending_approval",
      approvalId: proposalId,
      targetApprovalId: null,
      requiresApproval: true,
      message: expect.any(String),
    });
    expect(mocks.requireCapability).toHaveBeenCalledWith(
      "engagements.create",
      { resourceType: "client", resourceId: clientId },
      proposer,
    );
    // The gate is the client-scoped capability the UI's touchpoint writer uses; the policy
    // never grants engagements.create on an account, so an account target would always fail.
    expect(mocks.requireCapability).not.toHaveBeenCalledWith(
      "engagements.create",
      expect.objectContaining({ resourceType: "account" }),
      expect.anything(),
    );
    expect(mocks.requireCapability).not.toHaveBeenCalledWith(
      "approvals.view",
      expect.anything(),
      expect.anything(),
    );
    expect(mocks.createApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        approval_type: "agent_action",
        requested_by: "proposer-1",
        requested_by_profile_id: "proposer-1",
        assigned_to: "manager-1",
        context_data: {
          action: "propose_touchpoint_note",
          client_id: clientId,
          note: noteText,
          occurred_at: occurredAt,
          proposal_key: `${tokenId}:${idempotencyKey}`,
          proposed_by_profile_id: "proposer-1",
          proposed_by_token_id: tokenId,
          token_name: "Ops token",
        },
        context_summary: expect.stringContaining("Acme HK"),
      }),
      db,
    );
    const inserted = mocks.createApproval.mock.calls[0][0] as { context_summary: string };
    expect(inserted.context_summary).toContain(noteText);
    expect(inserted.context_summary).toContain("Ops token");
    expect(mocks.createActivityLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actor_type: "agent",
        actor_id: tokenId,
        actor_name: "Ops token",
        action: "propose touchpoint note",
        object_type: "approval",
        object_id: proposalId,
        diff_data: expect.objectContaining({
          client_id: clientId,
          action: "propose_touchpoint_note",
          occurred_at: occurredAt,
        }),
      }),
      db,
    );
    // Proposing never writes the touchpoint: only the reviewer's approval can.
    expect(mocks.createTouchpoint).not.toHaveBeenCalled();
  });

  it("records a pending governed dispatch approval authorized on the locked lead owner", async () => {
    const result = await proposeAgentActionCommand(proposer, dispatchInput());

    expect(result).toEqual({
      status: "pending_approval",
      approvalId: proposalId,
      targetApprovalId: null,
      requiresApproval: true,
      message: expect.any(String),
    });
    expect(mocks.isGovernedReplyEnabled).toHaveBeenCalled();
    // The capability is evaluated once, against the owner read under the row lock, never via an
    // unlocked ownership lookup.
    expect(mocks.requireResolvedCapability).toHaveBeenCalledTimes(1);
    expect(mocks.requireResolvedCapability).toHaveBeenCalledWith(proposer, "agents.run", {
      resourceType: "lead",
      resourceId: leadId,
      ownerProfileId: "proposer-1",
    });
    expect(mocks.createApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        approval_type: "agent_action",
        requested_by: "proposer-1",
        requested_by_profile_id: "proposer-1",
        assigned_to: "manager-1",
        context_data: {
          action: "propose_agent_dispatch",
          lead_id: leadId,
          workflow_type: "draft_reply",
          proposal_key: `${tokenId}:${idempotencyKey}`,
          proposed_by_profile_id: "proposer-1",
          proposed_by_token_id: tokenId,
          token_name: "Ops token",
        },
        context_summary: expect.stringContaining(leadName),
      }),
      db,
    );
    const inserted = mocks.createApproval.mock.calls[0][0] as { context_summary: string };
    expect(inserted.context_summary).toContain("Ops token");
    expect(inserted.context_summary).toContain("draft_reply");
    expect(mocks.createActivityLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actor_type: "agent",
        actor_id: tokenId,
        actor_name: "Ops token",
        action: "propose agent dispatch",
        object_type: "approval",
        object_id: proposalId,
        diff_data: expect.objectContaining({
          lead_id: leadId,
          workflow_type: "draft_reply",
          action: "propose_agent_dispatch",
        }),
      }),
      db,
    );
    expect(mocks.claimCommandReceipt).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        payload: {
          action: "propose_agent_dispatch",
          leadId,
          workflowType: "draft_reply",
          tokenId,
        },
      }),
    );
    expect(mocks.createTouchpoint).not.toHaveBeenCalled();
  });

  it("re-evaluates agents.run against the owner read under the lead row lock", async () => {
    // A reassignment committed after an unlocked ownership lookup must not authorize the old
    // owner: the lock is the fact the decision is made on.
    db = fakeDb({
      ...defaultRows(),
      lead: { id: leadId, company_name: leadName, assigned_to: "someone-else" },
    });

    await proposeAgentActionCommand(proposer, dispatchInput());

    expect(mocks.requireResolvedCapability).toHaveBeenCalledWith(proposer, "agents.run", {
      resourceType: "lead",
      resourceId: leadId,
      ownerProfileId: "someone-else",
    });
  });

  it("fails closed when the governed-reply switch is off", async () => {
    mocks.isGovernedReplyEnabled.mockReturnValue(false);

    await expectAdminError(
      proposeAgentActionCommand(proposer, dispatchInput()),
      "FORBIDDEN",
      "Governed reply dispatch is not enabled",
    );
    expect(mocks.requireResolvedCapability).not.toHaveBeenCalled();
    expect(mocks.createApproval).not.toHaveBeenCalled();
    expect(mocks.createActivityLog).not.toHaveBeenCalled();
  });

  it("refuses a dispatch proposal when agents.run is denied for the lead", async () => {
    mocks.requireResolvedCapability.mockImplementation(() => {
      throw new AdminError("FORBIDDEN", "You do not have this capability");
    });

    await expectAdminError(proposeAgentActionCommand(proposer, dispatchInput()), "FORBIDDEN");
    expect(mocks.createApproval).not.toHaveBeenCalled();
  });

  it("fails closed when the lead does not exist", async () => {
    db = fakeDb({ ...defaultRows(), lead: null });

    await expectAdminError(
      proposeAgentActionCommand(proposer, dispatchInput()),
      "VALIDATION_FAILED",
      "The lead does not exist",
    );
    expect(mocks.createApproval).not.toHaveBeenCalled();
  });

  it("replays a stored dispatch result without inserting or authorizing again", async () => {
    const stored = {
      status: "pending_approval",
      approvalId: proposalId,
      targetApprovalId: null,
      requiresApproval: true,
      message: "stored",
    };
    mocks.claimCommandReceipt.mockResolvedValue({ kind: "replay", result: stored });

    await expect(proposeAgentActionCommand(proposer, dispatchInput())).resolves.toEqual(stored);
    expect(mocks.requireResolvedCapability).not.toHaveBeenCalled();
    expect(mocks.createApproval).not.toHaveBeenCalled();
    expect(mocks.createActivityLog).not.toHaveBeenCalled();
  });

  it("returns the already-open dispatch proposal when the unique index wins a race", async () => {
    db = fakeDb({ ...defaultRows(), open: dispatchApprovalRow({ id: "existing-proposal" }) });
    mocks.createApproval.mockRejectedValue(
      Object.assign(new Error("duplicate"), { code: "23505" }),
    );

    const result = await proposeAgentActionCommand(proposer, dispatchInput());

    expect(result.approvalId).toBe("existing-proposal");
    expect(mocks.createActivityLog).not.toHaveBeenCalled();
  });

  it("normalises an ISO calendar date to a UTC instant", async () => {
    await proposeAgentActionCommand(proposer, touchpointInput({ occurredAt: "2026-11-12" }));

    expect(mocks.createApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        context_data: expect.objectContaining({ occurred_at: "2026-11-12T00:00:00.000Z" }),
      }),
      db,
    );
  });

  it("keeps the touchpoint receipt keyed on the action's own fields", async () => {
    await proposeAgentActionCommand(proposer, touchpointInput());

    expect(mocks.claimCommandReceipt).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        scope: "agent.proposal",
        actorId: "proposer-1",
        idempotencyKey,
        payload: {
          action: "propose_touchpoint_note",
          clientId,
          note: noteText,
          occurredAt,
          tokenId,
        },
      }),
    );
  });

  it("replays the stored result without inserting or auditing again", async () => {
    const stored = {
      status: "pending_approval",
      approvalId: proposalId,
      targetApprovalId: null,
      requiresApproval: true,
      message: "stored",
    };
    mocks.claimCommandReceipt.mockResolvedValue({ kind: "replay", result: stored });

    await expect(proposeAgentActionCommand(proposer, touchpointInput())).resolves.toEqual(stored);
    expect(mocks.createApproval).not.toHaveBeenCalled();
    expect(mocks.createActivityLog).not.toHaveBeenCalled();
    expect(mocks.createTouchpoint).not.toHaveBeenCalled();
  });

  it("fails closed when the target handoff no longer awaits a manual send", async () => {
    db = fakeDb({
      target: targetApproval(),
      handoff: { handoff_status: "manual_send_recorded", sent_reference: "already" },
    });
    await expectAdminError(
      proposeAgentActionCommand(proposer, validInput()),
      "CONFLICT",
      "The target message handoff is not awaiting a manual send",
    );
    expect(mocks.createApproval).not.toHaveBeenCalled();
  });

  it("fails closed when the target approval is not an approved message_send", async () => {
    db = fakeDb({ target: { ...targetApproval(), approval_type: "quote_send" }, handoff: null });
    await expectAdminError(
      proposeAgentActionCommand(proposer, validInput()),
      "CONFLICT",
      "The target message handoff is not awaiting a manual send",
    );
  });

  it("requires engagements.create before inserting a touchpoint proposal", async () => {
    mocks.requireCapability.mockRejectedValue(
      new AdminError("FORBIDDEN", "You do not have this capability"),
    );

    await expectAdminError(
      proposeAgentActionCommand(proposer, touchpointInput()),
      "FORBIDDEN",
      "You do not have this capability",
    );
    expect(mocks.requireCapability).toHaveBeenCalledWith(
      "engagements.create",
      { resourceType: "client", resourceId: clientId },
      proposer,
    );
    expect(mocks.createApproval).not.toHaveBeenCalled();
    expect(mocks.createActivityLog).not.toHaveBeenCalled();
  });

  it("fails closed when the client cannot be resolved", async () => {
    db = fakeDb({ ...defaultRows(), client: null });
    await expectAdminError(
      proposeAgentActionCommand(proposer, touchpointInput()),
      "VALIDATION_FAILED",
      "The client does not exist",
    );
    expect(mocks.createApproval).not.toHaveBeenCalled();
  });

  it("rejects unsupported actions, identifiers and bounds before opening a transaction", async () => {
    const invalidMessageSend: Array<Partial<RecordManualMessageSentProposalInput>> = [
      { targetApprovalId: "not-a-uuid" },
      { reference: "  ab  " },
      { idempotencyKey: "short" },
      { tokenId: "not-a-uuid" },
      { tokenName: "   " },
    ];
    for (const overrides of invalidMessageSend) {
      await expectAdminError(
        proposeAgentActionCommand(proposer, validInput(overrides)),
        "VALIDATION_FAILED",
      );
    }

    const invalidTouchpoint: Array<Partial<ProposeTouchpointNoteProposalInput>> = [
      { clientId: "not-a-uuid" },
      { note: "   " },
      { note: "n".repeat(2001) },
      { occurredAt: "12/11/2026" },
      { occurredAt: "2026-11-12T10:30:00" },
      { occurredAt: "2026-02-30" },
      { occurredAt: "" },
      { idempotencyKey: "short" },
      { tokenId: "not-a-uuid" },
      { tokenName: "   " },
    ];
    for (const overrides of invalidTouchpoint) {
      await expectAdminError(
        proposeAgentActionCommand(proposer, touchpointInput(overrides)),
        "VALIDATION_FAILED",
      );
    }

    const invalidDispatch: Array<Partial<ProposeAgentDispatchProposalInput>> = [
      { leadId: "not-a-uuid" },
      { leadId: "   " },
      {
        workflowType:
          "qualify_lead" as unknown as ProposeAgentDispatchProposalInput["workflowType"],
      },
      { idempotencyKey: "short" },
      { tokenId: "not-a-uuid" },
      { tokenName: "   " },
    ];
    for (const overrides of invalidDispatch) {
      await expectAdminError(
        proposeAgentActionCommand(proposer, dispatchInput(overrides)),
        "VALIDATION_FAILED",
      );
    }

    const unsupportedAction = {
      ...validInput(),
      action: "tidy_touchpoint_note",
    } as unknown as AgentActionProposalInput;
    await expectAdminError(
      proposeAgentActionCommand(proposer, unsupportedAction),
      "VALIDATION_FAILED",
      "Unsupported agent action",
    );

    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("returns the already-open proposal when the unique index wins a race", async () => {
    const open = touchpointApprovalRow({ id: "existing-proposal", status: "pending" });
    db = fakeDb({ ...defaultRows(), open });
    mocks.createApproval.mockRejectedValue(
      Object.assign(new Error("duplicate"), { code: "23505" }),
    );

    const result = await proposeAgentActionCommand(proposer, touchpointInput());

    expect(result.approvalId).toBe("existing-proposal");
    expect(mocks.createActivityLog).not.toHaveBeenCalled();
    const savepointQueries = (db.query as unknown as { mock: { calls: [string][] } }).mock.calls
      .map(([sql]) => sql)
      .filter((sql) => sql.startsWith("savepoint agent_action_proposal_insert"));
    expect(savepointQueries).toHaveLength(1);
    const rolledBack = (db.query as unknown as { mock: { calls: [string][] } }).mock.calls
      .map(([sql]) => sql)
      .filter((sql) => sql.includes("rollback to savepoint"));
    expect(rolledBack).toHaveLength(1);
  });
});

describe("applyAgentActionDecisionInTransaction", () => {
  it("executes the existing manual-send command under the approver and audits ids only", async () => {
    db = fakeDb({
      target: targetApproval(),
      handoff: { handoff_status: "awaiting_manual_send", sent_reference: null },
    });

    await applyAgentActionDecisionInTransaction(approvalRow({ status: "approved" }), approver, db);

    expect(mocks.recordManualMessageSentCommand).toHaveBeenCalledWith(
      approver,
      {
        approvalId: targetApprovalId,
        reference: "WA-12345",
        idempotencyKey: `agent_action:${proposalId}`,
      },
      db,
    );
    expect(mocks.createActivityLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actor_type: "user",
        actor_id: "approver-1",
        action: "applied proposed manual message send",
        object_type: "approval",
        object_id: proposalId,
        diff_data: {
          proposal_id: proposalId,
          target_approval_id: targetApprovalId,
          action: "record_manual_message_sent",
          outcome: "manual_send_recorded",
        },
      }),
      db,
    );
    expect(mocks.createTouchpoint).not.toHaveBeenCalled();
  });

  it("inserts exactly one touchpoint under the approver and audits the outcome", async () => {
    db = fakeDb(defaultRows());
    mocks.requireCapability.mockClear();

    await applyAgentActionDecisionInTransaction(
      touchpointApprovalRow({ status: "approved" }),
      approver,
      db,
    );

    expect(mocks.requireCapability).toHaveBeenCalledTimes(1);
    expect(mocks.requireCapability).toHaveBeenCalledWith(
      "engagements.create",
      { resourceType: "client", resourceId: clientId },
      approver,
    );
    expect(mocks.createTouchpoint).toHaveBeenCalledTimes(1);
    expect(mocks.createTouchpoint).toHaveBeenCalledWith(
      {
        client_id: clientId,
        type: "note",
        notes: noteText,
        occurred_at: occurredAt,
        logged_by: "approver-1",
      },
      db,
    );
    expect(mocks.createActivityLog).toHaveBeenCalledTimes(1);
    expect(mocks.createActivityLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actor_type: "user",
        actor_id: "approver-1",
        action: "applied proposed touchpoint note",
        object_type: "approval",
        object_id: proposalId,
        diff_data: {
          proposal_id: proposalId,
          client_id: clientId,
          action: "propose_touchpoint_note",
          outcome: "touchpoint_logged",
          touchpoint_id: touchpointId,
        },
      }),
      db,
    );
    // Insert-only: no update or delete path is reachable from the executor.
    expect(mocks.recordManualMessageSentCommand).not.toHaveBeenCalled();
  });

  it("denies self-approval before touching the target", async () => {
    await expectAdminError(
      applyAgentActionDecisionInTransaction(
        approvalRow({ status: "approved", requested_by_profile_id: "proposer-1" }),
        proposer,
        db,
      ),
      "FORBIDDEN",
      "A proposal cannot be approved by its proposer",
    );
    expect(mocks.recordManualMessageSentCommand).not.toHaveBeenCalled();
    expect(mocks.createTouchpoint).not.toHaveBeenCalled();
  });

  it("denies the proposer executing their own touchpoint proposal", async () => {
    await expectAdminError(
      applyAgentActionDecisionInTransaction(
        touchpointApprovalRow({ status: "approved", requested_by_profile_id: "proposer-1" }),
        proposer,
        db,
      ),
      "FORBIDDEN",
      "A proposal cannot be approved by its proposer",
    );
    expect(mocks.createTouchpoint).not.toHaveBeenCalled();
    expect(mocks.createActivityLog).not.toHaveBeenCalled();
  });

  it("rejects an action outside the allowlist", async () => {
    const approval = approvalRow({
      status: "approved",
      context_data: proposalPayload({ action: "tidy_touchpoint_note" }),
    });
    await expectAdminError(
      applyAgentActionDecisionInTransaction(approval, approver, db),
      "CONFLICT",
      "The proposal payload is unavailable",
    );
    expect(mocks.recordManualMessageSentCommand).not.toHaveBeenCalled();
    expect(mocks.createTouchpoint).not.toHaveBeenCalled();
  });

  it("rejects a malformed touchpoint payload instead of guessing the action", async () => {
    for (const contextData of [
      touchpointPayload({ note: "" }),
      touchpointPayload({ note: "n".repeat(2001) }),
      touchpointPayload({ client_id: "not-a-uuid" }),
      touchpointPayload({ occurred_at: "yesterday" }),
      { action: "propose_touchpoint_note", client_id: clientId, note: noteText },
    ]) {
      await expectAdminError(
        applyAgentActionDecisionInTransaction(
          touchpointApprovalRow({ status: "approved", context_data: contextData }),
          approver,
          db,
        ),
        "CONFLICT",
        "The proposal payload is unavailable",
      );
    }
    expect(mocks.createTouchpoint).not.toHaveBeenCalled();
  });

  it("rejects a payload whose proposer no longer matches the recorded proposer", async () => {
    const approval = approvalRow({
      status: "approved",
      context_data: proposalPayload({ proposed_by_profile_id: "someone-else" }),
    });
    await expectAdminError(
      applyAgentActionDecisionInTransaction(approval, approver, db),
      "CONFLICT",
    );
  });

  it("fails closed when the target changed after the proposal was created", async () => {
    db = fakeDb({
      target: targetApproval(),
      handoff: { handoff_status: "manual_send_recorded", sent_reference: "already" },
    });
    await expectAdminError(
      applyAgentActionDecisionInTransaction(approvalRow({ status: "approved" }), approver, db),
      "CONFLICT",
      "The proposal target changed before the decision",
    );
    expect(mocks.recordManualMessageSentCommand).not.toHaveBeenCalled();
  });

  it("fails closed when the client changed before the decision", async () => {
    for (const rows of [{ ...defaultRows(), client: null }]) {
      db = fakeDb(rows);
      await expectAdminError(
        applyAgentActionDecisionInTransaction(
          touchpointApprovalRow({ status: "approved" }),
          approver,
          db,
        ),
        "CONFLICT",
        "The proposal target changed before the decision",
      );
    }
    expect(mocks.createTouchpoint).not.toHaveBeenCalled();
    expect(mocks.createActivityLog).not.toHaveBeenCalled();
  });

  it("denies a non-approver without engagements.create on the client", async () => {
    db = fakeDb(defaultRows());
    mocks.requireCapability.mockRejectedValue(
      new AdminError("FORBIDDEN", "You do not have this capability"),
    );

    await expectAdminError(
      applyAgentActionDecisionInTransaction(
        touchpointApprovalRow({ status: "approved" }),
        approver,
        db,
      ),
      "FORBIDDEN",
    );
    expect(mocks.requireCapability).toHaveBeenCalledWith(
      "engagements.create",
      { resourceType: "client", resourceId: clientId },
      approver,
    );
    expect(mocks.createTouchpoint).not.toHaveBeenCalled();
    expect(mocks.createActivityLog).not.toHaveBeenCalled();
  });

  it("does nothing for rejected, escalated or non-agent approvals", async () => {
    for (const approval of [
      approvalRow({ status: "rejected" }),
      approvalRow({ status: "escalated" }),
      approvalRow({ status: "approved", approval_type: "message_send" }),
      touchpointApprovalRow({ status: "rejected" }),
      touchpointApprovalRow({ status: "escalated" }),
    ]) {
      await applyAgentActionDecisionInTransaction(approval, approver, db);
    }
    expect(mocks.recordManualMessageSentCommand).not.toHaveBeenCalled();
    expect(mocks.createTouchpoint).not.toHaveBeenCalled();
    expect(mocks.createActivityLog).not.toHaveBeenCalled();
  });
});

describe("parseAgentActionProposalPayload", () => {
  it("reads a complete message-send payload and rejects drift", () => {
    expect(parseAgentActionProposalPayload(proposalPayload())).toEqual({
      action: "record_manual_message_sent",
      targetApprovalId,
      reference: "WA-12345",
      proposalKey: `${tokenId}:${idempotencyKey}`,
      proposedByProfileId: "proposer-1",
      proposedByTokenId: tokenId,
      tokenName: "Ops token",
    });
    expect(parseAgentActionProposalPayload(null)).toBeNull();
    expect(parseAgentActionProposalPayload({})).toBeNull();
    expect(
      parseAgentActionProposalPayload(proposalPayload({ action: "tidy_touchpoint_note" })),
    ).toBeNull();
    expect(parseAgentActionProposalPayload(proposalPayload({ reference: "ab" }))).toBeNull();
    expect(
      parseAgentActionProposalPayload(proposalPayload({ target_approval_id: "nope" })),
    ).toBeNull();
  });

  it("reads a complete touchpoint payload and rejects drift per action", () => {
    expect(parseAgentActionProposalPayload(touchpointPayload())).toEqual({
      action: "propose_touchpoint_note",
      clientId,
      note: noteText,
      occurredAt,
      proposalKey: `${tokenId}:${idempotencyKey}`,
      proposedByProfileId: "proposer-1",
      proposedByTokenId: tokenId,
      tokenName: "Ops token",
    });
    expect(
      parseAgentActionProposalPayload(touchpointPayload({ occurred_at: "2026-11-12" })),
    ).toMatchObject({ occurredAt: "2026-11-12T00:00:00.000Z" });

    // Never guessed: an unknown action or a field from the other variant is unavailable.
    expect(
      parseAgentActionProposalPayload(touchpointPayload({ action: "tidy_touchpoint_note" })),
    ).toBeNull();
    expect(
      parseAgentActionProposalPayload({
        action: "propose_touchpoint_note",
        target_approval_id: targetApprovalId,
        reference: "WA-12345",
        proposal_key: `${tokenId}:${idempotencyKey}`,
        proposed_by_profile_id: "proposer-1",
        proposed_by_token_id: tokenId,
        token_name: "Ops token",
      }),
    ).toBeNull();
    for (const overrides of [
      { note: "   " },
      { note: "n".repeat(2001) },
      { client_id: "not-a-uuid" },
      { occurred_at: "12/11/2026" },
      { occurred_at: "2026-02-30" },
      { occurred_at: undefined },
    ]) {
      expect(parseAgentActionProposalPayload(touchpointPayload(overrides))).toBeNull();
    }
    for (const overrides of [
      { proposal_key: "" },
      { proposed_by_profile_id: "" },
      { proposed_by_token_id: "not-a-uuid" },
      { token_name: "" },
    ]) {
      expect(parseAgentActionProposalPayload(touchpointPayload(overrides))).toBeNull();
      expect(parseAgentActionProposalPayload(proposalPayload(overrides))).toBeNull();
      expect(parseAgentActionProposalPayload(dispatchPayload(overrides))).toBeNull();
    }
  });

  it("reads a dispatch payload and rejects drift in the workflow literal or lead id", () => {
    expect(parseAgentActionProposalPayload(dispatchPayload())).toEqual({
      action: "propose_agent_dispatch",
      leadId,
      workflowType: "draft_reply",
      proposalKey: `${tokenId}:${idempotencyKey}`,
      proposedByProfileId: "proposer-1",
      proposedByTokenId: tokenId,
      tokenName: "Ops token",
    });

    // One action, one workflow: any other literal is unavailable, never dispatched.
    for (const overrides of [
      { workflow_type: "qualify_lead" },
      { workflow_type: undefined },
      { lead_id: "not-a-uuid" },
      { lead_id: "   " },
    ]) {
      expect(parseAgentActionProposalPayload(dispatchPayload(overrides))).toBeNull();
    }
  });

  it("summarises a dispatch proposal with its lead and workflow, not a guessed target", () => {
    expect(agentActionProposalSummary(dispatchApprovalRow())).toMatchObject({
      action: "propose_agent_dispatch",
      targetApprovalId: null,
      clientId: null,
      note: null,
      leadId,
      workflowType: "draft_reply",
    });
  });
});
