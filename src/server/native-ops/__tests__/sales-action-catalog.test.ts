import { describe, it, expect } from "vitest";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { briefingDay, type Signal } from "@/lib/sales-briefing";
import {
  projectAndRankSalesActions,
  type SalesActionStage,
  type SalesAction,
} from "@/lib/sales-actions";
import { refFor } from "../briefing-access.server";
import { catalogActionCandidates, quotationAction } from "../sales-action-catalog.server";

const profile = { id: "sales-a", role: "sales", status: "active" };
const ctx = {
  session: { profile },
  actor: { profileId: profile.id, role: "sales", status: "active" },
  overrides: [],
} as unknown as RequestAuthorization;
const now = "2026-12-18T16:01:00Z";
const day = { now, ...briefingDay(now, "Asia/Singapore") };
const id = "25119bfa-f2df-4071-8e0e-ab84de3716f6";
const base = "https://clientops-uat-20260930.vercel.app/api/";
const url = (route: string) => base + route + "?id=" + id;
const callbackOutcomeUrl = url("callback-outcome-review");
const amount = { value: 750, currency: "HKD" };
const fields = {
  approval_review_url: url("guided-quote-submission"),
  manager_url: url("guided-quote-approval"),
  conversion_url: url("guided-quotation-conversion"),
  issue_url: url("guided-quotation-issue"),
  send_url: url("guided-quotation-send"),
  outcome_url: url("guided-quotation-outcome"),
  revision_url: url("guided-quotation-revision"),
  accounting_url: url("renewal-acceptance") + "&version=" + id,
};
const fixture = (stage: SalesActionStage, changes: Partial<Signal> = {}): Signal => ({
  key: "private-source-" + stage,
  kind: "quote",
  label: "Q202600101",
  owner: "You",
  group: "my_actions",
  priority: 3,
  reason: "Recorded state",
  next: "Check current state.",
  created: "2026-12-17T16:01:00Z",
  due: null,
  action_url: "https://clientops-uat-20260930.vercel.app/quotes/" + id,
  pdf_url: url("guided-quotation-pdf"),
  ...fields,
  approval_summary: {
    reason: "secret exception",
    pricing: [{ reason: "secret price" }],
  } as unknown as Signal["approval_summary"],
  reviewer_notes: "secret notes",
  subject: { lead_id: "private-lead" },
  sales_action: { stage, family: "private-family", amount },
  ...changes,
});
const project = (signals: Signal[], auth = ctx) =>
  projectAndRankSalesActions(catalogActionCandidates(auth, day, signals, refFor), {
    as_of: now,
    timezone: day.zone,
  });

type Case = [
  SalesAction["kind"],
  SalesAction["owner"],
  SalesAction["urgency"],
  string | null,
  (keyof typeof fields)?,
  string?,
  ("you" | "manager" | "accounting")?,
];
const cases: Record<SalesActionStage, Case> = {
  task_due: ["task", "You", "due_now", day.date],
  stale_lead_followup: ["lead", "You", "needs_review", null],
  callback_outcome_review: [
    "task",
    "You",
    "due_now",
    day.date,
    "outcome_url",
    "Record callback outcome",
    "you",
  ],
  lead_review: ["lead", "You", "needs_review", null],
  consultation_followup: ["consultation", "You", "needs_review", null],
  reply_review: ["reply", "You", "needs_review", null],
  renewal_review: ["renewal", "You", "upcoming", "2026-12-23"],
  account_inactive: ["inactivity", "You", "needs_review", null],
  draft_review: ["quote", "You", "needs_review", null],
  proposal_choice_review: ["proposal", "You", "needs_review", null],
  submission_review: [
    "quote",
    "You",
    "ready_now",
    null,
    "approval_review_url",
    "Review and submit for approval",
    "you",
  ],
  manager_waiting: [
    "review",
    "Manager",
    "waiting",
    null,
    "manager_url",
    "Manager review",
    "manager",
  ],
  pdf_review: [
    "quote",
    "You",
    "ready_now",
    null,
    "conversion_url",
    "Review official quotation",
    "you",
  ],
  issuance_review: [
    "quote",
    "You",
    "ready_now",
    null,
    "issue_url",
    "Review and issue quotation",
    "you",
  ],
  manual_send: ["quote", "You", "ready_now", null, "send_url", "Record manual send", "you"],
  client_waiting: ["quote", "Client", "waiting", "2026-12-23"],
  quote_expiring: ["quote", "You", "upcoming", "2026-12-23"],
  quote_expiry: ["quote", "You", "needs_review", null],
  outcome_review: [
    "quote",
    "You",
    "due_now",
    day.date,
    "outcome_url",
    "Record client outcome",
    "you",
  ],
  revision_review: [
    "quote",
    "You",
    "ready_now",
    null,
    "revision_url",
    "Review and revise quotation",
    "you",
  ],
  accounting_waiting: [
    "handoff",
    "Accounting",
    "waiting",
    null,
    "accounting_url",
    "Accounting review",
    "accounting",
  ],
  blocked_review: ["review", "You", "needs_review", null],
};
const why = {
  due_now: "Due today",
  ready_now: "Ready for your next step",
  needs_review: "Needs your review",
  upcoming: "Upcoming on 2026-12-23",
  waiting: "Waiting on others",
};

describe("sales action catalogue", () => {
  const choice = (changes: Partial<Signal> = {}) =>
    fixture("proposal_choice_review", {
      kind: "proposal",
      label: "Proposal options · Studio growth paths",
      reason: "Saved comparison awaiting your choice",
      next: "Ask Sasha to prepare the option you want as a new draft quotation.",
      sales_action: {
        stage: "proposal_choice_review",
        family: "private-opportunity-family",
      },
      ...changes,
    });

  it("projects a text-only proposal choice reminder", () => {
    const [item] = project([choice()]);
    expect(item).toMatchObject({
      kind: "proposal",
      owner: "You",
      group: "my_actions",
      urgency: "needs_review",
      why_now: "Needs your review",
      due: null,
      next: choice().next,
    });
    expect(item).not.toHaveProperty("amount");
    expect(item).not.toHaveProperty("link");
    expect(JSON.stringify(item)).not.toMatch(/private|sales_action|proposal_promotion_/);
  });

  const promotionUrl = url("proposal-option-promotion");
  const expires = "2026-12-19T16:01:00Z";

  it("offers the current proposal confirmation link", () => {
    expect(
      project([
        choice({
          proposal_promotion_url: promotionUrl,
          proposal_promotion_expires_at: expires,
        }),
      ])[0],
    ).toMatchObject({
      urgency: "ready_now",
      why_now: "Ready for your next step",
      link: { label: "Continue option confirmation", url: promotionUrl, audience: "you" },
    });
  });

  it.each([
    [promotionUrl, undefined],
    [promotionUrl, "2026-12-17T16:01:00Z"],
    [promotionUrl, now],
    [url("guided-quote-submission"), expires],
    [promotionUrl.replace(base, "https://example.invalid/api/"), expires],
    [promotionUrl + "&extra=1", expires],
    [promotionUrl.replace(id, "invalid"), expires],
  ])("omits unusable proposal confirmation %s (%s)", (link, expiry) => {
    const [item] = project([
      choice({
        proposal_promotion_url: link,
        proposal_promotion_expires_at: expiry,
      }),
    ]);
    expect(item).not.toHaveProperty("link");
    expect(item.urgency).toBe("needs_review");
  });

  it("selects proposal choice ahead of generic draft stages but behind blockers and manager review", () => {
    const reminder = choice({
      sales_action: { stage: "proposal_choice_review", family: "private-family" },
    });
    expect(
      project([fixture("draft_review"), fixture("submission_review"), reminder]),
    ).toMatchObject([{ kind: "proposal" }]);
    expect(
      project([
        reminder,
        fixture("manager_waiting", { owner: "Manager", group: "waiting_on_others" }),
      ]),
    ).toMatchObject([{ owner: "Manager" }]);
    expect(project([reminder, fixture("blocked_review")])).toMatchObject([{ kind: "review" }]);
  });

  for (const stage of Object.keys(cases) as SalesActionStage[]) {
    it("maps " + stage + " with only its permitted action", () => {
      const [kind, owner, urgency, due, field, label, audience] = cases[stage];
      const commercial = ["quote", "review", "handoff"].includes(kind);
      const group = owner === "You" ? "my_actions" : "waiting_on_others";
      const raw = fixture(stage, {
        kind,
        owner,
        group,
        due: stage === "client_waiting" ? null : due,
        follow_up_due: stage === "client_waiting" ? due! : undefined,
        sales_action: commercial ? { stage, family: "private-family", amount } : { stage },
        ...(stage === "callback_outcome_review" ? { outcome_url: callbackOutcomeUrl } : {}),
      });
      const [action] = project([raw]);
      expect(action).toMatchObject({
        kind,
        group,
        owner,
        due,
        urgency,
        age_days: 1,
        reference: refFor(profile.id, raw.key),
        title: raw.label,
        why_now: stage === "client_waiting" ? "Waiting until 2026-12-23" : why[urgency],
      });
      if (commercial) expect(action.amount).toEqual(amount);
      else expect(action).not.toHaveProperty("amount");
      if (field)
        expect(action.link).toEqual({
          url: stage === "callback_outcome_review" ? callbackOutcomeUrl : fields[field],
          label,
          audience,
        });
      else expect(action).not.toHaveProperty("link");
      expect(JSON.stringify(action)).not.toMatch(
        /secret|private-family|private-source|private-lead|reviewer_notes|approval_summary|sales_action|stage_order/,
      );
    });
  }

  it("withholds unsupported stages, non-owner contexts and incorrect audiences", () => {
    const unknown = fixture("not_registered" as SalesActionStage);
    expect(project([unknown, { ...unknown, sales_action: undefined }])).toEqual([]);
    expect(
      project([fixture("manual_send")], { ...ctx, actor: { ...ctx.actor, profileId: "other" } }),
    ).toEqual([]);
    expect(
      project([fixture("manual_send")], { ...ctx, actor: { ...ctx.actor, role: "manager" } }),
    ).toEqual([]);
    for (const raw of [
      fixture("manual_send", { owner: "Manager" }),
      fixture("manual_send", { group: "waiting_on_others" }),
      fixture("submission_review", { approval_review_url: fields.manager_url }),
      fixture("manual_send", { send_url: fields.accounting_url }),
      fixture("issuance_review", { issue_url: undefined }),
      fixture("issuance_review", { issue_url: " " }),
      fixture("manual_send", {
        send_url: fields.send_url.replace("clientops-uat-20260930.vercel.app", "example.invalid"),
      }),
      fixture("manual_send", { send_url: fields.send_url + "&proof=unsafe" }),
      fixture("manual_send", { send_url: fields.send_url + "#unsafe" }),
    ]) {
      const [item] = project([raw]);
      expect(item?.link).toBeUndefined();
      expect(item?.urgency).not.toBe("ready_now");
    }
  });
  it.each(["manager_waiting", "accounting_waiting"] as const)(
    "keeps %s without a handoff text-only",
    (stage) => {
      const owner = cases[stage][1];
      const [item] = project([
        fixture(stage, {
          owner,
          group: "waiting_on_others",
          accounting_url: undefined,
          manager_url: undefined,
        }),
      ]);
      expect(item).toMatchObject({ owner, group: "waiting_on_others", urgency: "waiting" });
      expect(item).not.toHaveProperty("link");
      expect(item.next).not.toMatch(/share|open/i);
    },
  );
  it("uses the profile calendar for due and upcoming work and never opens an early outcome form", () => {
    const task = fixture("task_due", {
      kind: "task",
      due: day.date,
      sales_action: { stage: "task_due" },
    });
    expect(project([task])[0].urgency).toBe("due_now");
    const utc = { now, ...briefingDay(now, "UTC") };
    expect(catalogActionCandidates(ctx, utc, [task], refFor)[0].urgency).toBe("upcoming");
    expect(project([fixture("renewal_review", { due: "2026-12-17" })])[0].why_now).toBe(
      "Overdue by 2 days",
    );
    const future = project([fixture("outcome_review", { due: "2026-12-21" })])[0];
    expect(future).toMatchObject({ owner: "Client", urgency: "waiting" });
    expect(future.link).toBeUndefined();
    expect(project([fixture("outcome_review")])[0].urgency).toBe("ready_now");
  });
  it("retains independent work and selects current family evidence before priority or value", () => {
    const sent = fixture("manual_send", { priority: 1 });
    const past = fixture("submission_review", { priority: 1 });
    const issue = fixture("issuance_review");
    const independent = fixture("lead_review", {
      kind: "lead",
      sales_action: { stage: "lead_review" },
    });
    expect(project([past, issue, sent, independent]).map((a) => a.reference)).toEqual([
      refFor(profile.id, sent.key),
      refFor(profile.id, independent.key),
    ]);
    const prepared = fixture("submission_review", { replacement_status: "draft" });
    expect(project([sent, prepared])[0].link?.url).toBe(fields.approval_review_url);
    const blocked = fixture("blocked_review", { owner: "Authorized reviewer" });
    expect(project([prepared, blocked])[0].link).toBeUndefined();
    const missing = fixture("issuance_review", { issue_url: undefined });
    expect(project([past, missing])[0].link).toBeUndefined();
  });
  it("permits only the stored amount of the exact matching family and leaves unknowns absent", () => {
    const raw = { id, brief_id: "F", total_value: 0, currency: "HKD" };
    expect(quotationAction("draft_review", "F", raw).amount).toEqual({ currency: "HKD", value: 0 });
    for (const bad of [
      { ...raw, brief_id: "other" },
      { ...raw, total_value: null },
      { ...raw, total_value: NaN },
      { ...raw, currency: "" },
    ]) {
      expect(quotationAction("draft_review", "F", bad)).not.toHaveProperty("amount");
    }
    const items = [amount, { value: 1200, currency: "USD" }, undefined].map((value, i) =>
      fixture("manual_send", {
        key: "s" + i,
        created: "2026-12-1" + (i + 1) + "T02:00:00Z",
        sales_action: { family: "f" + i, stage: "manual_send", amount: value },
      }),
    );
    const ranked = project(items);
    expect(ranked.map((item) => item.amount)).toEqual([
      amount,
      { value: 1200, currency: "USD" },
      undefined,
    ]);
    expect(ranked[2]).not.toHaveProperty("amount");
  });

  it("projects a project link only from a valid private brief identifier", () => {
    const linked = fixture("draft_review", {
      sales_action: { stage: "draft_review", family: "brief", project_id: id },
    });
    expect(project([linked])[0].project_url).toBe("/sales-projects/" + id);
    const unsafe = fixture("draft_review", {
      sales_action: { stage: "draft_review", family: "brief", project_id: "not-a-uuid" },
    });
    expect(project([unsafe])[0]).not.toHaveProperty("project_url");
  });

  it("does not revive an older button when the current stage or audience is unusable", () => {
    const previous = fixture("submission_review");
    const denied = fixture("manual_send", { owner: "Accounting" });
    expect(project([previous, denied])[0]?.link).toBeUndefined();
    expect(
      project([
        fixture("manager_waiting", {
          owner: "Manager",
          group: "waiting_on_others",
          approval_id: "different",
        }),
      ])[0]?.link,
    ).toBeUndefined();
    expect(
      project([fixture("submission_review", { approval_review_expires_at: now })])[0]?.link,
    ).toBeUndefined();
    expect(
      project([
        fixture("blocked_review", { next: "Open the manager link and submit for approval." }),
      ])[0].next,
    ).not.toMatch(/submit|manager link/i);
  });

  it("does not treat unrelated lead or task values as commercial evidence", () => {
    const task = fixture("task_due", { kind: "task", due: day.date });
    const lead = fixture("lead_review", { kind: "lead" });
    const ranked = project([task, lead]);
    expect(ranked).toHaveLength(2);
    expect(ranked.every((item) => !item.amount)).toBe(true);
  });

  it("uses recorded action evidence instead of a legacy sort sentinel", () => {
    const raw = fixture("revision_review", {
      created: new Date(0).toISOString(),
      action_evidence_at: "2026-12-18T15:00:00Z",
    });
    const [item] = project([raw]);
    expect(item.age_days).toBe(1);
    expect(item).not.toHaveProperty("action_evidence_at");
    expect(project([{ ...raw, action_evidence_at: undefined }])).toEqual([]);
  });

  it("exposes exactly one callback outcome link only for the verified callback stage", () => {
    const unlinked = fixture("task_due", {
      kind: "task",
      due: day.date,
      sales_action: { stage: "task_due" },
      outcome_url: callbackOutcomeUrl,
    });
    expect(project([unlinked])[0].link).toBeUndefined();
    const linked = fixture("callback_outcome_review", {
      kind: "task",
      due: day.date,
      sales_action: { stage: "callback_outcome_review" },
      outcome_url: callbackOutcomeUrl,
    });
    const [action] = project([linked]);
    expect(action).toMatchObject({
      kind: "task",
      owner: "You",
      group: "my_actions",
      urgency: "due_now",
      title: linked.label,
    });
    expect(action.link).toEqual({
      url: callbackOutcomeUrl,
      label: "Record callback outcome",
      audience: "you",
    });
    expect(
      project([linked], { ...ctx, actor: { ...ctx.actor, profileId: "other-sales" } }),
    ).toEqual([]);
    expect(project([{ ...linked, outcome_url: undefined } as Signal])[0].link).toBeUndefined();
    const [blocked] = project([
      { ...linked, outcome_url: callbackOutcomeUrl + "&extra=1" } as Signal,
    ]);
    expect(blocked.link).toBeUndefined();
    expect(blocked.next).not.toMatch(/ask Sasha to prepare/i);
    expect(blocked.next).toMatch(/refresh/i);
    const withoutFlagStage = fixture("task_due", {
      kind: "task",
      due: day.date,
      sales_action: { stage: "task_due" },
      outcome_url: callbackOutcomeUrl,
    });
    expect(project([withoutFlagStage])[0].link).toBeUndefined();
  });

  it("projects a locally due authorized outcome without rewriting the Singapore briefing", () => {
    const waiting = fixture("outcome_review", {
      group: "waiting_on_others",
      owner: "Client",
      follow_up_due: day.date,
      reason: "Sent recorded by Sales · awaiting client response",
      next: "Follow up later.",
    });
    expect(project([waiting])[0]).toMatchObject({
      owner: "You",
      group: "my_actions",
      urgency: "due_now",
      reason: "Quotation follow-up due",
      link: { url: fields.outcome_url, audience: "you" },
    });
    expect(waiting.owner).toBe("Client");
    const [blocked] = project([
      { ...waiting, sales_action: { stage: "blocked_review", family: "private-family" } },
    ]);
    expect(blocked.link).toBeUndefined();
    expect(blocked).toMatchObject({
      owner: "You",
      group: "my_actions",
      urgency: "due_now",
      due: day.date,
    });
  });
});
