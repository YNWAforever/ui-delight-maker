import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const guides = [
  "docs/ai/skills/daily-sales-briefing.md",
  "docs/ai/sales-action-centre-uat.md",
] as const;

const required = [
  "## Daily Guide conversation",
  "at most three",
  "one item at a time",
  "one missing fact at a time",
  "as a request to check",
  "automatically offer the next",
  "changes only the conversation",
  "Show me the rest",
  "without loading it unasked",
  "existing briefing fallback",
  "check_job_sheet_status",
  "exact quotation number",
  "start with the first",
  "still waiting",
  "only when more current items or a next page remain",
  "nothing waiting on the salesperson right now",
];

describe("Sasha Daily Guide operating guidance", () => {
  it.each(guides)("%s carries the guided conversation", (path) => {
    const guidance = readFileSync(path, "utf8");
    for (const phrase of required) expect(guidance).toContain(phrase);
    expect(guidance).toContain("verified owner link, show that exact label and URL once");
    expect(guidance).toContain("persisted stage and matching receipts");
    expect(guidance).toContain("Never describe skipped current items as clear.");
    expect(guidance).toContain(
      "If actions mode is unavailable, say so and use the existing briefing fallback without presenting it as the Daily Guide.",
    );
  });
});
