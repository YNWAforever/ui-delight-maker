import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { campaignBriefPage } from "../campaign-brief-page.server";
import { messagePage } from "../campaign-message-page.server";
import { outcomePage } from "../callback-outcome-page.server";
import { conversionPage } from "../consultation-conversion-page.server";
import { consultationQuotePage } from "../consultation-quote-page.server";
import { consultationScopePage } from "../consultation-scope-page.server";
import { leadPage } from "../lead-draft-page.server";
import {
  proposalOptionPromotionPage,
  proposalOptionsPage,
} from "../proposal-alternatives-page.server";
import { quotationPage } from "../quotation-page.server";
import { renewalDraftPage } from "../renewal-draft-page.server";

const mocks = vi.hoisted(() => ({ session: vi.fn(), closure: vi.fn(), review: vi.fn() }));
vi.mock("@/lib/auth/neon-auth.server", async (original) => ({
  ...(await original<typeof import("@/lib/auth/neon-auth.server")>()),
  getNeonAuthSession: mocks.session,
}));
vi.mock("@/server/commands/review-guard.server", async (original) => ({
  ...(await original<typeof import("@/server/commands/review-guard.server")>()),
  reviewClosure: mocks.closure,
}));
vi.mock("@/server/commands/lead-draft.server", () => ({ reviewLeadDraft: mocks.review }));
vi.mock("@/server/commands/campaign-brief.server", () => ({ reviewCampaignBrief: mocks.review }));
vi.mock("@/server/commands/message-review.server", () => ({ reviewMessages: mocks.review }));
vi.mock("@/server/commands/quotation-draft.server", () => ({
  officialEnabled: () => false,
  managerQuotation: vi.fn(),
  reviewQuotation: mocks.review,
}));
vi.mock("@/server/commands/renewal-draft.server", () => ({
  renewalDraftEnabled: () => true,
  reviewRenewalDraft: mocks.review,
}));
vi.mock("@/server/commands/proposal-alternatives.server", () => ({
  proposalAlternativesEnabled: () => true,
  reviewProposalOptions: mocks.review,
}));
vi.mock("@/server/commands/proposal-option-promotion.server", () => ({
  reviewProposalOptionPromotion: mocks.review,
}));
vi.mock("@/server/commands/callback-outcomes.server", () => ({
  outcomesEnabled: () => true,
  reviewOutcome: mocks.review,
}));
vi.mock("@/server/commands/consultation-conversion.server", () => ({
  conversionEnabled: () => true,
  reviewConversion: mocks.review,
}));
vi.mock("@/server/commands/consultation-scope.server", () => ({
  consultationScopesEnabled: () => true,
  reviewConsultationScope: mocks.review,
}));
vi.mock("@/server/commands/consultation-quote.server", () => ({
  consultationQuotesEnabled: () => true,
  reviewConsultationPricing: mocks.review,
}));
const origin = "https://clientops-uat-20260930.vercel.app";
vi.mock("../lead-draft-access.server", () => ({
  leadConfig: () => ({
    owner: "one",
    key: "ab".repeat(32),
    origin: "https://clientops-uat-20260930.vercel.app",
  }),
}));

const id = "a17e85d6-83ae-4882-a42e-231083611293";
const pages = [
  ["lead-draft-review", leadPage, "lead"],
  ["campaign-brief-review", campaignBriefPage, "lead_draft"],
  ["quotation-review", quotationPage, "campaign_brief"],
  ["renewal-review", renewalDraftPage, "engagement"],
  ["campaign-message-review", messagePage, "campaign"],
  ["proposal-options", proposalOptionsPage, "comparison"],
  ["proposal-option-promotion", proposalOptionPromotionPage, "promotion"],
  ["callback-outcome-review", outcomePage, "outcome"],
  ["consultation-conversion-review", conversionPage, "conversion"],
  ["consultation-scope-review", consultationScopePage, "scope"],
  ["consultation-quote-review", consultationQuotePage, "pricing"],
] as const;

describe("closed review links", () => {
  type Page = (typeof pages)[number];
  const open = (path: Page[0], page: Page[1]) =>
    page(new Request(`${origin}/api/${path}?id=${id}`));
  beforeEach(() => {
    for (const flag of [
      "CAMPAIGN_BRIEFS",
      "QUOTATION_DRAFTS",
      "CAMPAIGN_MESSAGE_REVIEWS",
      "CAMPAIGN_OPERATIONS",
    ])
      vi.stubEnv("CLIENTOPS_" + flag, "true");
    mocks.session.mockResolvedValue({
      user: { id: "one" },
      profile: { id: "one", role: "sales", status: "active" },
      session: { id: "private-session" },
    });
    mocks.review.mockRejectedValue(Error("Review unavailable"));
  });
  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
  });

  describe.each(pages)("%s", (path, page, kind) => {
    it.each([
      ["expired", "Review expired", "If Sasha sent a newer link, open that first"],
      ["cancelled", "Review cancelled", "fresh review"],
      ["replaced", "Review replaced", "latest link from Sasha, or ask for a fresh review"],
    ])("tells the owner that the review was %s", async (state, title, next) => {
      mocks.closure.mockResolvedValue(state);
      const response = await open(path, page);
      const html = await response.text();
      expect(response.status).toBe(410);
      expect(html).toContain(`<h1>${title}</h1>`);
      expect(html).toContain("Nothing was saved from it");
      expect(html).toContain(next);
      expect(html).not.toContain("<form");
      expect(mocks.closure).toHaveBeenCalledWith("one", id, kind);
    });

    it("keeps the neutral page, with a way to sign in, for any other visitor or failure", async () => {
      for (const session of [null, { user: { id: "two" }, profile: { id: "two" }, session: {} }]) {
        mocks.session.mockResolvedValueOnce(session);
        const response = await open(path, page);
        expect(response.status).toBe(403);
        expect(await response.text()).toContain('href="/login"');
      }
      expect(mocks.closure).not.toHaveBeenCalled();
      mocks.closure.mockResolvedValueOnce(null).mockRejectedValueOnce(Error("private detail"));
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await open(path, page);
        expect(response.status).toBe(403);
        expect(await response.text()).not.toContain("private detail");
      }
    });
  });

  // These three commands report a closed review as "stale" instead of refusing it.
  it.each(pages.filter(([, , kind]) => ["engagement", "comparison", "promotion"].includes(kind)))(
    "explains a closed %s that the command reports only as out of date",
    async (path, page) => {
      mocks.review.mockResolvedValue({ status: "stale", saved: false });
      mocks.closure.mockResolvedValueOnce("cancelled").mockResolvedValueOnce(null);
      const cancelled = await open(path, page);
      expect(cancelled.status).toBe(410);
      expect(await cancelled.text()).toContain("<h1>Review cancelled</h1>");
      const changed = await open(path, page);
      expect(changed.status).toBe(409);
      expect(await changed.text()).toContain("out of date");
    },
  );
});

describe("review deadlines", () => {
  const expires = Date.UTC(2026, 11, 21, 17, 5, 9);
  const scope = {
    title: "Workshop",
    objective: "Registration",
    audience: "Retail",
    timeline: "One week",
    kpi: "Attendance",
    budget: 8000,
    currency: "HKD",
    dependencies: "",
    exclusions: "",
    deliverables: [
      { service: "Invitation", description: "Copy", quantity: 1, kind: "priced", rights: "" },
    ],
  };
  beforeEach(() => {
    mocks.session.mockResolvedValue({
      user: { id: "one" },
      profile: { id: "one", role: "sales", status: "active" },
      session: { id: "private-session" },
    });
  });
  afterEach(() => {
    vi.resetAllMocks();
  });
  it.each([
    [
      "lead-draft-review",
      leadPage,
      { fields: { company: "Co", source: "email", enquiry: "Need", next_step: "Call" } },
    ],
    [
      "callback-outcome-review",
      outcomePage,
      {
        kind: "preview",
        details: { outcome: "call_later", summary: "Retry" },
        code: "Guest 1",
        campaign: "Launch",
        session: "Workshop",
        currentStatus: "open",
        status: "open",
        timezone: "Asia/Singapore",
      },
    ],
    [
      "consultation-conversion-review",
      conversionPage,
      {
        kind: "preview",
        decision: "create",
        code: "Guest 1",
        company: "Co",
        person: { name: "Guest", email: "guest@example.invalid" },
        enquiry: "Workshop",
      },
    ],
    [
      "consultation-scope-review",
      consultationScopePage,
      { kind: "preview", code: "Guest 1", company: "Co", scope, blockers: [] },
    ],
    [
      "consultation-quote-review",
      consultationQuotePage,
      { status: "preview", kind: "revision", company: "Co", scope, original: scope },
    ],
  ] as const)("shows the date and time on %s", async (path, page, preview) => {
    mocks.review.mockResolvedValue({ ...preview, expires });
    const response = await page(new Request(`${origin}/api/${path}?id=${id}`));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(
      "Confirm by <strong>22 Dec 2026, 01:05 Singapore time</strong>",
    );
  });

  it("labels a scope revision clearly and marks only the values that change", async () => {
    mocks.review.mockResolvedValue({
      status: "preview",
      kind: "revision",
      company: "Co",
      expires,
      original: { ...scope, audience: "", budget: 5000 },
      scope,
    });
    const response = await consultationQuotePage(
      new Request(`${origin}/api/consultation-quote-review?id=${id}`),
    );
    const html = await response.text();
    for (const [label, value] of [
      ["Audience", "Open → Retail"],
      ["Timeline", "One week"],
      ["KPI", "Attendance"],
      ["Budget", "HKD 5000 → HKD 8000"],
    ])
      expect(html).toContain(`<dt>${label}</dt><dd>${value}</dd>`);
  });
});
