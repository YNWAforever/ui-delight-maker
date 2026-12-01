import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryOne: vi.fn(),
  createActivityLog: vi.fn(),
  governedEnabled: vi.fn(),
}));

vi.mock("@/server/db/neon.server", () => ({
  queryOne: mocks.queryOne,
}));

vi.mock("@/server/repositories/activity-logs", () => ({
  createActivityLog: mocks.createActivityLog,
}));

vi.mock("@/server/workflows/governed-reply-config.server", () => ({
  isGovernedReplyEnabled: mocks.governedEnabled,
  // The switch alone is the acceptance gate; the worker URL is irrelevant to a delivered draft.
  getGovernedReplyDispatchConfig: () => null,
}));

import type { HumanApproval } from "@/lib/types";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import type { Queryable } from "@/server/db/neon.server";
import { finalizeReplyDraftReviewInTransaction } from "@/server/commands/reply-draft-review.server";

const APPROVAL_ID = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "22222222-2222-4222-8222-222222222222";
const LEAD_ID = "33333333-3333-4333-8333-333333333333";
const PROPOSAL_ID = "44444444-4444-4444-8444-444444444444";
const ATTEMPT_ID = "55555555-5555-4555-8555-555555555555";
const ORIGINAL_DRAFT = "Hi Ada, thanks for the call. Here is what we agreed.";

const reviewer = {
  actor: {
    profileId: "reviewer-1",
    role: "manager",
    status: "active",
    managedDepartmentIds: [],
    managedTeamIds: [],
    directReportIds: [],
  },
  session: { profile: { id: "reviewer-1" } },
  overrides: [],
  now: new Date(),
} as unknown as RequestAuthorization;

function approval(overrides: Partial<HumanApproval> = {}): HumanApproval {
  return {
    id: APPROVAL_ID,
    agent_run_id: RUN_ID,
    approval_type: "reply_draft_review",
    requested_by: "Reply Draft Agent",
    requested_by_profile_id: null,
    assigned_to: null,
    status: "approved",
    row_version: 1,
    superseded_by: null,
    context_data: {
      lead_id: LEAD_ID,
      draft_message: ORIGINAL_DRAFT,
      confidence_score: 0.72,
      risk_notes: ["Mentions a tight timeline"],
      governed_reply_proposal_id: PROPOSAL_ID,
      attempt_id: ATTEMPT_ID,
      context_summary: "Review before the follow-up call",
    },
    context_summary: "Review before the follow-up call",
    reviewer_notes: null,
    decided_at: "2026-12-02T00:00:00.000Z",
    created_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function runEvidence(overrides: Record<string, unknown> = {}) {
  return {
    status: "completed",
    workflow_type: "draft_reply",
    subject_type: "lead",
    subject_id: LEAD_ID,
    attempt_id: ATTEMPT_ID,
    proposal_id: PROPOSAL_ID,
    approval_id: APPROVAL_ID,
    draft_message: ORIGINAL_DRAFT,
    ...overrides,
  };
}

function fakeDb() {
  return {
    query: vi.fn().mockResolvedValue({ rows: [{ id: RUN_ID }] }),
  } as unknown as Queryable & { query: ReturnType<typeof vi.fn> };
}

async function expectAdminError(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => {
      throw new Error("Expected the command to reject");
    },
    (rejection: unknown) => rejection,
  );
  expect(error).toMatchObject({ name: "AdminError", code });
}

let db: ReturnType<typeof fakeDb>;

beforeEach(() => {
  vi.clearAllMocks();
  db = fakeDb();
  mocks.queryOne.mockResolvedValue(runEvidence());
  mocks.governedEnabled.mockReturnValue(true);
});

describe("finalizeReplyDraftReviewInTransaction", () => {
  it("records the unchanged agent draft as accepted and logs ids only", async () => {
    await finalizeReplyDraftReviewInTransaction(db, approval(), reviewer);

    expect(db.query).toHaveBeenCalledTimes(1);
    const [sql, values] = db.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("update agent_runs");
    expect(sql).toContain("attempt_id=$8");
    expect(sql).toContain("input_data->>'governed_reply_proposal_id'=$9");
    expect(values).toEqual([
      RUN_ID,
      APPROVAL_ID,
      ORIGINAL_DRAFT,
      false,
      "reviewer-1",
      expect.any(String),
      LEAD_ID,
      ATTEMPT_ID,
      PROPOSAL_ID,
      ORIGINAL_DRAFT,
    ]);
    expect(mocks.createActivityLog).toHaveBeenCalledTimes(1);
    const log = mocks.createActivityLog.mock.calls[0][0] as { diff_data: unknown };
    expect(log.diff_data).toEqual({
      approval_id: APPROVAL_ID,
      agent_run_id: RUN_ID,
      governed_reply_proposal_id: PROPOSAL_ID,
      attempt_id: ATTEMPT_ID,
      final_draft_edited: false,
    });
    // Customer text is never copied into the audit trail.
    expect(JSON.stringify(log)).not.toContain(ORIGINAL_DRAFT);
  });

  it("records an edited draft with an edited flag and no text in the log", async () => {
    const edited = "Hi Ada - thanks again. Confirming Friday at 3pm.";
    await finalizeReplyDraftReviewInTransaction(db, approval(), reviewer, edited);

    const [, values] = db.query.mock.calls[0] as [string, unknown[]];
    expect(values[2]).toBe(edited);
    expect(values[3]).toBe(true);
    const log = mocks.createActivityLog.mock.calls[0][0] as { diff_data: unknown };
    expect(log.diff_data).toMatchObject({ final_draft_edited: true });
    expect(JSON.stringify(log)).not.toContain(edited);
    expect(JSON.stringify(log)).not.toContain(ORIGINAL_DRAFT);
  });

  it.each([
    [
      "run no longer awaiting the decision",
      () => mocks.queryOne.mockResolvedValue(runEvidence({ status: "waiting_approval" })),
    ],
    [
      "run belongs to another workflow",
      () => mocks.queryOne.mockResolvedValue(runEvidence({ workflow_type: "qualify_lead" })),
    ],
    [
      "run belongs to another lead",
      () => mocks.queryOne.mockResolvedValue(runEvidence({ subject_id: "another-lead" })),
    ],
    [
      "run attempt differs",
      () => mocks.queryOne.mockResolvedValue(runEvidence({ attempt_id: "another-attempt" })),
    ],
    [
      "proposal marker differs",
      () => mocks.queryOne.mockResolvedValue(runEvidence({ proposal_id: "another-proposal" })),
    ],
    [
      "run carries another approval",
      () => mocks.queryOne.mockResolvedValue(runEvidence({ approval_id: "another-approval" })),
    ],
    [
      "run draft text differs",
      () => mocks.queryOne.mockResolvedValue(runEvidence({ draft_message: "Different draft" })),
    ],
    ["run is gone", () => mocks.queryOne.mockResolvedValue(null)],
  ])("fails closed when the %s", async (_label, arrange) => {
    arrange();
    await expectAdminError(
      finalizeReplyDraftReviewInTransaction(db, approval(), reviewer, "edited reply"),
      "CONFLICT",
    );
    expect(db.query).not.toHaveBeenCalled();
    expect(mocks.createActivityLog).not.toHaveBeenCalled();
  });

  it.each([
    ["the original draft is missing", { draft_message: "" }, "edited reply"],
    [
      "the governed proposal marker is malformed",
      { governed_reply_proposal_id: "not-a-uuid" },
      "edited reply",
    ],
    ["the attempt is missing", { attempt_id: null }, "edited reply"],
    ["the bound lead is missing", { lead_id: null }, undefined],
  ])("refuses to repair a review when %s", async (_label, contextPatch, finalDraftMessage) => {
    await expectAdminError(
      finalizeReplyDraftReviewInTransaction(
        db,
        approval({ context_data: { ...(approval().context_data as object), ...contextPatch } }),
        reviewer,
        finalDraftMessage,
      ),
      "CONFLICT",
    );
    expect(db.query).not.toHaveBeenCalled();
    expect(mocks.createActivityLog).not.toHaveBeenCalled();
  });

  it("requires a final draft when the reviewer supplied an unusable one", async () => {
    await expectAdminError(
      finalizeReplyDraftReviewInTransaction(db, approval(), reviewer, "   "),
      "VALIDATION_FAILED",
    );
    expect(db.query).not.toHaveBeenCalled();
  });

  it("preserves a long original as evidence and lets the reviewer shorten it to the limit", async () => {
    const longOriginal = "d".repeat(20_001);
    mocks.queryOne.mockResolvedValue(runEvidence({ draft_message: longOriginal }));
    const shortened = "Short final reply";

    await finalizeReplyDraftReviewInTransaction(
      db,
      approval({
        context_data: { ...(approval().context_data as object), draft_message: longOriginal },
      }),
      reviewer,
      shortened,
    );

    const [, values] = db.query.mock.calls[0] as [string, unknown[]];
    expect(values[2]).toBe(shortened);
    expect(values[3]).toBe(true);
    expect(values[9]).toBe(longOriginal);
    expect(JSON.stringify(mocks.createActivityLog.mock.calls[0][0])).not.toContain(longOriginal);
  });

  it("refuses to accept a long original unchanged because the final text is bounded", async () => {
    const longOriginal = "d".repeat(20_001);
    mocks.queryOne.mockResolvedValue(runEvidence({ draft_message: longOriginal }));

    await expectAdminError(
      finalizeReplyDraftReviewInTransaction(
        db,
        approval({
          context_data: { ...(approval().context_data as object), draft_message: longOriginal },
        }),
        reviewer,
      ),
      "VALIDATION_FAILED",
    );
    expect(db.query).not.toHaveBeenCalled();
  });

  it("accepts a delivered draft while the sandbox is enabled even without a worker URL", async () => {
    await finalizeReplyDraftReviewInTransaction(db, approval(), reviewer, "reviewed reply");
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(mocks.createActivityLog).toHaveBeenCalledTimes(1);
  });

  it("does nothing for a rejected review and refuses a final draft on it", async () => {
    await finalizeReplyDraftReviewInTransaction(db, approval({ status: "rejected" }), reviewer);
    expect(db.query).not.toHaveBeenCalled();
    expect(mocks.createActivityLog).not.toHaveBeenCalled();

    await expectAdminError(
      finalizeReplyDraftReviewInTransaction(
        db,
        approval({ status: "rejected" }),
        reviewer,
        "edited reply",
      ),
      "VALIDATION_FAILED",
    );
  });

  it("refuses a final draft for any other approval type", async () => {
    await finalizeReplyDraftReviewInTransaction(
      db,
      approval({ approval_type: "message_send" }),
      reviewer,
    );
    expect(db.query).not.toHaveBeenCalled();

    await expectAdminError(
      finalizeReplyDraftReviewInTransaction(
        db,
        approval({ approval_type: "message_send" }),
        reviewer,
        "edited reply",
      ),
      "VALIDATION_FAILED",
    );
  });

  it("fails closed when the guarded update no longer matches the run", async () => {
    (db.query as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ rows: [] });
    await expectAdminError(
      finalizeReplyDraftReviewInTransaction(db, approval(), reviewer),
      "CONFLICT",
    );
    expect(mocks.createActivityLog).not.toHaveBeenCalled();
  });

  it("refuses to accept a draft while the sandbox switch is disabled but still closes a rejection", async () => {
    mocks.governedEnabled.mockReturnValue(false);

    await expectAdminError(
      finalizeReplyDraftReviewInTransaction(db, approval(), reviewer, "edited reply"),
      "CONFLICT",
    );
    expect(mocks.queryOne).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
    expect(mocks.createActivityLog).not.toHaveBeenCalled();

    // Closing a review is not a sandbox action and stays available while dispatch is off.
    await finalizeReplyDraftReviewInTransaction(db, approval({ status: "rejected" }), reviewer);
    expect(db.query).not.toHaveBeenCalled();
    expect(mocks.createActivityLog).not.toHaveBeenCalled();
  });
});
