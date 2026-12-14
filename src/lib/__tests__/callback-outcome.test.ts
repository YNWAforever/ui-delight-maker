import { describe, expect, it } from "vitest";
import { outcomeEffect, outcomeInput } from "../callback-outcome";

describe("callback outcomes", () => {
  it("keeps a single retry actionable on the salesperson's local date", () => {
    const input = outcomeInput.parse({
      outcome: "no_answer",
      summary: "No answer",
      next_date: "2026-12-18",
    });
    expect(outcomeEffect(input, "2026-12-18")).toMatchObject({
      status: "in_progress",
      member: "in_progress",
      due: "2026-12-18",
    });
    expect(() => outcomeEffect(input, "2026-12-19")).toThrow();
  });

  it("completes an interested callback without changing lead state", () => {
    const input = outcomeInput.parse({ outcome: "interested", summary: "Asked for a proposal" });
    expect(outcomeEffect(input, "2026-12-18")).toEqual({
      status: "done",
      member: "completed",
      due: null,
    });
  });

  it("rejects incomplete or contradictory outcomes", () => {
    for (const fields of [
      { outcome: "call_later" },
      { outcome: "interested", currency: "HKD" },
      { outcome: "interested", currency: "HKD", budget: "-1" },
      { outcome: "not_interested", next_date: "2026-12-18" },
      { outcome: "interested", channel: "email" },
      { outcome: "interested", confirmation: true },
    ]) {
      expect(outcomeInput.safeParse({ summary: "Test", ...fields }).success).toBe(false);
    }
  });
});
