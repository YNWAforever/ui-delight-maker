import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { scheduleStatus, incidentReport } from "../maintenance.server";
import { simulatedExplanation, explanationConfig } from "../deepseek.server";
import { rules, type Rule } from "@/lib/native-ops";

it("simulates all nine rule explanations without arming paid inference", () => {
  expect(
    explanationConfig({
      CLIENTOPS_NATIVE_OPS: "true",
      APP_BASE_URL: "https://clientops-uat-20260930.vercel.app",
      CLIENTOPS_OPS_SIMULATE: "true",
      CLIENTOPS_OPS_EXPLAIN: "true",
      CLIENTOPS_OPS_DATA_APPROVED: "rules-only",
      CLIENTOPS_OPS_DAILY_MICROS: "2000",
      DEEPSEEK_API_KEY: "test-only",
    }),
  ).toBeNull();
  for (const rule of Object.keys(rules) as Rule[])
    expect(simulatedExplanation(rule)).toMatch(/^Simulated DeepSeek · .+\.$/);
});
it("reports a missed window after a two-minute grace period and never treats configuration as delivery", () => {
  const t = Date.parse("2026-12-12T14:15:00Z");
  const last = "2026-12-12T14:00:20Z";
  expect(scheduleStatus("health", last, t - 1, "failed").status).toBe("Failed");
  expect(scheduleStatus("health", last, t - 1, "running").status).toBe("Stalled");
  expect(scheduleStatus("health", last, t - 1, "completed").status).toBe("On schedule");
  expect(scheduleStatus("health", null, t).status).toBe("Awaiting first run");
  expect(scheduleStatus("approvals", last, t + 120001).status).toBe("Overdue");
  expect(scheduleStatus("health", last, t).status).toBe("Due");
  expect(scheduleStatus("quality", last, t).next).toBe("2026-12-13T00:00:00.000Z");
});
it("builds a fixed developer brief with no raw identifier, arbitrary labels or release strings", () => {
  const raw = {
    id: "private@test.example",
    role_key: "health" as const,
    state: "failed" as const,
    attempts: 3,
    outcome: "secret value",
  };
  const brief = incidentReport(raw, "host.invalid/secret");
  expect(brief).toContain("worker.server.ts");
  expect(brief).not.toMatch(/secret|private|host.invalid|@/);
  expect(incidentReport({ ...raw, role_key: "client email" as never }, "abc")).toBeNull();
});
it("pins the developer-only OpenCode profile to Go with a deny-all default and a narrow read list", () => {
  const profile = readFileSync(".opencode/agents/clientops-maintenance.md", "utf8");
  expect(profile).toContain("model: opencode-go/deepseek-v4.1-flash");
  expect(profile).toMatch(/action: "\*"\s+resource: "\*"\s+effect: deny/);
  expect(
    profile
      .match(/action: [^\r\n]+/g)
      ?.slice(1)
      .every((line) => line === "action: read"),
  ).toBe(true);
  expect(profile).not.toMatch(/resource: .*\.env|resource: .*\.\.\//);
});
