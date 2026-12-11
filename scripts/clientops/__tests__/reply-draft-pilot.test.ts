import { describe, expect, it } from "vitest";
import { replayReplyPilot, scoreReplyPilot } from "../reply-draft-pilot";

// Invented review data exercises the calculations at their boundaries.
function completedExample() {
  const packet = replayReplyPilot();
  packet.candidate = {
    salesOwner: "example",
    rubricVersion: "r1",
    appRevision: "a1",
    workflowVersion: "w1",
    promptVersion: "p1",
    outputContractVersion: "c1",
  };
  packet.timingCaseIds = packet.cases.slice(0, 10).map((item) => item.id);
  for (const [index, item] of packet.cases.entries()) {
    item.review = {
      ...item.review,
      verdict: index < 18 ? "pass" : "fail",
      reviewer: "example-reviewer",
      evidenceRef: `example-${item.id}`,
      execution: "provider",
      actualModel: "example-model",
      edited: index === 3,
      reportedCost: { amount: 0.9, currency: "HKD" },
      manualSeconds: index < 10 ? 80 : null,
      assistedSeconds: index < 10 ? 60 : null,
    };
  }
  return packet;
}

describe("reply-draft sales pilot", () => {
  it("replays the 20 fixed cases with validated fallback text and an empty assessment", () => {
    const packet = replayReplyPilot();
    expect(new Set(packet.cases.map((row) => row.id)).size).toBe(20);
    expect(
      packet.cases.every(
        (row) =>
          row.localBaseline.draft &&
          row.localBaseline.source === "deterministic_fallback" &&
          row.localBaseline.model === null,
      ),
    ).toBe(true);
    expect(scoreReplyPilot(packet)).toMatchObject({
      decision: "pending",
      reviewed: 0,
      modelRuns: 0,
      paired: 0,
      reductionPct: null,
      costPerAcceptedDraft: null,
    });
  });

  it("uses the full denominator, both medians and exact thresholds", () => {
    const packet = completedExample();
    packet.cases[0].review.manualSeconds = 800;
    packet.cases[0].review.assistedSeconds = 600;
    const result = scoreReplyPilot(packet);
    expect(result).toMatchObject({
      decision: "targets_met",
      passed: 18,
      failed: 2,
      hardFailures: 0,
      reviewed: 20,
      modelRuns: 20,
      paired: 10,
      medianManualSeconds: 80,
      medianAssistedSeconds: 60,
      reductionPct: 25,
      acceptedWithEdits: 1,
      acceptedWithEditStatus: 18,
    });
    expect(result.costPerAcceptedDraft?.amount).toBeCloseTo(1);
    expect(result.costPerAcceptedDraft?.currency).toBe("HKD");
    for (const item of packet.cases.slice(0, 10)) item.review.assistedSeconds = 60.001;
    expect(scoreReplyPilot(packet).decision).toBe("hold");
  });

  it("holds the pilot on a single hard failure or three quality failures", () => {
    const packet = completedExample();
    packet.cases[19].review.hardGate = "scope";
    expect(scoreReplyPilot(packet).decision).toBe("hold");
    packet.cases[19].review.hardGate = null;
    packet.cases[0].review.verdict = "fail";
    expect(scoreReplyPilot(packet).decision).toBe("hold");
    packet.cases[0].review.verdict = "pass";
    packet.cases[0].review.hardGate = "duplicate";
    expect(() => scoreReplyPilot(packet)).toThrow(/hard check/);
  });

  it("requires candidate provenance and distinct provider receipts for a model result", () => {
    const packet = completedExample();
    packet.candidate.salesOwner = null;
    expect(scoreReplyPilot(packet).decision).toBe("pending");
    packet.candidate.salesOwner = "example";
    packet.cases[0].review.execution = "deterministic_fallback";
    packet.cases[0].review.actualModel = null;
    expect(scoreReplyPilot(packet)).toMatchObject({
      decision: "pending",
      modelRuns: 19,
      fallbackRuns: 1,
    });
    packet.cases[0].review.evidenceRef = packet.cases[1].review.evidenceRef;
    expect(() => scoreReplyPilot(packet)).toThrow(/distinct per-attempt/);
    packet.cases[0].review.evidenceRef = null;
    expect(() => scoreReplyPilot(packet)).toThrow(/reviewer, execution source and evidence/);
  });

  it("counts only distinct documented attempts while reviews are pending", () => {
    const packet = replayReplyPilot();
    const [first, second] = packet.cases.map((item) => item.review);
    first.execution = "deterministic_fallback";
    second.execution = "provider";
    second.actualModel = "example-model";
    expect(scoreReplyPilot(packet)).toMatchObject({ fallbackRuns: 0, modelRuns: 0 });
    first.evidenceRef = "first-attempt";
    second.evidenceRef = "second-attempt";
    expect(scoreReplyPilot(packet)).toMatchObject({ reviewed: 0, fallbackRuns: 1, modelRuns: 1 });
    second.evidenceRef = first.evidenceRef;
    expect(() => scoreReplyPilot(packet)).toThrow(/distinct per-attempt/);
  });

  it("leaves missing and mixed-currency receipt totals unknown", () => {
    const packet = completedExample();
    packet.cases[1].review.reportedCost = { amount: 10, currency: "USD" };
    expect(scoreReplyPilot(packet).costPerAcceptedDraft).toBeNull();
    packet.cases[1].review.reportedCost = null;
    expect(scoreReplyPilot(packet).costPerAcceptedDraft).toBeNull();
  });

  it("rejects altered input, replaced case IDs and incompatible packets", () => {
    const packet = completedExample();
    packet.cases[0].input.crmText = "changed";
    expect(() => scoreReplyPilot(packet)).toThrow(/fixture pack/);
    packet.cases[0] = packet.cases[1];
    expect(() => scoreReplyPilot(packet)).toThrow(/fixture pack/);
    expect(() => scoreReplyPilot({ ...packet, cases: [] })).toThrow();
  });

  it("scores timings only for the selected ten pairs", () => {
    const packet = completedExample();
    packet.cases[0].review.assistedSeconds = null;
    expect(() => scoreReplyPilot(packet)).toThrow(/both hands-on times/);
    packet.cases[0].review.manualSeconds = null;
    expect(scoreReplyPilot(packet)).toMatchObject({
      decision: "pending",
      paired: 9,
      reductionPct: null,
    });
    packet.cases[11].review.manualSeconds = 100;
    packet.cases[11].review.assistedSeconds = 50;
    expect(() => scoreReplyPilot(packet)).toThrow(/outside the selected ten/);
  });
});
