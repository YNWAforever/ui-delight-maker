import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  proposalOptionPromotionPage,
  proposalOptionsPage,
} from "../proposal-alternatives-page.server";
import * as requests from "../proposal-alternatives-request.server";

const mocks = vi.hoisted(() => ({
  config: vi.fn(),
  session: vi.fn(),
  enabled: vi.fn(),
  options: vi.fn(),
  promotion: vi.fn(),
}));

vi.mock("@/lib/auth/neon-auth.server", () => ({ getNeonAuthSession: mocks.session }));
vi.mock("../lead-draft-access.server", () => ({ leadConfig: mocks.config }));
vi.mock("@/server/commands/proposal-alternatives.server", () => ({
  proposalAlternativesEnabled: mocks.enabled,
  reviewProposalOptions: mocks.options,
}));
vi.mock("@/server/commands/proposal-option-promotion.server", () => ({
  reviewProposalOptionPromotion: mocks.promotion,
}));

const origin = "https://clientops-uat-20260930.vercel.app";
const config = {
  origin,
  owner: "sales",
  key: "ab".repeat(32),
  client: "cd".repeat(32),
  resource: origin + "/api/mcp",
  branch: "uat",
  endpoint: "uat",
};
const session = {
  session: { id: "sales-session" },
  user: { id: "sales" },
  profile: { id: "sales", role: "sales", status: "active" },
};
const id = "26c458fa-e454-4e14-a905-8c191b5c6195";
const optionsPath = "/api/proposal-options";
const optionsUrl = `${origin}${optionsPath}?id=${id}`;
const promotionUrl = `${origin}/api/proposal-option-promotion?id=${id}`;
const expires = "2099-01-12T08:30:00Z";
const shared = {
  title: "Launch <campaign>",
  opportunity_name: "Harbour & Co launch",
  opportunity_reference: "abcd12345678abcd12345678",
  subject_type: "client",
  subject_name: "Harbour <Studio>",
  objective: "Drive registrations",
  audience: "First-time visitors",
  kpi: "80 sign-ups",
  payment_terms: "Half on delivery",
  valid_until: "2099-02-01",
  business_unit: "Fimmick",
  currency: "HKD",
  planned_budget: 2000,
  preference: "within_budget",
};
const standard = {
  rate_id: "a669706c-f492-4609-9877-d7a9d64dc093",
  service: "Copy & design",
  quantity: 2,
  description: "Launch <email>",
  rights: "Owned channels only",
  standard: 1000,
  gross: 1000,
  discount: 0,
  reason: "",
  exception: false,
  net: 1000,
  total: 2000,
};
const focused = {
  option_id: "d40be878-0ca6-4404-8d13-99c3688b421c",
  name: "Focus <A>",
  summary: "Email & analytics",
  timeline: "Two weeks",
  dependencies: "Brand assets",
  exclusions: "Paid media",
  lines: [
    {
      ...standard,
      discount: 12.5,
      reason: "Bundle <script> & savings",
      exception: true,
      net: 875,
      total: 1750,
    },
    {
      ...standard,
      rate_id: "874759f6-774e-4d39-8933-123c5802ac33",
      service: "Reporting",
      quantity: 1,
      description: "Performance report",
      rights: "Internal use",
      standard: 300,
      gross: 249.99,
      reason: 'Pilot "price"',
      exception: true,
      net: 249.99,
      total: 249.99,
    },
  ],
  total: 1999.99,
  over_budget: false,
  budget_variance: 0.01,
};
const extended = {
  option_id: "4288b159-1e45-49cc-a46e-7bbb941e0089",
  name: "Extended",
  summary: "Extra creative",
  timeline: "Three weeks",
  dependencies: "Final artwork",
  exclusions: "Reporting",
  lines: [{ ...standard, quantity: 3, total: 3000 }],
  total: 3000,
  over_budget: true,
  budget_variance: -1000,
};
const snapshot = {
  ...shared,
  options: [focused, extended],
  suggestion: {
    option_id: focused.option_id,
    option_name: focused.name,
    basis: "within_budget",
    explanation: "The only option within the planned budget.",
  },
};
const pending = { status: "pending", expires, snapshot };
const saved = {
  status: "saved",
  saved: true,
  receipt: "e9655f5f-3965-4f77-a0ed-799701d2a4a4",
  option_set_id: "7ae0aa1d-73fa-4230-bc51-3a64896281af",
  snapshot,
};
const promotion = {
  status: "pending",
  expires,
  summary: { ...shared, option: focused, destination: { mode: "create", quote_number: null } },
};
const promoted = {
  status: "saved",
  saved: true,
  receipt: "a93b52de-cead-4e9a-8b50-7850303ea687",
  quote_id: "98fc18ea-3d5b-4f0d-a894-4263bf31563d",
  quote_number: "Q6DUAT42",
  brief_id: "683c1a67-a60d-4dde-8535-8f219685dfea",
  opportunity_reference: shared.opportunity_reference,
  option_id: focused.option_id,
  option_name: focused.name,
  total: 1999.99,
  currency: "HKD",
};

beforeEach(() => {
  mocks.session.mockResolvedValue(session);
  mocks.config.mockReturnValue(config);
  mocks.enabled.mockReturnValue(true);
  mocks.options.mockResolvedValue(pending);
  mocks.promotion.mockResolvedValue(promotion);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

function post(url: string, csrf: string, action = "save", source = origin) {
  return new Request(url, {
    method: "POST",
    headers: { origin: source },
    body: new URLSearchParams({ action, csrf }),
  });
}

function mockRequest(action?: string) {
  const csrf = "a".repeat(64);
  const verify = vi.fn();
  vi.spyOn(requests, "proposalReviewRequest").mockResolvedValue({
    c: config,
    id,
    actor: "sales",
    form: action ? new URLSearchParams({ action, csrf }) : undefined,
    proof: () => csrf,
    verify,
  });
  return { csrf, verify };
}

function expectScope(html: string) {
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  for (const value of [
    "Launch &lt;campaign&gt;",
    "Harbour &amp; Co launch",
    "Harbour &lt;Studio&gt;",
    shared.opportunity_reference,
    shared.objective,
    shared.audience,
    shared.kpi,
    shared.payment_terms,
    shared.valid_until,
    shared.business_unit,
    "Focus &lt;A&gt;",
    "Email &amp; analytics",
    "Two weeks",
    "Brand assets",
    "Paid media",
    "Copy &amp; design",
    "Launch &lt;email&gt;",
    "Owned channels only",
    "Quantity 2",
    "Standard unit HKD 1,000.00",
    "Discount 12.5%",
    "Net unit HKD 875.00",
    "Line total HKD 1,750.00",
    "Internal pricing reason Bundle &lt;script&gt; &amp; savings",
    "Performance report",
    "Standard unit HKD 300.00",
    "Proposed unit HKD 249.99",
    "Pilot &quot;price&quot;",
    "HKD 1,999.99",
    "Planned budget HKD 2,000.00",
    "Remaining HKD 0.01",
  ]) {
    expect(text).toContain(value);
  }
  expect(html).not.toContain("<script>");
  expect(html).toContain('name="action" value="cancel">Cancel');
  expect(html.match(/<form\b/g)).toHaveLength(1);
  expect(html.match(/name="action" value="save"/g)).toHaveLength(1);
  expect(html).toMatch(/name="csrf" value="[a-f0-9]{64}"/);
}

type ReviewPage = (request: Request) => Promise<Response>;

async function readToken(page: ReviewPage, url: string) {
  const html = await (await page(new Request(url))).text();
  const token = html.match(/name="csrf" value="([a-f0-9]{64})"/);
  if (!token) throw new Error("Expected a signed review form");
  return token[1];
}

function guardTests(page: ReviewPage, url: string, review: Mock, preview: object) {
  describe("with the real request guard", () => {
    async function issueToken() {
      const token = await readToken(page, url);
      review.mockClear();
      return token;
    }

    it("accepts only the configured URL, one v4 id and GET or POST", async () => {
      mocks.config.mockReturnValueOnce(null);
      expect((await page(new Request(url))).status).toBe(403);
      for (const request of [
        new Request(url.replace(origin, "https://other.invalid")),
        new Request(url, { headers: { origin: "https://other.invalid" } }),
        new Request(url.replace("/api/", "/wrong/")),
        new Request(url.replace(id, "bad")),
        new Request(url.replace("-4e14-", "-1e14-")),
        new Request(url + "&id=" + id),
        new Request(url + "&action=save"),
        new Request(url, { method: "PUT" }),
      ]) {
        expect((await page(request)).status).toBe(403);
      }
      expect(review).not.toHaveBeenCalled();
    });

    it("requires an active owner Sales session even to read a receipt", async () => {
      for (const invalid of [
        null,
        { ...session, session: { id: "" } },
        { ...session, user: { id: "foreign" } },
        { ...session, profile: { ...session.profile, id: "foreign" } },
        { ...session, profile: { ...session.profile, role: "manager" } },
        { ...session, profile: { ...session.profile, status: "inactive" } },
      ]) {
        mocks.session.mockResolvedValueOnce(invalid);
        expect((await page(new Request(url))).status).toBe(403);
      }
      expect(review).not.toHaveBeenCalled();
    });

    it("binds confirmation to the review, origin, owner and original session", async () => {
      const token = await issueToken();
      mocks.session.mockResolvedValueOnce({ ...session, session: { id: "another-session" } });
      expect((await page(post(url, token))).status).toBe(403);
      mocks.config.mockReturnValueOnce({ ...config, owner: "other" });
      mocks.session.mockResolvedValueOnce({
        ...session,
        user: { id: "other" },
        profile: { ...session.profile, id: "other" },
      });
      expect((await page(post(url, token))).status).toBe(403);
      expect((await page(post(url.replace(id, focused.option_id), token))).status).toBe(403);
      expect((await page(post(url, token, "save", "https://other.invalid"))).status).toBe(403);
      expect((await page(post(url, "b".repeat(64)))).status).toBe(403);
      expect((await page(post(url, "bad", "cancel"))).status).toBe(403);
      expect(review).not.toHaveBeenCalled();
    });

    it("rejects ambiguous, edited and oversized forms before review", async () => {
      const token = await issueToken();
      const body = `action=save&csrf=${token}`;
      const headers = { origin, "content-type": "application/x-www-form-urlencoded" };
      for (const invalid of [
        "action=save",
        `csrf=${token}`,
        body + "&total=0",
        body + "&action=save",
        body + "&csrf=" + token,
        body.padEnd(8001, "&"),
      ]) {
        const request = new Request(url, { method: "POST", headers, body: invalid });
        expect((await page(request)).status).toBe(403);
      }
      expect((await page(post(url, token, "approve"))).status).toBe(403);
      const plainText = new Request(url, { method: "POST", headers: { origin }, body });
      expect((await page(plainText)).status).toBe(403);
      const oversized = post(url, token);
      oversized.headers.set("content-length", "8001");
      expect((await page(oversized)).status).toBe(403);
      expect(review).not.toHaveBeenCalled();
      review.mockResolvedValueOnce({ status: "stale", saved: false });
      const limit = new Request(url, { method: "POST", headers, body: body.padEnd(8000, "&") });
      expect((await page(limit)).status).toBe(409);
      expect(review).toHaveBeenCalledWith("sales", id, "save");
    });

    it("blocks a disabled pending view and any confirmation while disabled", async () => {
      const token = await issueToken();
      mocks.enabled.mockReturnValue(false);
      const response = await page(new Request(url));
      expect(response.status).toBe(403);
      const html = await response.text();
      expect(html).toContain("disabled");
      expect(html).not.toContain("<form");
      expect(html).not.toContain("Bundle");
      review.mockResolvedValueOnce({ status: "stale", saved: false });
      const refused = await page(new Request(url));
      expect(await refused.text()).toContain("disabled");
      review.mockRejectedValueOnce(new Error("Pending review denied"));
      const denied = await page(new Request(url));
      expect(await denied.text()).toContain("disabled");
      review.mockClear();
      expect((await page(post(url, token))).status).toBe(403);
      expect((await page(post(url, token, "cancel"))).status).toBe(403);
      expect(review).not.toHaveBeenCalled();
    });

    it("refuses stale or expired reviews without another form", async () => {
      const token = await issueToken();
      review.mockResolvedValueOnce({ status: "stale", saved: false });
      const response = await page(post(url, token));
      expect(response.status).toBe(409);
      const html = await response.text();
      // An earlier save can also become unreadable, so this page cannot rule one out.
      expect(html).not.toContain("Nothing was saved");
      expect(html).toContain("Check the opportunity for saved work");
      expect(html).not.toContain("<form");
    });

    it("withholds an expired pending form and keeps command errors private", async () => {
      review.mockResolvedValueOnce({ ...preview, expires: "2000-01-01T00:00:00Z" });
      const expired = await page(new Request(url));
      expect(expired.status).toBe(409);
      expect(await expired.text()).not.toContain("<form");
      review.mockRejectedValueOnce(new Error("private details"));
      const unavailable = await page(new Request(url));
      expect(unavailable.status).toBe(403);
      expect(await unavailable.text()).not.toContain("private details");
    });
  });
}

describe("proposal options", () => {
  it("shows all scope, pricing, internal reasons and the advisory suggestion", async () => {
    mockRequest();
    const response = await proposalOptionsPage(new Request(optionsUrl));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("private, no-store");
    expect(response.headers.get("content-security-policy")).toContain("form-action 'self'");
    const html = await response.text();
    expectScope(html);
    expect(html).toContain("Extended");
    expect(html).toContain("Three weeks");
    expect(html).toContain("Final artwork");
    expect(html).toContain("HKD 3,000.00");
    expect(html).toContain("Over by HKD 1,000.00");
    expect(html).toContain("Suggestion");
    expect(html).toContain("Within budget");
    expect(html).toContain("The only option within the planned budget.");
    expect(html).toContain(">Save proposal options</button>");
    expect(mocks.options).toHaveBeenCalledWith("sales", id, undefined);
  });

  it("does not infer a suggestion or variance without a budget", async () => {
    mocks.options.mockResolvedValueOnce({
      ...pending,
      snapshot: {
        ...snapshot,
        planned_budget: null,
        preference: null,
        suggestion: null,
        options: snapshot.options.map((option) => ({
          ...option,
          over_budget: false,
          budget_variance: null,
        })),
      },
    });
    const html = await (await proposalOptionsPage(new Request(optionsUrl))).text();
    expect(html).toContain("No suggestion");
    expect(html).toContain("No planned budget");
    expect(html).not.toMatch(/Remaining HKD|Over by HKD/);
  });

  it("verifies save and returns the same read-only receipt on repeated GET with the flag off", async () => {
    const { csrf, verify } = mockRequest("save");
    mocks.options.mockResolvedValue(saved);
    const response = await proposalOptionsPage(post(optionsUrl, csrf));
    expect(verify).toHaveBeenCalledWith(csrf);
    expect(mocks.options).toHaveBeenCalledWith("sales", id, "save");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Proposal options saved");
    expect(html).toContain(saved.receipt);
    expect(html).toContain(saved.option_set_id);
    expect(html).toContain("No quotation or approval was created");
    expect(html).not.toContain("<form");
    vi.restoreAllMocks();
    mocks.enabled.mockReturnValue(false);
    const replay = await proposalOptionsPage(new Request(optionsUrl));
    expect(replay.status).toBe(200);
    expect(await replay.text()).toBe(html);
    expect(mocks.options).toHaveBeenLastCalledWith("sales", id, undefined);
  });

  it("cancels without saving an option set", async () => {
    const { csrf } = mockRequest("cancel");
    mocks.options.mockResolvedValueOnce({ status: "cancelled", saved: false });
    const html = await (await proposalOptionsPage(post(optionsUrl, csrf, "cancel"))).text();
    expect(mocks.options).toHaveBeenCalledWith("sales", id, "cancel");
    expect(html).toContain("No proposal option set was saved");
    expect(html).not.toContain("<form");
  });

  it("enforces a byte limit on the actual body even without a Content-Length", async () => {
    const body = "action=save&csrf=" + "費".repeat(3000);
    const request = new Request(optionsUrl, {
      method: "POST",
      headers: { origin, "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    await expect(requests.proposalReviewRequest(request, optionsPath)).rejects.toThrow();
  });

  guardTests(proposalOptionsPage, optionsUrl, mocks.options, pending);
});

describe("proposal option promotion", () => {
  it("shows the chosen scope and the effect of creating a new draft", async () => {
    mockRequest();
    const request = new Request(promotionUrl);
    const response = await proposalOptionPromotionPage(request);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("private, no-store");
    expect(requests.proposalReviewRequest).toHaveBeenCalledWith(
      request,
      "/api/proposal-option-promotion",
    );
    expect(mocks.promotion).toHaveBeenCalledWith("sales", id, undefined);
    expect(mocks.options).not.toHaveBeenCalled();
    const html = await response.text();
    expectScope(html);
    expect(html).toContain("Create new draft quotation");
    expect(html).toContain("opportunity value");
    expect(html).toContain(">Save option as quotation draft</button>");
    expect(html).not.toContain("Save proposal options");
    expect(html).not.toContain(extended.name);
    expect(html).not.toContain(standard.rate_id);
  });

  it("identifies the exact existing draft, escaped number and updated brief", async () => {
    mocks.promotion.mockResolvedValueOnce({
      ...promotion,
      summary: {
        ...promotion.summary,
        destination: { mode: "update", quote_number: "Q6D<42>" },
      },
    });
    const html = await (await proposalOptionPromotionPage(new Request(promotionUrl))).text();
    expectScope(html);
    expect(html).toContain("Update existing draft quotation");
    expect(html).toContain("Q6D&lt;42&gt;");
    expect(html).toContain("new brief version");
    expect(html).not.toContain("Create new draft");
  });

  it("returns the promotion receipt on save, repeat confirmation and disabled GET", async () => {
    const token = await readToken(proposalOptionPromotionPage, promotionUrl);
    mocks.promotion.mockResolvedValue(promoted);
    const response = await proposalOptionPromotionPage(post(promotionUrl, token));
    expect(response.status).toBe(200);
    expect(mocks.promotion).toHaveBeenLastCalledWith("sales", id, "save");
    const html = await response.text();
    expect(html).toContain("Option saved as quotation draft");
    expect(html).toContain(promoted.receipt);
    expect(html).toContain("Focus &lt;A&gt;");
    expect(html).toContain("Q6DUAT42");
    expect(html).toContain("HKD 1,999.99");
    expect(html).toContain(promoted.opportunity_reference);
    expect(html).toContain("No approval was requested");
    expect(html).not.toContain("<form");
    expect(html).not.toContain(promoted.quote_id);
    expect(html).not.toContain(promoted.brief_id);
    const repeated = await proposalOptionPromotionPage(post(promotionUrl, token));
    expect(await repeated.text()).toBe(html);
    mocks.enabled.mockReturnValue(false);
    const replay = await proposalOptionPromotionPage(new Request(promotionUrl));
    expect(replay.status).toBe(200);
    expect(await replay.text()).toBe(html);
    expect(mocks.promotion).toHaveBeenLastCalledWith("sales", id, undefined);
    expect(mocks.options).not.toHaveBeenCalled();
  });

  it("shows a receipt even if the saved draft has no number yet", async () => {
    mocks.promotion.mockResolvedValueOnce({ ...promoted, quote_number: null });
    const response = await proposalOptionPromotionPage(new Request(promotionUrl));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(promoted.receipt);
    expect(html).not.toContain("null");
    expect(html).not.toContain(promoted.quote_id);
  });

  it("cancels without creating or updating a quotation draft", async () => {
    const { csrf, verify } = mockRequest("cancel");
    mocks.promotion.mockResolvedValueOnce({ status: "cancelled", saved: false });
    const response = await proposalOptionPromotionPage(post(promotionUrl, csrf, "cancel"));
    expect(verify).toHaveBeenCalledWith(csrf);
    expect(mocks.promotion).toHaveBeenCalledWith("sales", id, "cancel");
    const html = await response.text();
    expect(html).toContain("No quotation draft was created or updated");
    expect(html).not.toContain("<form");
  });

  it("rejects a proof issued for the other page even for the same review ID", async () => {
    const optionsProof = await readToken(proposalOptionsPage, optionsUrl);
    const promotionProof = await readToken(proposalOptionPromotionPage, promotionUrl);
    mocks.options.mockClear();
    mocks.promotion.mockClear();
    expect((await proposalOptionPromotionPage(post(promotionUrl, optionsProof))).status).toBe(403);
    expect((await proposalOptionsPage(post(optionsUrl, promotionProof))).status).toBe(403);
    expect(mocks.options).not.toHaveBeenCalled();
    expect(mocks.promotion).not.toHaveBeenCalled();
  });

  guardTests(proposalOptionPromotionPage, promotionUrl, mocks.promotion, promotion);
});
