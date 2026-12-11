import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockQuery } = vi.hoisted(() => ({ mockQuery: vi.fn() }));

vi.mock("@/server/db/neon.server", () => ({
  query: mockQuery,
  queryOne: vi.fn(),
  transaction: vi.fn(),
}));

const { getGovernedProposalStatusForProfile, getOwnedGovernedProposalTarget } =
  await import("../agent-action-proposals");

const APPROVAL_ID = "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f";
const LEAD_ID = "d2b3c4d5-e6f7-4a8b-9c0d-1e2f3a4b5c6d";
const TOKEN_ID = "11111111-1111-4111-8111-111111111111";

function dispatchPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: "propose_agent_dispatch",
    lead_id: LEAD_ID,
    workflow_type: "draft_reply",
    proposal_key: `${TOKEN_ID}:idem-0001`,
    proposed_by_profile_id: "profile-1",
    proposed_by_token_id: TOKEN_ID,
    token_name: "Ops token",
    ...overrides,
  };
}

function approvalRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: APPROVAL_ID,
    approval_type: "agent_action",
    status: "pending",
    requested_by: "proposer-1",
    requested_by_profile_id: "profile-1",
    context_data: dispatchPayload(),
    context_summary: "Dispatch the draft_reply agent for the proposed lead",
    created_at: "2026-11-12T10:00:00.000Z",
    decided_at: null,
    reviewer_notes: null,
    agent_run_id: null,
    ...overrides,
  };
}

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue([]);
});

describe("getOwnedGovernedProposalTarget", () => {
  it("resolves the caller-owned governed dispatch target from the payload only", async () => {
    mockQuery.mockResolvedValue([{ id: APPROVAL_ID, lead_id: LEAD_ID }]);

    await expect(getOwnedGovernedProposalTarget("profile-1", APPROVAL_ID)).resolves.toEqual({
      proposalId: APPROVAL_ID,
      leadId: LEAD_ID,
    });

    const [sql, values] = mockQuery.mock.calls[0];
    expect(String(sql)).toContain("id=$1::uuid");
    expect(String(sql)).toContain("requested_by_profile_id=$2::text");
    expect(String(sql)).toContain("approval_type='agent_action'");
    expect(String(sql)).toContain("context_data->>'action'='propose_agent_dispatch'");
    expect(String(sql)).toContain("context_data->>'workflow_type'=$3::text");
    expect(values).toEqual([APPROVAL_ID, "profile-1", "draft_reply"]);
  });

  it("normalises the stored lead id to lowercase before any downstream authorization", async () => {
    mockQuery.mockResolvedValue([{ id: APPROVAL_ID, lead_id: LEAD_ID.toUpperCase() }]);

    await expect(getOwnedGovernedProposalTarget("profile-1", APPROVAL_ID)).resolves.toEqual({
      proposalId: APPROVAL_ID,
      leadId: LEAD_ID,
    });

    const [sql] = mockQuery.mock.calls[0];
    // The projection itself lowercases, so a UUID stored in another case cannot miss the
    // owner lookup or the bound status query.
    expect(String(sql)).toContain("lower(context_data->>'lead_id') as lead_id");
  });

  it("returns null for a missing row or a lead id that is not a uuid", async () => {
    await expect(getOwnedGovernedProposalTarget("profile-1", APPROVAL_ID)).resolves.toBeNull();

    mockQuery.mockResolvedValue([{ id: APPROVAL_ID, lead_id: "not-a-uuid" }]);
    await expect(getOwnedGovernedProposalTarget("profile-1", APPROVAL_ID)).resolves.toBeNull();
  });

  it("rejects a malformed proposal id or a missing profile before querying", async () => {
    await expect(getOwnedGovernedProposalTarget("profile-1", "not-a-uuid")).resolves.toBeNull();
    await expect(getOwnedGovernedProposalTarget("", APPROVAL_ID)).resolves.toBeNull();

    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe("getGovernedProposalStatusForProfile", () => {
  it("reads the raw committed dispatch, run and review statuses verbatim", async () => {
    mockQuery.mockResolvedValue([
      {
        ...approvalRow({ status: "approved", decided_at: "2026-11-12T11:00:00.000Z" }),
        dispatch_state: "received",
        run_status: "waiting_approval",
        review_status: "pending",
      },
    ]);

    const status = await getGovernedProposalStatusForProfile("profile-1", APPROVAL_ID, LEAD_ID);

    expect(status?.summary).toMatchObject({
      id: APPROVAL_ID,
      action: "propose_agent_dispatch",
      leadId: LEAD_ID,
      workflowType: "draft_reply",
      status: "approved",
    });
    expect(status?.draftReply).toEqual({
      dispatchState: "received",
      runStatus: "waiting_approval",
      reviewStatus: "pending",
    });

    const [sql, values] = mockQuery.mock.calls[0];
    expect(String(sql)).toContain("left join governed_reply_dispatches d on d.proposal_id=a.id");
    expect(String(sql)).toContain("left join agent_runs r");
    // The authorized lead id is bound into the status query itself, together with the run's
    // governed marker, workflow and subject, so a changed or misbound lead cannot be read.
    expect(String(sql)).toContain("r.workflow_type=$4");
    expect(String(sql)).toContain("r.subject_type='lead'");
    expect(String(sql)).toContain("r.subject_id=($3::text)::uuid");
    expect(String(sql)).toContain("r.input_data->>'governed_reply_proposal_id'=a.id::text");
    // Text-to-text comparison is lowercased so a UUID stored in another case still matches.
    expect(String(sql)).toContain("lower(a.context_data->>'lead_id')=lower($3::text)");
    // The reviewed follow-up: bind the lead id explicitly, never rely on text=uuid inference.
    expect(String(sql)).toContain("a.id=$1::uuid");
    expect(String(sql)).toContain("a.requested_by_profile_id=$2::text");
    expect(String(sql)).toContain("workflow_type=$4::text");
    expect(String(sql)).toContain("rv.approval_type='reply_draft_review'");
    expect(String(sql)).toContain("requested_by_profile_id=$2");
    // Only the summary columns are projected; the row is not spread into the result.
    expect(String(sql)).not.toContain("a.*");
    expect(values).toEqual([APPROVAL_ID, "profile-1", LEAD_ID, "draft_reply"]);
  });

  it("keeps each status null until its row commits", async () => {
    mockQuery.mockResolvedValue([
      { ...approvalRow(), dispatch_state: null, run_status: null, review_status: null },
    ]);

    const status = await getGovernedProposalStatusForProfile("profile-1", APPROVAL_ID, LEAD_ID);

    expect(status?.draftReply).toEqual({
      dispatchState: null,
      runStatus: null,
      reviewStatus: null,
    });
  });

  it("returns null for a missing row or a proposal that is not a governed dispatch", async () => {
    await expect(
      getGovernedProposalStatusForProfile("profile-1", APPROVAL_ID, LEAD_ID),
    ).resolves.toBeNull();

    mockQuery.mockResolvedValue([
      {
        ...approvalRow({
          context_data: {
            action: "propose_touchpoint_note",
            client_id: "b1a2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
            note: "Called the client about the renewal.",
            occurred_at: "2026-11-12T00:00:00.000Z",
            proposal_key: `${TOKEN_ID}:idem-0002`,
            proposed_by_profile_id: "profile-1",
            proposed_by_token_id: TOKEN_ID,
            token_name: "Ops token",
          },
        }),
        dispatch_state: null,
        run_status: null,
        review_status: null,
      },
    ]);

    await expect(
      getGovernedProposalStatusForProfile("profile-1", APPROVAL_ID, LEAD_ID),
    ).resolves.toBeNull();
  });

  it("rejects a malformed proposal id, lead id or missing profile before querying", async () => {
    await expect(
      getGovernedProposalStatusForProfile("profile-1", "not-a-uuid", LEAD_ID),
    ).resolves.toBeNull();
    await expect(
      getGovernedProposalStatusForProfile("profile-1", APPROVAL_ID, "not-a-uuid"),
    ).resolves.toBeNull();
    await expect(getGovernedProposalStatusForProfile("", APPROVAL_ID, LEAD_ID)).resolves.toBeNull();

    expect(mockQuery).not.toHaveBeenCalled();
  });
});
