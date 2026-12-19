import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { guideMoves } from "@/lib/sales-guide";

const guides = [
  "docs/ai/skills/daily-sales-briefing.md",
  "docs/ai/sales-action-centre-uat.md",
] as const;
const callbacks = "docs/ai/callback-outcomes-uat.md";

describe("Sasha Daily Guide operating guidance", () => {
  it.each(guides)("%s uses the guide alone for priorities throughout the document", (path) => {
    const full = readFileSync(path, "utf8");
    const sections = full.split(/^## Daily Guide conversation$/m);
    expect(sections).toHaveLength(2);
    const guide = sections[1].split(/^## /m)[0];
    expect(guide).toMatch(
      /whoami[\s\S]*general priorities[^\n]*get_daily_sales_briefing[^\n]*view=guide/i,
    );
    expect(guide).toMatch(/view=actions[^\n]*detailed queue[^\n]*rechecks/);
    expect(guide).toMatch(/view=deals[^\n]*commercial detail/);
    expect(guide).toContain("existing briefing fallback");
    expect(full).not.toMatch(
      /(?:view=actions|"view":"actions"|action queue|actions mode)[^\n.]*?(?:by default|for general priorities)|read fresh actions mode|read the next page or the remaining read items|incomplete_sources/i,
    );
    expect(guide).toMatch(/render[^\n]*once[^\n]*at most three[^\n]*returned order/i);
    expect(guide).toContain("start with the first");
    expect(guide).toContain("one item at a time");
    expect(guide).toContain("verified owner link, show that exact label and URL once");
    expect(guide).toMatch(/only the signed-in (?:owner|salesperson) confirms/i);
    expect(guide).toMatch(/manager and Accounting links as [^\n]*handoffs/i);
    expect(guide).toMatch(/similar titles[^\n]*reason or (?:due )?date/i);
    expect(guide).toMatch(/one missing fact at a time/);
  });

  it.each(guides)(
    "%s keeps list numbers separate from focus and retries the same intent",
    (path) => {
      const guide = readFileSync(path, "utf8")
        .split("## Daily Guide conversation")[1]
        .split(/^## /m)[0];
      for (const move of guideMoves) expect(guide).toContain("move=" + move);
      expect(guide).toContain("latest continuation");
      expect(guide).toMatch(
        /number only[^\n]*start[^\n]*refresh[^\n]*more[^\n]*back[^\n]*focus[^\n]*null/i,
      );
      expect(guide).toMatch(
        /skip, select or recheck[^\n]*title[^\n]*without [^\n]*number[^\n]*without `?move=select/i,
      );
      expect(guide).toMatch(/position[^\n]*original number[^\n]*last numbered list/i);
      expect(guide).toMatch(/ambiguous number[^\n]*title[^\n]*refresh/i);
      expect(guide).toMatch(
        /after every `?move=advance[^\n]*discard[^\n]*numbers[^\n]*title[^\n]*without `?move=select/i,
      );
      expect(guide).toMatch(
        /any number or a different item[^\n]*move=refresh`? without position[^\n]*fresh numbered list[^\n]*choose again/i,
      );
      expect(guide).toMatch(
        /incomplete[^\n]*timeout[^\n]*unavailable_sources[^\n]*no rows, links or counts[^\n]*same move and position[^\n]*last good continuation/i,
      );
      expect(guide).toMatch(
        /restart[^\n]*discard[^\n]*selection[^\n]*answers[^\n]*start[^\n]*choose again/i,
      );
      expect(guide).toContain("changes only the conversation");
      expect(guide).toMatch(
        /Show me the rest[^\n]*unseen[^\n]*without loading it unasked[^\n]*move=more/,
      );
      expect(guide).toMatch(
        /sales_total[^\n]*zero[^\n]*nothing waiting on the salesperson right now/,
      );
      expect(guide).toContain("Never describe skipped current items as clear.");
      expect(guide).toContain("still waiting");
    },
  );

  it.each(guides)("%s requires workflow evidence before automatic advancement", (path) => {
    const full = readFileSync(path, "utf8");
    expect(full).toContain("as a request to check");
    expect(full).toContain("persisted stage and matching receipts");
    expect(full).toMatch(
      /get_quotation_approval_status[^\n]*quote_number[^\n]*approval_request_receipt[^\n]*decision_receipt[^\n]*fresh action/,
    );
    expect(full).toMatch(
      /check_job_sheet_status[^\n]*exact quotation number[^\n]*receipt[^\n]*fresh action/,
    );
    expect(full).toMatch(
      /list_my_renewal_drafts[^\n]*list_my_proposal_options[^\n]*receipt[^\n]*fresh action/,
    );
    expect(full).toMatch(
      /separate[^\n]*connector[^\n]*list_my_callback_outcomes[^\n]*fresh action/i,
    );
    expect(full).toMatch(/missing verifier[^\n]*unverified[^\n]*focus[^\n]*do not advance/i);
    expect(full).toMatch(/verified step[^\n]*move=advance[^\n]*automatically offer the next/i);
    expect(full).toMatch(/enquiry[^\n]*copying[^\n]*\*\*Next\*\*[^\n]*no completion claim/i);
    expect(full).toMatch(/Review and submit for approval[^\n]*\*\*Submit for approval\*\*/);
  });

  it.each(guides)("%s separates priority privacy from private approval disclosures", (path) => {
    const guide = readFileSync(path, "utf8")
      .split("## Daily Guide conversation")[1]
      .split(/^## /m)[0];
    const paragraphs = guide.split(/\r?\n\r?\n/);
    const preparation = paragraphs.find((p) => p.includes("prepare_quotation_draft")) ?? "";
    expect(preparation).toMatch(/only if|only when/i);
    expect(preparation).toMatch(/advertis/i);
    expect(preparation).toContain("approval_quote_number");
    expect(preparation).toContain("approval_review_url");
    expect(guide).toMatch(/ordinary priorit[^.]*internal pricing reasons/i);
    expect(guide).not.toMatch(/internal reasons out of replies/i);
    expect(guide).toMatch(/never[^.]*reasons[^.]*client[- ]facing/i);
    const disclosure = paragraphs.find((p) => p.includes("approval_summary")) ?? "";
    expect(disclosure).toMatch(/privat/i);
    expect(disclosure).toMatch(/exact/i);
    for (const field of [/total/i, /validity/i, /reviewer/i, /pricing exception reason/i])
      expect(disclosure).toMatch(field);
  });

  it("limits callback review recovery to guided preparation and warns about standalone replacement", () => {
    const sections = readFileSync(callbacks, "utf8").split(/^## /m);
    const guided =
      sections.find((s) => /^guided/i.test(s) && s.includes("prepare_callback_outcome")) ?? "";
    const standalone = sections.find((s) => /^standalone/i.test(s)) ?? "";
    expect(guided).toContain("{action_reference, reference, details}");
    expect(guided).toMatch(/reuse/i);
    expect(guided).toMatch(/conflict[^.]*preserve/i);
    expect(guided).toMatch(/timeout[^.]*recheck/i);
    expect(standalone).toMatch(/without .?action_reference/i);
    expect(standalone).toMatch(/no (?:pending )?review (?:link|URL)/i);
    expect(standalone).toMatch(/(?:replace|supersede)s? [^.]*pending review/i);
    expect(standalone).toMatch(/(?:never|do not)[^.]*blind/i);
    expect(standalone).toMatch(/check[^.]*status/i);
    expect(standalone).toMatch(/fresh (?:selection|reference)/i);
  });

  it.each([...guides, callbacks])("%s checks exact callback access and proof", (path) => {
    const full = readFileSync(path, "utf8");
    expect(full).toMatch(/list_my_callback_outcomes[^\n]*\{action_reference\}/);
    expect(full).toContain("{action_reference, review_id, receipt}");
    expect(full).toMatch(/review_id[^\n]*review_url[^\n]*browser receipt/);
    expect(full).toMatch(/Record callback outcome[^\n]*Save outcome/);
    expect(full).toMatch(/outcomeInput[^\n]*outcomeEffect/);
    expect(full).toMatch(/no_answer[^\n]*call_later[^\n]*today or later/i);
    expect(full).toMatch(
      /owner, consent, saved review, task, outcome version and completed command receipt/i,
    );
    expect(full).toMatch(/task_status[^\n]*due[^\n]*qualification_review/);
    expect(full).not.toMatch(
      /Sasha prepares that review first|otherwise ask the salesperson for the factual outcome/i,
    );
  });

  it("separates callback availability, pending review, guided proof and history", () => {
    const full = readFileSync(callbacks, "utf8");
    for (const status of [
      "ready",
      "review",
      "restricted",
      "access_expired",
      "check_required",
      "unavailable",
    ])
      expect(full).toContain("`" + status + "`");
    expect(full).toMatch(/prepare_callback_outcome[^\n]*\{action_reference, reference, details\}/);
    expect(full).toMatch(/one missing fact at a time[^\n]*outcome[^\n]*summary[^\n]*next_date/i);
    expect(full).toMatch(/budget[^\n]*currency/);
    expect(full).toMatch(/timeout[^\n]*recheck[^\n]*before retry/i);
    expect(full).toMatch(/conflict[^\n]*inspect[^\n]*cancel/i);
    expect(full).toMatch(/earlier receipt[^\n]*same task[^\n]*proof/i);
    expect(full).toMatch(/\{receipt\}[^\n]*history/);
  });
});
