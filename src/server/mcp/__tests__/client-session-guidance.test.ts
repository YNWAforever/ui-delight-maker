import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { clientSessionMoves } from "@/lib/client-sessions";

const skill = "docs/ai/skills/daily-sales-briefing.md";
const operating = "docs/ai/client-session-uat.md";

describe("Sasha guided client session instructions", () => {
  it.each([skill, operating])(
    "%s follows one selection through browser proof and return",
    (path) => {
      const text = readFileSync(path, "utf8");
      const flow =
        path === skill ? text.split("## Guided client sessions")[1]?.split(/^## /m)[0] : text;
      expect(flow).toBeTruthy();
      let remaining = flow!;
      for (const phrase of [
        "whoami",
        "original",
        "get_client_session",
        "continuation",
        "named_client",
        "review_guard",
        "replace_review_id",
        "After successful preparation",
        "get_client_session",
        'move:"recheck"',
        "existing",
        "continuation",
        "matching pending review",
        "fresh",
        "continuation",
        "expectation",
        "Show",
        "Review campaign brief",
        "Save campaign brief",
        "Review quotation draft",
        'move:"verify"',
        'status:"verified"',
        "Back to my day",
      ]) {
        const position = remaining.indexOf(phrase);
        expect(position, phrase).toBeGreaterThanOrEqual(0);
        remaining = remaining.slice(position + phrase.length);
      }
      for (const move of clientSessionMoves) expect(flow).toMatch(new RegExp("\\b" + move + "\\b"));
      expect(flow).toMatch(/general priorities.*view=guide/i);
      expect(flow).toMatch(/pre-meeting.*get_client_360/i);
      expect(flow).toMatch(/raw references.*tokens.*guards.*user-entered labels/i);
      expect(flow).toMatch(/exact reference.*company.*named_client/i);
      expect(flow).toMatch(/offer.*(?:fresh|new) list.*position/i);
      expect(flow).toMatch(/never mix (?:tokens|continuations).*advance another daily item/i);
      expect(flow).toMatch(/zero.*never assume.*new/i);
      expect(flow).toMatch(/duplicate.*owned leads.*saved drafts.*intake/i);
      expect(flow).toMatch(/failed.*incomplete.*pause/i);
      expect(flow).toMatch(/after Sales asks.*missing facts/i);
      expect(flow).toMatch(/several facts.*one missing fact at a time/i);
      expect(flow).toMatch(
        /approval_quote_number.*only business field.*exact returned .*review_guard/i,
      );
      expect(flow).toMatch(/expectation\.review_id.*match.*review_id.*withhold the link/i);
      expect(flow).toMatch(/ask Sales before.*replace_review_id/i);
      expect(flow).toMatch(/conflict.*gone.*recheck/i);
      expect(flow).toMatch(/signed-in owner.*browser/i);
      expect(flow).toMatch(/manager and Accounting.*handoffs/i);
      expect(flow).toMatch(
        /expectation\.review_id.*expected_review_id.*and.*expectation\.version.*expected_version.*both.*receipt/i,
      );
      expect(flow).toMatch(/callback outcome.*require.*review ID.*browser .*receipt/i);
      expect(flow).toMatch(/unverified.*unavailable.*incomplete.*timeout.*do not advance/i);
      expect(flow).toMatch(/timeout after preparation.*recheck/i);
      expect(flow).toMatch(/only the returned next step.*same work.*wait/i);
      expect(flow).toMatch(/Back to my day.*Daily Guide.*continuation/i);
      expect(flow).toMatch(/copying.*advice.*sav.*send/i);
      expect(flow).toMatch(/absent.*named.*fresh selection/i);
      expect(flow).toMatch(/earlier schema.*catalogue refresh/i);
    },
  );

  it("keeps the approval guard alongside the one business field in all approval instructions", () => {
    const daily = readFileSync(skill, "utf8").split("## Daily Guide conversation")[1];
    for (const text of [
      daily,
      readFileSync("docs/ai/skills/quotation-builder.md", "utf8"),
      readFileSync("docs/ai/guided-quote-approval-uat.md", "utf8"),
    ]) {
      expect(text).toMatch(
        /approval_quote_number.*only business field.*client session.*exact returned .*review_guard.*recheck/i,
      );
    }
  });

  it("routes meeting summaries separately and documents the UAT rollback", () => {
    const summary = readFileSync("docs/ai/skills/client-360.md", "utf8");
    expect(summary).toMatch(
      /pre-meeting.*get_client_360.*prepar.*continu.*get_client_session.*advertised/i,
    );
    expect(readFileSync(operating, "utf8")).toMatch(
      /CLIENTOPS_GUIDED_CLIENT_SESSIONS=false.*restore/i,
    );
  });
});
