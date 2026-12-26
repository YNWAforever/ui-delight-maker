import { validQualification } from "@/lib/workflows/__tests__/commercial-fixtures";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const fakeDb = {
    query: vi.fn().mockResolvedValue({ rows: [{ currency: "HKD" }] }),
  };

  return {
    fakeDb,
    transactionMock: vi.fn(async (work: (db: typeof fakeDb) => Promise<unknown>) => work(fakeDb)),
    // `loadAgentPolicies` reads through this pooled `query`, not the transaction's `db` client
    // — resolving `[]` means no stored override exists, so every writeback below falls
    // through to the real, unmocked `AGENT_DEFINITIONS.human_approval`, exactly as it did
    // when `agentParksForApproval` read the catalogue directly.
    poolQueryMock: vi.fn().mockResolvedValue([]),
    assertLeadExistsMock: vi.fn(),
    getAgentRunForUpdateMock: vi.fn(),
    getEngagementMock: vi.fn(),
    updateLeadMock: vi.fn(),
    updateAccountMock: vi.fn(),
    updateAgentRunResultMock: vi.fn(),
    createActivityLogMock: vi.fn(),
    createApprovalMock: vi.fn(),
    notifyPendingApprovalMock: vi.fn(),
    createQuoteMock: vi.fn(),
    applyEngagementScoreMock: vi.fn(),
    upsertRelationshipSignalsMock: vi.fn(),
    acknowledgeGovernedReplyCallbackMock: vi.fn(),
    governedEnabledMock: vi.fn(),
  };
});

vi.mock("@/server/db/neon.server", () => ({
  transaction: mocks.transactionMock,
  query: mocks.poolQueryMock,
}));

vi.mock("@/server/repositories/leads", () => ({
  assertLeadExists: mocks.assertLeadExistsMock,
  updateLead: mocks.updateLeadMock,
}));

vi.mock("@/server/repositories/agent-runs", () => ({
  getAgentRunForUpdate: mocks.getAgentRunForUpdateMock,
  updateAgentRunResult: mocks.updateAgentRunResultMock,
}));

vi.mock("@/server/repositories/activity-logs", () => ({
  createActivityLog: mocks.createActivityLogMock,
}));

vi.mock("@/server/repositories/approvals", () => ({
  createApproval: mocks.createApprovalMock,
  notifyPendingApproval: mocks.notifyPendingApprovalMock,
}));

vi.mock("@/server/repositories/quotes", () => ({
  createQuote: mocks.createQuoteMock,
}));

vi.mock("@/server/repositories/engagements", () => ({
  applyEngagementScore: mocks.applyEngagementScoreMock,
  getEngagement: mocks.getEngagementMock,
}));

vi.mock("@/server/repositories/accounts", () => ({
  updateAccount: mocks.updateAccountMock,
}));

vi.mock("@/server/repositories/relationship-signals", () => ({
  upsertRelationshipSignals: mocks.upsertRelationshipSignalsMock,
}));

vi.mock("@/server/workflows/governed-reply-config.server", () => ({
  isGovernedReplyEnabled: mocks.governedEnabledMock,
}));

vi.mock("@/server/workflows/governed-reply-dispatch.server", () => ({
  acknowledgeGovernedReplyCallback: mocks.acknowledgeGovernedReplyCallbackMock,
}));

import {
  writeQualificationResult,
  writeRelationshipIntelligenceResult,
  writeQuoteDraftResult,
  writeReplyDraftResult,
  writeScoreRenewalRiskResult,
} from "@/server/workflows/writebacks";

import { AGENT_DEFINITIONS } from "@/lib/agents";

describe("workflow writebacks", () => {
  const bindingCases = [
    {
      workflow: "qualify_lead",
      subject: "lead",
      writer: writeQualificationResult,
      payload: {
        lead_id: "binding-subject",
        agent_run_id: "binding-run",
        qualification_data: { ...validQualification },
        lead_score: 80,
        output_summary: "Synthetic",
        confidence_score: 0.8,
      },
    },
    {
      workflow: "draft_reply",
      subject: "lead",
      writer: writeReplyDraftResult,
      payload: {
        lead_id: "binding-subject",
        agent_run_id: "binding-run",
        draft_message: "Synthetic draft",
        context_summary: "Synthetic",
        confidence_score: 0.8,
      },
    },
    {
      workflow: "draft_quote",
      subject: "lead",
      writer: writeQuoteDraftResult,
      payload: {
        lead_id: "binding-subject",
        agent_run_id: "binding-run",
        quote: {
          currency: "HKD",
          total_value: 200,
          line_items: [
            {
              id: "synthetic",
              service: "Synthetic",
              description: "Synthetic",
              qty: 2,
              unit_price: 100,
            },
          ],
        },
        create_send_approval: false,
        confidence_score: 0.8,
      },
    },
    {
      workflow: "score_renewal_risk",
      subject: "engagement",
      writer: writeScoreRenewalRiskResult,
      payload: {
        engagement_id: "binding-subject",
        agent_run_id: "binding-run",
        health_score: 80,
        renewal_risk: "medium",
        risk_reasoning: "Synthetic",
        suggested_next_action: "Review",
        confidence: 0.8,
        output_summary: "Synthetic",
      },
    },
    {
      workflow: "relationship_intelligence",
      subject: "account",
      writer: writeRelationshipIntelligenceResult,
      payload: {
        account_id: "binding-subject",
        agent_run_id: "binding-run",
        output_summary: "Synthetic",
        next_action: null,
        signals: [],
        confidence_score: 0.8,
      },
    },
  ];
  it.each(bindingCases)(
    "$workflow rejects_cross_attempt_callback before business writes",
    async ({ workflow, subject, writer, payload }) => {
      mocks.getAgentRunForUpdateMock.mockResolvedValue({
        id: "binding-run",
        workflow_type: workflow,
        attempt_id: "current-attempt",
        subject_type: subject,
        subject_id: "binding-subject",
        status: "running",
      });
      await expect(writer({ ...payload, attempt_id: "wrong-attempt" } as never)).rejects.toThrow(
        "attempt",
      );
      expect(mocks.updateLeadMock).not.toHaveBeenCalled();
      expect(mocks.createQuoteMock).not.toHaveBeenCalled();
      expect(mocks.createApprovalMock).not.toHaveBeenCalled();
      expect(mocks.applyEngagementScoreMock).not.toHaveBeenCalled();
      expect(mocks.updateAccountMock).not.toHaveBeenCalled();
    },
  );
  it.each(bindingCases)(
    "$workflow rejects another workflow's run on the same subject",
    async ({ subject, writer, payload }) => {
      mocks.getAgentRunForUpdateMock.mockResolvedValue({
        id: "binding-run",
        workflow_type: "note_tidy",
        attempt_id: "current-attempt",
        subject_type: subject,
        subject_id: "binding-subject",
        status: "running",
      });
      await expect(writer(payload as never)).rejects.toThrow("workflow");
      expect(mocks.updateAgentRunResultMock).not.toHaveBeenCalled();
    },
  );
  const GOVERNED_PROPOSAL_ID = "25b00000-0000-4000-8000-000000000001";
  const GOVERNED_ATTEMPT_ID = "25b00000-0000-4000-8000-000000000002";
  function governedRun(overrides: Record<string, unknown> = {}) {
    return {
      id: "governed-run",
      workflow_type: "draft_reply",
      attempt_id: GOVERNED_ATTEMPT_ID,
      subject_type: "lead",
      subject_id: "governed-lead",
      status: "running",
      output_data: null,
      input_data: {
        lead_id: "governed-lead",
        governed_reply_proposal_id: GOVERNED_PROPOSAL_ID,
      },
      ...overrides,
    };
  }
  function governedPayload(overrides: Record<string, unknown> = {}) {
    return {
      lead_id: "governed-lead",
      agent_run_id: "governed-run",
      draft_message: "Synthetic governed draft",
      context_summary: "Synthetic",
      confidence_score: 0.8,
      workflow_type: "draft_reply",
      attempt_id: GOVERNED_ATTEMPT_ID,
      ...overrides,
    };
  }

  it("requires a governed reply callback to name its workflow explicitly", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue(governedRun());

    await expect(
      writeReplyDraftResult(governedPayload({ workflow_type: undefined }) as never),
    ).rejects.toThrow("workflow");
    expect(mocks.createApprovalMock).not.toHaveBeenCalled();
    expect(mocks.updateAgentRunResultMock).not.toHaveBeenCalled();
    expect(mocks.acknowledgeGovernedReplyCallbackMock).not.toHaveBeenCalled();
  });

  it("rejects a governed reply callback for another attempt", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue(governedRun());

    await expect(
      writeReplyDraftResult(governedPayload({ attempt_id: "another-attempt" }) as never),
    ).rejects.toThrow("attempt");
    expect(mocks.createApprovalMock).not.toHaveBeenCalled();
    expect(mocks.acknowledgeGovernedReplyCallbackMock).not.toHaveBeenCalled();
  });

  it("fails closed on a present but malformed governed marker", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue(
      governedRun({
        input_data: {
          lead_id: "governed-lead",
          governed_reply_proposal_id: "not-a-uuid",
        },
      }),
    );

    await expect(writeReplyDraftResult(governedPayload() as never)).rejects.toThrow("marker");
    expect(mocks.createApprovalMock).not.toHaveBeenCalled();
    expect(mocks.acknowledgeGovernedReplyCallbackMock).not.toHaveBeenCalled();
  });

  it("rejects a governed reply callback bound to another lead", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue(governedRun());

    await expect(
      writeReplyDraftResult(governedPayload({ lead_id: "another-lead" }) as never),
    ).rejects.toThrow("belong");
    expect(mocks.createApprovalMock).not.toHaveBeenCalled();
    expect(mocks.acknowledgeGovernedReplyCallbackMock).not.toHaveBeenCalled();
  });

  it("always creates a reply draft review for a governed run and acknowledges once", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue(governedRun());
    mocks.createApprovalMock.mockResolvedValue({ id: "review-governed" });

    await expect(writeReplyDraftResult(governedPayload() as never)).resolves.toBe(
      "review-governed",
    );

    expect(mocks.createApprovalMock).toHaveBeenCalledTimes(1);
    expect(mocks.createApprovalMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agent_run_id: "governed-run",
        approval_type: "reply_draft_review",
        requested_by: "Reply Draft Agent",
        context_data: expect.objectContaining({
          lead_id: "governed-lead",
          draft_message: "Synthetic governed draft",
          governed_reply_proposal_id: GOVERNED_PROPOSAL_ID,
          attempt_id: GOVERNED_ATTEMPT_ID,
        }),
      }),
      mocks.fakeDb,
    );
    expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
      "governed-run",
      expect.objectContaining({ status: "waiting_approval", human_review_required: true }),
      mocks.fakeDb,
    );
    expect(mocks.notifyPendingApprovalMock).toHaveBeenCalledWith(
      { id: "review-governed" },
      mocks.fakeDb,
    );
    expect(mocks.createApprovalMock.mock.calls[0][0]).toMatchObject({
      deferNotification: true,
    });
    expect(mocks.createApprovalMock.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.updateAgentRunResultMock.mock.invocationCallOrder[0],
    );
    expect(mocks.updateAgentRunResultMock.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.notifyPendingApprovalMock.mock.invocationCallOrder[0],
    );
    expect(mocks.acknowledgeGovernedReplyCallbackMock).toHaveBeenCalledTimes(1);
    expect(mocks.acknowledgeGovernedReplyCallbackMock).toHaveBeenCalledWith(
      mocks.fakeDb,
      "governed-run",
      GOVERNED_ATTEMPT_ID,
    );
    // No customer text in the activity evidence.
    const log = mocks.createActivityLogMock.mock.calls.at(-1)?.[0] as { diff_data: unknown };
    expect(JSON.stringify(log)).not.toContain("Synthetic governed draft");
    expect(log.diff_data).toMatchObject({
      approval_id: "review-governed",
      governed_reply_proposal_id: GOVERNED_PROPOSAL_ID,
      attempt_id: GOVERNED_ATTEMPT_ID,
    });
  });

  it("refuses to consume a governed callback while the sandbox switch is off", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue(governedRun());
    mocks.governedEnabledMock.mockReturnValue(false);

    await expect(writeReplyDraftResult(governedPayload() as never)).rejects.toThrow(/unavailable/);
    expect(mocks.createApprovalMock).not.toHaveBeenCalled();
    expect(mocks.updateAgentRunResultMock).not.toHaveBeenCalled();
    expect(mocks.acknowledgeGovernedReplyCallbackMock).not.toHaveBeenCalled();

    // Invalid-output consumption has the same admission point: nothing is marked failed.
    await expect(
      writeReplyDraftResult(governedPayload({ draft_message: "" }) as never),
    ).rejects.toThrow(/unavailable/);
    expect(mocks.updateAgentRunResultMock).not.toHaveBeenCalled();
    expect(mocks.acknowledgeGovernedReplyCallbackMock).not.toHaveBeenCalled();
  });

  it("does not acknowledge a replayed governed review", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue(
      governedRun({ status: "waiting_approval", output_data: { approval_id: "review-existing" } }),
    );

    await expect(writeReplyDraftResult(governedPayload() as never)).resolves.toBe(
      "review-existing",
    );
    expect(mocks.createApprovalMock).not.toHaveBeenCalled();
    expect(mocks.acknowledgeGovernedReplyCallbackMock).not.toHaveBeenCalled();
  });

  it("acknowledges a correctly bound invalid governed output without creating a review", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue(governedRun());

    await expect(
      writeReplyDraftResult(governedPayload({ draft_message: "" }) as never),
    ).rejects.toBeDefined();

    expect(mocks.createApprovalMock).not.toHaveBeenCalled();
    expect(mocks.acknowledgeGovernedReplyCallbackMock).toHaveBeenCalledTimes(1);
    expect(mocks.acknowledgeGovernedReplyCallbackMock).toHaveBeenCalledWith(
      mocks.fakeDb,
      "governed-run",
      GOVERNED_ATTEMPT_ID,
    );
    expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
      "governed-run",
      expect.objectContaining({
        status: "failed",
        outcome_code: "invalid_output",
        human_review_required: true,
      }),
      mocks.fakeDb,
    );
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fakeDb.query.mockReset().mockResolvedValue({ rows: [{ currency: "HKD" }] });
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "relationship_intelligence",
      id: "run-default",
      status: "running",
      output_data: null,
      subject_type: "account",
      subject_id: "account-9",
    });
    mocks.getEngagementMock.mockResolvedValue({
      id: "engagement-default",
      renewal_risk: "medium",
    });
    mocks.upsertRelationshipSignalsMock.mockResolvedValue([]);
    mocks.governedEnabledMock.mockReturnValue(true);
  });

  it("wraps qualification writebacks in one transaction client", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "qualify_lead",
      id: "run-1",
      status: "running",
      output_data: null,
      subject_type: "lead",
      subject_id: "lead-1",
    });

    await writeQualificationResult({
      lead_id: "lead-1",
      agent_run_id: "run-1",
      qualification_data: {
        urgency_score: 7,
        fit_score: 8,
        qualification_score: 78,
        service_interest: ["SEO"],
        budget_range: "HKD 50k-200k",
        next_action: "Schedule discovery call",
        reason: "Strong fit",
        confidence: 0.84,
        human_review_required: false,
      },
      lead_score: 78,
      output_summary: "Qualified lead",
      confidence_score: 0.84,
      tokens_used: 330,
      model_used: "model-x",
    });

    expect(mocks.transactionMock).toHaveBeenCalledTimes(1);
    expect(mocks.updateLeadMock).toHaveBeenCalledWith(
      "lead-1",
      expect.objectContaining({ lead_score: 78 }),
      mocks.fakeDb,
    );
    expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ status: "completed", human_review_required: false }),
      mocks.fakeDb,
    );
    expect(mocks.createActivityLogMock).toHaveBeenCalledWith(
      expect.objectContaining({ object_id: "lead-1", action: "qualified lead" }),
      mocks.fakeDb,
    );
  });

  it("creates reply approvals atomically and returns the approval id", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "draft_reply",
      id: "run-2",
      status: "running",
      output_data: null,
      subject_type: "lead",
      subject_id: "lead-2",
    });

    mocks.createApprovalMock.mockResolvedValue({ id: "approval-1" });

    await expect(
      writeReplyDraftResult({
        lead_id: "lead-2",
        agent_run_id: "run-2",
        draft_message: "Here is a draft reply",
        context_summary: "Review before sending",
        confidence_score: 0.61,
        risk_notes: ["Needs approval"],
      }),
    ).resolves.toBe("approval-1");

    expect(mocks.transactionMock).toHaveBeenCalledTimes(1);
    expect(mocks.assertLeadExistsMock).toHaveBeenCalledWith("lead-2", mocks.fakeDb);
    expect(mocks.createApprovalMock).toHaveBeenCalledWith(
      expect.objectContaining({ approval_type: "message_send" }),
      mocks.fakeDb,
    );
    expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
      "run-2",
      expect.objectContaining({
        status: "waiting_approval",
        output_data: expect.objectContaining({ approval_id: "approval-1" }),
      }),
      mocks.fakeDb,
    );
    expect(mocks.createActivityLogMock).toHaveBeenCalledWith(
      expect.objectContaining({ object_id: "lead-2", diff_data: { approval_id: "approval-1" } }),
      mocks.fakeDb,
    );
  });

  it("reuses an existing reply approval for retried writebacks", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "draft_reply",
      id: "run-2",
      status: "waiting_approval",
      output_data: { approval_id: "approval-1" },
      subject_type: "lead",
      subject_id: "lead-2",
    });

    await expect(
      writeReplyDraftResult({
        lead_id: "lead-2",
        agent_run_id: "run-2",
        draft_message: "Here is a draft reply",
        context_summary: "Review before sending",
        confidence_score: 0.61,
      }),
    ).resolves.toBe("approval-1");

    expect(mocks.createApprovalMock).not.toHaveBeenCalled();
    expect(mocks.updateAgentRunResultMock).not.toHaveBeenCalled();
    expect(mocks.createActivityLogMock).not.toHaveBeenCalled();
  });

  it("skips quote approvals when send approval is not requested", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "draft_quote",
      id: "run-3",
      status: "running",
      output_data: null,
      subject_type: "lead",
      subject_id: "lead-3",
    });

    mocks.createQuoteMock.mockResolvedValue({ id: "quote-1" });

    await expect(
      writeQuoteDraftResult({
        lead_id: "lead-3",
        agent_run_id: "run-3",
        quote: {
          number: "Q-001",
          currency: "HKD",
          total_value: 20000,
          valid_until: "2026-07-31",
          line_items: [
            {
              id: "line-1",
              service: "Retainer",
              description: "Monthly support",
              qty: 1,
              unit_price: 20000,
            },
          ],
        },
        create_send_approval: false,
        context_summary: "Draft quote created.",
        confidence_score: 0.73,
      }),
    ).resolves.toEqual({
      quoteId: "quote-1",
      approvalId: null,
    });

    expect(mocks.transactionMock).toHaveBeenCalledTimes(1);
    expect(mocks.assertLeadExistsMock).toHaveBeenCalledWith("lead-3", mocks.fakeDb);
    expect(mocks.createQuoteMock).toHaveBeenCalledWith(
      expect.objectContaining({ lead_id: "lead-3", total_value: 20000 }),
      mocks.fakeDb,
    );
    expect(mocks.createApprovalMock).not.toHaveBeenCalled();
    expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
      "run-3",
      expect.objectContaining({
        status: "completed",
        human_review_required: false,
        output_data: { quote_id: "quote-1", approval_id: null },
      }),
      mocks.fakeDb,
    );
    expect(mocks.createActivityLogMock).toHaveBeenCalledWith(
      expect.objectContaining({ object_id: "quote-1", object_type: "quote" }),
      mocks.fakeDb,
    );
  });

  it("reuses an existing quote draft result for retried writebacks", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "draft_quote",
      id: "run-3",
      status: "completed",
      output_data: { quote_id: "quote-1", approval_id: "approval-2" },
      subject_type: "lead",
      subject_id: "lead-3",
    });

    await expect(
      writeQuoteDraftResult({
        lead_id: "lead-3",
        agent_run_id: "run-3",
        quote: {
          currency: "HKD",
          total_value: 20000,
          line_items: [
            {
              id: "line-1",
              service: "Retainer",
              description: "Monthly support",
              qty: 1,
              unit_price: 20000,
            },
          ],
        },
        create_send_approval: true,
        confidence_score: 0.73,
      }),
    ).resolves.toEqual({
      quoteId: "quote-1",
      approvalId: "approval-2",
    });

    expect(mocks.createQuoteMock).not.toHaveBeenCalled();
    expect(mocks.createApprovalMock).not.toHaveBeenCalled();
    expect(mocks.updateAgentRunResultMock).not.toHaveBeenCalled();
    expect(mocks.createActivityLogMock).not.toHaveBeenCalled();
  });

  it("writes relationship intelligence results atomically and records signal output", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "relationship_intelligence",
      id: "run-9",
      status: "running",
      output_data: null,
      subject_type: "account",
      subject_id: "account-9",
    });
    mocks.upsertRelationshipSignalsMock.mockResolvedValue([
      {
        id: "signal-1",
        account_id: "account-9",
        signal_type: "missing_decision_maker",
        severity: "high",
        title: "Decision maker missing",
        reason: "No decision maker is mapped.",
        suggested_action: "Identify one.",
        source: "ai",
        dedupe_key: "missing-decision-maker",
      },
    ]);

    await expect(
      writeRelationshipIntelligenceResult({
        account_id: "account-9",
        agent_run_id: "run-9",
        output_summary: "Analyzed relationship health.",
        next_action: "Book an executive alignment call.",
        signals: [
          {
            signal_type: "missing_decision_maker",
            severity: "high",
            title: "Decision maker missing",
            reason: "No decision maker is mapped.",
            suggested_action: "Identify one.",
            dedupe_key: "missing-decision-maker",
          },
        ],
        confidence_score: 0.81,
        model_used: "model-y",
      }),
    ).resolves.toEqual({
      applied: true,
      signalCount: 1,
    });

    expect(mocks.transactionMock).toHaveBeenCalledTimes(1);
    expect(mocks.updateAccountMock).toHaveBeenCalledWith(
      "account-9",
      expect.objectContaining({
        next_action: "Book an executive alignment call.",
        last_activity_at: expect.any(String),
      }),
      mocks.fakeDb,
    );
    expect(mocks.upsertRelationshipSignalsMock).toHaveBeenCalledWith(
      "account-9",
      [
        expect.objectContaining({
          account_id: "account-9",
          source: "ai",
          signal_type: "missing_decision_maker",
        }),
      ],
      mocks.fakeDb,
    );
    expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
      "run-9",
      expect.objectContaining({
        status: "completed",
        output_summary: "Analyzed relationship health.",
        confidence_score: 0.81,
        human_review_required: false,
        model_used: "model-y",
        output_data: {
          next_action: "Book an executive alignment call.",
          signals: expect.any(Array),
        },
      }),
      mocks.fakeDb,
    );
    expect(mocks.createActivityLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actor_name: "Relationship Intelligence Agent",
        object_type: "account",
        object_id: "account-9",
        action: "analyzed account relationship",
      }),
      mocks.fakeDb,
    );
  });

  it("treats completed relationship intelligence writebacks as idempotent", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "relationship_intelligence",
      id: "run-9",
      status: "completed",
      output_data: { signals: [] },
      subject_type: "account",
      subject_id: "account-9",
    });

    await expect(
      writeRelationshipIntelligenceResult({
        account_id: "account-9",
        agent_run_id: "run-9",
        output_summary: "Analyzed relationship health.",
        next_action: null,
        signals: [],
        confidence_score: 0.81,
      }),
    ).resolves.toEqual({
      applied: true,
    });

    expect(mocks.updateAccountMock).not.toHaveBeenCalled();
    expect(mocks.upsertRelationshipSignalsMock).not.toHaveBeenCalled();
    expect(mocks.updateAgentRunResultMock).not.toHaveBeenCalled();
    expect(mocks.createActivityLogMock).not.toHaveBeenCalled();
  });

  it("rejects relationship intelligence writebacks for a mismatched account run before writes", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "relationship_intelligence",
      id: "run-9",
      status: "running",
      output_data: null,
      subject_type: "account",
      subject_id: "account-22",
    });

    await expect(
      writeRelationshipIntelligenceResult({
        account_id: "account-9",
        agent_run_id: "run-9",
        output_summary: "Analyzed relationship health.",
        next_action: "Book an executive alignment call.",
        signals: [],
        confidence_score: 0.81,
      }),
    ).rejects.toThrow("Agent run does not belong to this account");

    expect(mocks.updateAccountMock).not.toHaveBeenCalled();
    expect(mocks.upsertRelationshipSignalsMock).not.toHaveBeenCalled();
    expect(mocks.updateAgentRunResultMock).not.toHaveBeenCalled();
    expect(mocks.createActivityLogMock).not.toHaveBeenCalled();
  });

  // n8n supplies the run id and the subject id as two independent fields. Only the
  // relationship-intelligence writeback used to check that they agree, so a mis-wired workflow
  // could write one lead's qualification onto another lead's record.
  // The workflow relays whatever the model returned, so what lands in the column has to be
  // coerced here rather than trusted — the lead Insights tab reads `.service_interest.map(...)`
  // off it directly.
  it("rejects unrelated qualification output without inventing a successful score", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "qualify_lead",
      id: "run-1",
      status: "running",
      output_data: null,
      subject_type: "lead",
      subject_id: "lead-1",
    });

    await expect(
      writeQualificationResult({
        lead_id: "lead-1",
        agent_run_id: "run-1",
        qualification_data: { notes: "looks good" },
        lead_score: 60,
        output_summary: "Model went off-script",
        confidence_score: 0.9,
      }),
    ).rejects.toThrow("INVALID_AI_OUTPUT");
    expect(mocks.updateLeadMock).not.toHaveBeenCalled();
    expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({
        status: "failed",
        outcome_code: "invalid_output",
        output_data: { invalid_output_code: "INVALID_AI_OUTPUT" },
      }),
      mocks.fakeDb,
    );
  });

  it("rejects a qualification writeback whose run belongs to a different lead", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "qualify_lead",
      id: "run-1",
      status: "running",
      output_data: null,
      subject_type: "lead",
      subject_id: "lead-999",
    });

    await expect(
      writeQualificationResult({
        lead_id: "lead-1",
        agent_run_id: "run-1",
        qualification_data: { ...validQualification, fit: "high" },
        lead_score: 82,
        output_summary: "Strong fit",
        confidence_score: 0.9,
      }),
    ).rejects.toThrow("Agent run does not belong to this lead");

    expect(mocks.updateLeadMock).not.toHaveBeenCalled();
    expect(mocks.updateAgentRunResultMock).not.toHaveBeenCalled();
  });

  it("rejects a reply draft writeback whose run belongs to a different lead", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "draft_reply",
      id: "run-2",
      status: "running",
      output_data: null,
      subject_type: "lead",
      subject_id: "lead-999",
    });

    await expect(
      writeReplyDraftResult({
        lead_id: "lead-2",
        agent_run_id: "run-2",
        draft_message: "Here is a draft reply",
        context_summary: "Review before sending",
        confidence_score: 0.61,
      }),
    ).rejects.toThrow("Agent run does not belong to this lead");

    expect(mocks.createApprovalMock).not.toHaveBeenCalled();
  });

  it("rejects a quote draft writeback whose run belongs to a different lead", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "draft_quote",
      id: "run-3",
      status: "running",
      output_data: null,
      subject_type: "lead",
      subject_id: "lead-999",
    });

    await expect(
      writeQuoteDraftResult({
        lead_id: "lead-3",
        agent_run_id: "run-3",
        quote: { currency: "HKD", total_value: 20000, line_items: [] },
        create_send_approval: false,
        confidence_score: 0.73,
      }),
    ).rejects.toThrow("Agent run does not belong to this lead");

    expect(mocks.createQuoteMock).not.toHaveBeenCalled();
  });

  it("rejects a renewal risk writeback whose run belongs to a different engagement", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "score_renewal_risk",
      id: "run-4",
      status: "running",
      output_data: null,
      subject_type: "engagement",
      subject_id: "engagement-999",
    });

    await expect(
      writeScoreRenewalRiskResult({
        engagement_id: "engagement-4",
        agent_run_id: "run-4",
        health_score: 42,
        renewal_risk: "high",
        risk_reasoning: "Usage collapsed",
        suggested_next_action: "Escalate to CS lead",
        confidence: 0.8,
        output_summary: "High risk",
      }),
    ).rejects.toThrow("Agent run does not belong to this engagement");

    expect(mocks.applyEngagementScoreMock).not.toHaveBeenCalled();
    expect(mocks.createApprovalMock).not.toHaveBeenCalled();
  });

  it("replays a completed qualification writeback without touching the lead", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "qualify_lead",
      id: "run-1",
      status: "completed",
      output_data: { fit: "high" },
      subject_type: "lead",
      subject_id: "lead-1",
    });

    await writeQualificationResult({
      lead_id: "lead-1",
      agent_run_id: "run-1",
      qualification_data: { ...validQualification, fit: "low" },
      lead_score: 10,
      output_summary: "Replayed",
      confidence_score: 0.2,
    });

    expect(mocks.updateLeadMock).not.toHaveBeenCalled();
    expect(mocks.updateAgentRunResultMock).not.toHaveBeenCalled();
    expect(mocks.createActivityLogMock).not.toHaveBeenCalled();
  });

  // `qualification_data` is model output relayed by n8n, so it may raise the review bar but
  // never lower it below what the confidence threshold already demands.
  it("keeps human review required when the model asks to skip it below the confidence floor", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "qualify_lead",
      id: "run-1",
      status: "running",
      output_data: null,
      subject_type: "lead",
      subject_id: "lead-1",
    });

    await writeQualificationResult({
      lead_id: "lead-1",
      agent_run_id: "run-1",
      qualification_data: { ...validQualification, human_review_required: false },
      lead_score: 40,
      output_summary: "Model says no review needed",
      confidence_score: 0.2,
    });

    expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ human_review_required: true }),
      mocks.fakeDb,
    );
  });

  it("still lets the model raise the review bar above the confidence floor", async () => {
    mocks.getAgentRunForUpdateMock.mockResolvedValue({
      workflow_type: "qualify_lead",
      id: "run-1",
      status: "running",
      output_data: null,
      subject_type: "lead",
      subject_id: "lead-1",
    });

    await writeQualificationResult({
      lead_id: "lead-1",
      agent_run_id: "run-1",
      qualification_data: { ...validQualification, human_review_required: true },
      lead_score: 95,
      output_summary: "Confident but wants a look",
      confidence_score: 0.99,
    });

    expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ human_review_required: true }),
      mocks.fakeDb,
    );
  });

  // Pinned before `human_approval` became the gate on parking. Every assertion below is true of
  // the code as it stood beforehand, so the refactor that makes the catalogue flag load-bearing
  // is provably invisible: these pass unchanged on both sides of it. A failure here means
  // behaviour moved, not that the pin was wrong.
  describe("which writebacks park a run in waiting_approval", () => {
    it("completes a qualification run outright and never parks it", async () => {
      mocks.getAgentRunForUpdateMock.mockResolvedValue({
        workflow_type: "qualify_lead",
        id: "run-p1",
        status: "running",
        output_data: null,
        subject_type: "lead",
        subject_id: "lead-p1",
      });

      await writeQualificationResult({
        lead_id: "lead-p1",
        agent_run_id: "run-p1",
        qualification_data: { ...validQualification, confidence: 0.9 },
        lead_score: 80,
        output_summary: "Qualified",
        confidence_score: 0.9,
      });

      expect(mocks.createApprovalMock).not.toHaveBeenCalled();
      expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
        "run-p1",
        expect.objectContaining({ status: "completed" }),
        mocks.fakeDb,
      );
    });

    // Confidence sits at the ceiling on purpose: the reply draft parks on nothing but the fact
    // that it is a reply draft.
    it("parks every reply draft run, whatever the confidence", async () => {
      mocks.getAgentRunForUpdateMock.mockResolvedValue({
        workflow_type: "draft_reply",
        id: "run-p2",
        status: "running",
        output_data: null,
        subject_type: "lead",
        subject_id: "lead-p2",
      });
      mocks.createApprovalMock.mockResolvedValue({ id: "approval-p2" });

      await expect(
        writeReplyDraftResult({
          lead_id: "lead-p2",
          agent_run_id: "run-p2",
          draft_message: "Here is a draft reply",
          context_summary: "Review before sending",
          confidence_score: 0.99,
        }),
      ).resolves.toBe("approval-p2");

      expect(mocks.createApprovalMock).toHaveBeenCalledWith(
        expect.objectContaining({ approval_type: "message_send" }),
        mocks.fakeDb,
      );
      expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
        "run-p2",
        expect.objectContaining({ status: "waiting_approval", human_review_required: true }),
        mocks.fakeDb,
      );
    });

    it("leaves the quote editable for business unit selection before send approval", async () => {
      mocks.getAgentRunForUpdateMock.mockResolvedValue({
        workflow_type: "draft_quote",
        id: "run-p3",
        status: "running",
        output_data: null,
        subject_type: "lead",
        subject_id: "lead-p3",
      });
      mocks.createQuoteMock.mockResolvedValue({ id: "quote-p3" });
      mocks.createApprovalMock.mockResolvedValue({ id: "approval-p3" });

      await expect(
        writeQuoteDraftResult({
          lead_id: "lead-p3",
          agent_run_id: "run-p3",
          quote: {
            currency: "HKD",
            total_value: 20000,
            line_items: [
              {
                id: "line-1",
                service: "Retainer",
                description: "Monthly support",
                qty: 1,
                unit_price: 20000,
              },
            ],
          },
          create_send_approval: true,
          confidence_score: 0.73,
        }),
      ).resolves.toEqual({ quoteId: "quote-p3", approvalId: null });

      expect(mocks.createApprovalMock).not.toHaveBeenCalled();
      expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
        "run-p3",
        expect.objectContaining({ status: "completed", human_review_required: false }),
        mocks.fakeDb,
      );
    });

    it("completes a quote draft run when no send approval is asked for", async () => {
      mocks.getAgentRunForUpdateMock.mockResolvedValue({
        workflow_type: "draft_quote",
        id: "run-p4",
        status: "running",
        output_data: null,
        subject_type: "lead",
        subject_id: "lead-p4",
      });
      mocks.createQuoteMock.mockResolvedValue({ id: "quote-p4" });

      await expect(
        writeQuoteDraftResult({
          lead_id: "lead-p4",
          agent_run_id: "run-p4",
          quote: {
            currency: "HKD",
            total_value: 20000,
            line_items: [
              {
                id: "line-1",
                service: "Retainer",
                description: "Monthly support",
                qty: 1,
                unit_price: 20000,
              },
            ],
          },
          create_send_approval: false,
          confidence_score: 0.73,
        }),
      ).resolves.toEqual({ quoteId: "quote-p4", approvalId: null });

      expect(mocks.createApprovalMock).not.toHaveBeenCalled();
      expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
        "run-p4",
        expect.objectContaining({ status: "completed", human_review_required: false }),
        mocks.fakeDb,
      );
    });

    it("parks a renewal risk run only when it raises the risk to high", async () => {
      mocks.getAgentRunForUpdateMock.mockResolvedValue({
        workflow_type: "score_renewal_risk",
        id: "run-p5",
        status: "running",
        output_data: null,
        subject_type: "engagement",
        subject_id: "engagement-p5",
      });
      mocks.getEngagementMock.mockResolvedValue({ id: "engagement-p5", renewal_risk: "medium" });
      mocks.createApprovalMock.mockResolvedValue({ id: "approval-p5" });

      await expect(
        writeScoreRenewalRiskResult({
          engagement_id: "engagement-p5",
          agent_run_id: "run-p5",
          health_score: 42,
          renewal_risk: "high",
          risk_reasoning: "Usage collapsed",
          suggested_next_action: "Escalate to CS lead",
          confidence: 0.8,
          output_summary: "High risk",
        }),
      ).resolves.toEqual({ applied: false, approvalId: "approval-p5" });

      expect(mocks.createApprovalMock).toHaveBeenCalledWith(
        expect.objectContaining({ approval_type: "cs_risk_review" }),
        mocks.fakeDb,
      );
      // The score is withheld until a human agrees, which is the point of parking.
      expect(mocks.applyEngagementScoreMock).not.toHaveBeenCalled();
      expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
        "run-p5",
        expect.objectContaining({ status: "waiting_approval", human_review_required: true }),
        mocks.fakeDb,
      );
    });

    it("completes a renewal risk run that does not raise the risk to high", async () => {
      mocks.getAgentRunForUpdateMock.mockResolvedValue({
        workflow_type: "score_renewal_risk",
        id: "run-p6",
        status: "running",
        output_data: null,
        subject_type: "engagement",
        subject_id: "engagement-p6",
      });
      mocks.getEngagementMock.mockResolvedValue({ id: "engagement-p6", renewal_risk: "high" });

      await expect(
        writeScoreRenewalRiskResult({
          engagement_id: "engagement-p6",
          agent_run_id: "run-p6",
          health_score: 42,
          renewal_risk: "high",
          risk_reasoning: "Still bad, already known",
          suggested_next_action: "Keep the weekly check-in",
          confidence: 0.8,
          output_summary: "High risk, unchanged",
        }),
      ).resolves.toEqual({ applied: true });

      expect(mocks.createApprovalMock).not.toHaveBeenCalled();
      expect(mocks.applyEngagementScoreMock).toHaveBeenCalled();
      expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
        "run-p6",
        expect.objectContaining({ status: "completed", human_review_required: false }),
        mocks.fakeDb,
      );
    });

    it("completes a relationship intelligence run and never parks it", async () => {
      mocks.getAgentRunForUpdateMock.mockResolvedValue({
        workflow_type: "relationship_intelligence",
        id: "run-p7",
        status: "running",
        output_data: null,
        subject_type: "account",
        subject_id: "account-p7",
      });
      mocks.upsertRelationshipSignalsMock.mockResolvedValue([]);
      mocks.governedEnabledMock.mockReturnValue(true);

      await expect(
        writeRelationshipIntelligenceResult({
          account_id: "account-p7",
          agent_run_id: "run-p7",
          output_summary: "Analyzed relationship health.",
          next_action: "Book an executive alignment call.",
          signals: [],
          confidence_score: 0.81,
        }),
      ).resolves.toEqual({ applied: true, signalCount: 0 });

      expect(mocks.createApprovalMock).not.toHaveBeenCalled();
      expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
        "run-p7",
        expect.objectContaining({ status: "completed", human_review_required: false }),
        mocks.fakeDb,
      );
    });
  });

  // Telemetry reached one writeback of five. A metric collected for a fifth of the fleet is
  // worse than none, because a total over it looks complete.
  describe("every writeback forwards tokens_used and model_used to the run row", () => {
    it("writeReplyDraftResult forwards tokens_used and model_used to the run row", async () => {
      mocks.getAgentRunForUpdateMock.mockResolvedValue({
        workflow_type: "draft_reply",
        id: "run-tok-2",
        status: "running",
        output_data: null,
        subject_type: "lead",
        subject_id: "lead-tok-2",
      });
      mocks.createApprovalMock.mockResolvedValue({ id: "approval-tok-2" });

      await writeReplyDraftResult({
        lead_id: "lead-tok-2",
        agent_run_id: "run-tok-2",
        draft_message: "Here is a draft reply",
        context_summary: "Review before sending",
        confidence_score: 0.61,
        tokens_used: 4242,
        model_used: "anthropic/claude-sonnet-4-6",
      });

      expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
        "run-tok-2",
        expect.objectContaining({
          tokens_used: 4242,
          model_used: "anthropic/claude-sonnet-4-6",
        }),
        mocks.fakeDb,
      );
    });

    it("writeQuoteDraftResult forwards tokens_used and model_used to the run row", async () => {
      mocks.getAgentRunForUpdateMock.mockResolvedValue({
        workflow_type: "draft_quote",
        id: "run-tok-3",
        status: "running",
        output_data: null,
        subject_type: "lead",
        subject_id: "lead-tok-3",
      });
      mocks.createQuoteMock.mockResolvedValue({ id: "quote-tok-3" });

      await writeQuoteDraftResult({
        lead_id: "lead-tok-3",
        agent_run_id: "run-tok-3",
        quote: {
          currency: "HKD",
          total_value: 20000,
          line_items: [
            {
              id: "line-1",
              service: "Retainer",
              description: "Monthly support",
              qty: 1,
              unit_price: 20000,
            },
          ],
        },
        create_send_approval: false,
        context_summary: "Draft quote created.",
        confidence_score: 0.73,
        tokens_used: 4242,
        model_used: "anthropic/claude-sonnet-4-6",
      });

      expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
        "run-tok-3",
        expect.objectContaining({
          tokens_used: 4242,
          model_used: "anthropic/claude-sonnet-4-6",
        }),
        mocks.fakeDb,
      );
    });

    it("writeScoreRenewalRiskResult forwards tokens_used to the run row", async () => {
      mocks.getAgentRunForUpdateMock.mockResolvedValue({
        workflow_type: "score_renewal_risk",
        id: "run-tok-4",
        status: "running",
        output_data: null,
        subject_type: "engagement",
        subject_id: "engagement-tok-4",
      });
      mocks.getEngagementMock.mockResolvedValue({ id: "engagement-tok-4", renewal_risk: "medium" });

      await writeScoreRenewalRiskResult({
        engagement_id: "engagement-tok-4",
        agent_run_id: "run-tok-4",
        health_score: 70,
        renewal_risk: "medium",
        risk_reasoning: "Stable usage",
        suggested_next_action: "Keep monitoring",
        confidence: 0.8,
        output_summary: "Medium risk",
        tokens_used: 4242,
        model_used: "anthropic/claude-sonnet-4-6",
      });

      expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
        "run-tok-4",
        expect.objectContaining({
          tokens_used: 4242,
          model_used: "anthropic/claude-sonnet-4-6",
        }),
        mocks.fakeDb,
      );
    });

    it("writeRelationshipIntelligenceResult forwards tokens_used to the run row", async () => {
      mocks.getAgentRunForUpdateMock.mockResolvedValue({
        workflow_type: "relationship_intelligence",
        id: "run-tok-5",
        status: "running",
        output_data: null,
        subject_type: "account",
        subject_id: "account-tok-5",
      });
      mocks.upsertRelationshipSignalsMock.mockResolvedValue([]);
      mocks.governedEnabledMock.mockReturnValue(true);

      await writeRelationshipIntelligenceResult({
        account_id: "account-tok-5",
        agent_run_id: "run-tok-5",
        output_summary: "Analyzed relationship health.",
        next_action: null,
        signals: [],
        confidence_score: 0.81,
        tokens_used: 4242,
        model_used: "anthropic/claude-sonnet-4-6",
      });

      expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
        "run-tok-5",
        expect.objectContaining({
          tokens_used: 4242,
          model_used: "anthropic/claude-sonnet-4-6",
        }),
        mocks.fakeDb,
      );
    });
    it("stores provider-reported usage without inventing cost when absent", async () => {
      mocks.getAgentRunForUpdateMock.mockResolvedValue({
        workflow_type: "relationship_intelligence",
        id: "run-usage",
        status: "running",
        output_data: null,
        subject_type: "account",
        subject_id: "account-usage",
      });
      mocks.upsertRelationshipSignalsMock.mockResolvedValue([]);
      mocks.governedEnabledMock.mockReturnValue(true);
      await writeRelationshipIntelligenceResult({
        account_id: "account-usage",
        agent_run_id: "run-usage",
        output_summary: "Analyzed relationship health.",
        next_action: null,
        signals: [],
        confidence_score: 0.81,
        usage: {
          inputTokens: 17,
          outputTokens: 8,
          totalTokens: 25,
          source: "openrouter",
        },
      });
      expect(mocks.updateAgentRunResultMock).toHaveBeenCalledWith(
        "run-usage",
        expect.objectContaining({
          tokens_used: 25,
          usage_data: expect.objectContaining({
            inputTokens: 17,
            outputTokens: 8,
            totalTokens: 25,
            cost: null,
            source: "openrouter",
          }),
        }),
        mocks.fakeDb,
      );
    });
  });

  // Two agents have no parking path at all, so `human_approval` has nothing to gate for them
  // and setting it would be a claim the writeback cannot honour. Pinned here rather than left
  // to a code comment: the flag is what `/agents/$name` shows an operator.
  describe("agents whose writebacks have no parking path", () => {
    it.each([
      ["qualify_lead", "the score is advisory and the run always completes"],
      ["relationship_intelligence", "signals are surfaced, not withheld pending a human"],
    ])("keeps human_approval false for %s", (workflowType, why) => {
      const agent = AGENT_DEFINITIONS.find((a) => a.workflow_type === workflowType);
      expect(agent).toBeDefined();
      expect(
        agent?.human_approval,
        `${workflowType} cannot park a run — ${why}. Setting human_approval would show an ` +
          `operator a control that does nothing; give the writeback a parking path first.`,
      ).toBe(false);
    });
  });
});
