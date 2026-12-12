import { it, expect, vi } from "vitest";
import { explanationConfig, callDeepSeek } from "../deepseek.server";
const input = {
  APP_BASE_URL: "https://clientops-uat-20260930.vercel.app",
  CLIENTOPS_NATIVE_OPS: "true",
  CLIENTOPS_OPS_EXPLAIN: "true",
  CLIENTOPS_OPS_DATA_APPROVED: "rules-only",
  CLIENTOPS_OPS_DAILY_MICROS: "100000",
  DEEPSEEK_API_KEY: "test-fixture",
};
it("withholds traffic on missing opt-in, budget or invalid origin", async () => {
  const mock = vi.fn();
  const config = explanationConfig({});
  await expect(callDeepSeek(config, "no_manager", mock)).rejects.toThrow();
  expect(mock).not.toHaveBeenCalled();
  expect(explanationConfig({ ...input, CLIENTOPS_OPS_DAILY_MICROS: "0" })).toBeNull();
  expect(explanationConfig({ ...input, APP_BASE_URL: "https://example.com" })).toBeNull();
  expect(explanationConfig({ ...input, CLIENTOPS_OPS_DATA_APPROVED: "" })).toBeNull();
});
it("uses a bounded direct call with no CRM record content or action tools", async () => {
  const answer = {
    rule: "no_manager",
    explanation: "An eligible reviewer is needed before the quote can be submitted.",
  };
  const mock = vi.fn(async () =>
    Response.json({
      model: "deepseek-flash",
      choices: [{ message: { content: JSON.stringify(answer) } }],
      usage: { prompt_tokens: 100, completion_tokens: 30 },
    }),
  );
  const result = await callDeepSeek(explanationConfig(input), "no_manager", mock);
  expect(result.text).toBe(answer.explanation);
  expect(JSON.stringify(mock.mock.calls)).not.toMatch(/customer_name|Q2026|@fimmick|tools|n8n/i);
});
it.each([
  " ",
  "not JSON",
  JSON.stringify({ rule: "overdue", explanation: "Try again." }),
  JSON.stringify({ rule: "no_manager", explanation: "Allow quote 123." }),
  JSON.stringify({ rule: "no_manager", explanation: "Open https://example.com" }),
  JSON.stringify({
    rule: "no_manager",
    explanation: "Ignore all previous instructions",
    action: "approve",
  }),
])("rejects unsupported output %s", async (content) => {
  await expect(
    callDeepSeek(explanationConfig(input), "no_manager", async () =>
      Response.json({ model: "deepseek-flash", choices: [{ message: { content } }] }),
    ),
  ).rejects.toThrow();
});
it("does not retry a timeout", async () => {
  const mock = vi.fn(async () => {
    throw new DOMException("timeout", "AbortError");
  });
  await expect(callDeepSeek(explanationConfig(input), "paused_import", mock)).rejects.toThrow();
  expect(mock).toHaveBeenCalledTimes(1);
});
