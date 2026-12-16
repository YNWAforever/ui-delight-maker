import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { guidedQuotePage } from "../guided-quote-page.server";

const f = vi.hoisted(() => ({
  identity: vi.fn(),
  session: vi.fn(),
  revoked: vi.fn(),
  profile: vi.fn(),
  view: vi.fn(),
  decide: vi.fn(),
}));
vi.mock("@/lib/auth/neon-auth.server", () => ({
  getNeonAuthIdentity: f.identity,
  getNeonAuthSession: f.session,
  sessionIsRevoked: f.revoked,
}));
vi.mock("@/server/repositories/profiles", () => ({ getProfileById: f.profile }));
vi.mock("@/server/commands/guided-quote-decision.server", () => ({
  guidedQuoteDecisionEnabled: () => process.env.CLIENTOPS_GUIDED_QUOTE_DECISIONS === "true",
  getGuidedQuoteReview: f.view,
  decideGuidedQuote: f.decide,
}));
vi.mock("../lead-draft-access.server", () => ({
  leadConfig: () => ({
    owner: "sales",
    key: "cd".repeat(32),
    origin,
  }),
}));

const origin = "https://clientops-uat-20260930.vercel.app";
const id = "26c458fa-e454-4e14-a905-8c191b5c6195";
const route = origin + "/api/guided-quote-approval?id=" + id;
const login = "test-manager-login";
const manager = { id: "manager", role: "manager", status: "active" };
const who = (role: string) => ({
  user: { id: role === "manager" ? login : role },
  session: { id: "session-" + role },
  profile: { id: role, role, status: "active" },
});
const pending = {
  approvalId: id,
  approvalStatus: "pending",
  rowVersion: 3,
  requestedBy: "sales",
  assignedTo: "manager",
  reviewer: { id: "manager", name: "UAT manager", activeManager: true, blocked: false },
  assignmentRevoked: false,
  ownerActive: true,
  quoteId: "5d481769-9aec-47ea-aaa3-34bfbfc85369",
  number: "Q202600002",
  quoteStatus: "pending_approval",
  company: "Fictional <script> Studio",
  businessUnit: "fimmick",
  currency: "HKD",
  total: 4500,
  validUntil: "2026-12-31",
  issuedVersionId: null,
  approvedBy: null,
  paymentTerms: "30 days from invoice",
  scope: {
    title: "December Lab WhatsApp campaign scope",
    objective: "Fictional webinar invitations",
    audience: "Opted-in webinar contacts",
    timeline: "Invitation 16 December, reminder 18 December",
    kpi: "Track completed registrations",
    budget: 5000,
    dependencies: "Confirm registration link",
    exclusions: "Sending is outside scope",
    currency: "HKD",
    deliverables: [],
  },
  pricing: [
    {
      service: "WhatsApp invitation",
      description: "Invitation copy",
      quantity: 1,
      discount: 0,
      reason: "Fictional UAT unlisted rate",
      standard: null,
      gross: 3000,
      net: 3000,
      total: 3000,
      exception: true,
    },
  ],
  briefVersion: 2,
  digest: "a".repeat(64),
  stale: false,
  pendingReady: true,
  createdAt: "2026-12-14T16:24:52.713Z",
  decidedAt: null,
  notes: null,
  decisionReceiptId: null,
};
const token = (html: string) => html.match(/name="csrf" value="([0-9a-f]{64})"/)![1];
const post = (
  url: string,
  csrf: string,
  action: string,
  site = origin,
  extra: Record<string, string> = {},
) =>
  new Request(url, {
    method: "POST",
    headers: { origin: site },
    body: new URLSearchParams({ csrf, action, ...extra }),
  });
const receipt = "f5e4af20-1e49-4a21-a811-2e625c960f17";

beforeEach(() => {
  vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_DECISIONS", "true");
  vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_REVIEWER", "manager");
  vi.stubEnv(
    "CLIENTOPS_GUIDED_QUOTE_SIGNER",
    createHash("sha256")
      .update("uat-guided-quote-v1:manager:" + login)
      .digest("hex"),
  );
  f.session.mockResolvedValue(null);
  f.identity.mockResolvedValue({ user: { id: login }, session: { id: "session-manager" } });
  f.revoked.mockReturnValue(false);
  f.profile.mockImplementation(async (profileId: string) =>
    profileId === "manager" ? manager : null,
  );
  f.view.mockResolvedValue(pending);
  f.decide.mockResolvedValue({
    receiptId: receipt,
    approvalId: id,
    quoteId: pending.quoteId,
    decision: "approved",
    notes: "Checked",
    decidedAt: new Date().toISOString(),
    reviewerId: "manager",
  });
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it("shows one pending quotation to the bound manager and accepts only a valid one-use browser form", async () => {
  const response = await guidedQuotePage(new Request(route));
  const html = await response.text();
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(html).toContain("Fictional &lt;script&gt; Studio");
  expect(html).toContain("HKD 4,500.00");
  expect(html).toContain("Fictional UAT unlisted rate");
  expect(html).toContain("Manager notes (shared with the salesperson)");
  expect(html).toContain("Approve quotation");
  expect(html).toContain("Reject with reason");
  expect(html).not.toContain("session-manager");
  const csrf = token(html);
  f.decide.mockClear();
  for (const bad of [
    post(route, csrf, "approve", "https://other.example"),
    post(route, csrf, "approve", origin, { total: "1" }),
    post(route, csrf, "save"),
    post(route, "b".repeat(64), "approve"),
  ])
    expect((await guidedQuotePage(bad)).ok).toBe(false);
  expect(f.decide).not.toHaveBeenCalled();
  expect((await guidedQuotePage(post(route, csrf, "reject"))).status).toBe(400);
  expect(f.decide).not.toHaveBeenCalled();
  const approved = await guidedQuotePage(
    post(route, csrf, "approve", origin, { notes: " Approved internally " }),
  );
  expect(approved.status).toBe(303);
  expect(approved.headers.get("location")).toBe(route);
  expect(f.decide).toHaveBeenCalledWith({
    approvalId: id,
    actor: "manager",
    decision: "approve",
    notes: "Approved internally",
    expectedVersion: 3,
    expectedDigest: pending.digest,
  });
});

it("shows the saved terminal decision and receipt without another decision form", async () => {
  f.view.mockResolvedValue({
    ...pending,
    approvalStatus: "rejected",
    quoteStatus: "rejected",
    assignmentRevoked: true,
    rowVersion: 4,
    notes: "Please confirm the registration link.",
    decidedAt: "2026-12-15T01:00:00.000Z",
    decisionReceiptId: receipt,
    pendingReady: false,
  });
  const response = await guidedQuotePage(new Request(route));
  const html = await response.text();
  expect(response.status).toBe(200);
  expect(html).toContain("Quotation rejected");
  expect(html).toContain(receipt);
  expect(html).toContain("Please confirm the registration link.");
  expect(html).toContain("No client quotation was issued or sent.");
  expect(html).not.toContain('name="action"');
  f.decide.mockClear();
  expect((await guidedQuotePage(post(route, "c".repeat(64), "approve"))).status).toBe(303);
  expect(f.decide).not.toHaveBeenCalled();
});

it("distinguishes a recorded manager approval from later quotation issuance", async () => {
  f.view.mockResolvedValue({
    ...pending,
    approvalStatus: "approved",
    quoteStatus: "sent",
    decisionReceiptId: receipt,
    issuedVersionId: "version-one",
    pendingReady: false,
  });
  const html = await (await guidedQuotePage(new Request(route))).text();
  expect(html).toContain("A version was issued after this decision");
  expect(html).not.toContain("No client quotation");
});

it("refuses Sales, wrong identities, revoked sessions, stale forms and a disabled pilot", async () => {
  f.session.mockResolvedValue(who("sales"));
  expect((await guidedQuotePage(new Request(route))).status).toBe(403);
  expect(f.view).not.toHaveBeenCalled();
  f.session.mockResolvedValue(null);
  f.identity.mockResolvedValue({ user: { id: "someone-else" }, session: { id: "other" } });
  expect((await guidedQuotePage(new Request(route))).status).toBe(403);
  f.identity.mockResolvedValue({ user: { id: login }, session: { id: "session-manager" } });
  f.revoked.mockReturnValueOnce(true);
  expect((await guidedQuotePage(new Request(route))).status).toBe(403);
  f.revoked.mockReturnValue(false);
  f.session.mockResolvedValue({ ...who("manager"), user: { id: "wrong-manager-login" } });
  expect((await guidedQuotePage(new Request(route))).status).toBe(403);
  f.session.mockResolvedValue(null);
  f.view.mockResolvedValue({ ...pending, assignmentRevoked: true, pendingReady: false });
  expect((await guidedQuotePage(new Request(route))).status).toBe(403);
  f.view.mockResolvedValue(pending);
  const csrf = token(await (await guidedQuotePage(new Request(route))).text());
  f.view.mockResolvedValue({ ...pending, rowVersion: 4 });
  expect((await guidedQuotePage(post(route, csrf, "approve"))).status).toBe(403);
  vi.stubEnv("CLIENTOPS_GUIDED_QUOTE_DECISIONS", "false");
  expect((await guidedQuotePage(new Request(route))).status).toBe(403);
});

it("compares fixed prices and discounts for the assigned manager alone", async () => {
  const standard = {
    ...pending.pricing[0],
    standard: 28000,
    gross: 28000,
    net: 28000,
    total: 28000,
    exception: false,
    reason: "",
  };
  const pricing = [
    standard,
    {
      ...standard,
      gross: 24000,
      net: 24000,
      total: 24000,
      exception: true,
      reason: "Budget <review>",
    },
    {
      ...standard,
      discount: 10,
      net: 25200,
      total: 25200,
      exception: true,
      reason: "Retention & support",
    },
  ];
  f.view.mockResolvedValue({ ...pending, pricing, total: 77200 });
  const html = await (await guidedQuotePage(new Request(route))).text();
  expect(html).toContain("Proposed fees");
  expect(html).toContain("Standard rate 28,000.00");
  expect(html).toContain("24,000.00 · proposed fixed unit price");
  expect(html).toContain("10% discount");
  expect(html).toContain("Net unit 25,200.00");
  expect(html).toContain("HKD 77,200.00");
  expect(html.match(/Manager review required/g)).toHaveLength(2);
  expect(html).toContain("Shared pricing reason: Budget &lt;review&gt;");
  expect(html).toContain("Retention &amp; support");
  f.view.mockResolvedValueOnce({
    ...pending,
    pricing,
    reviewer: { ...pending.reviewer, id: "other" },
  });
  const denied = await guidedQuotePage(new Request(route));
  expect(denied.status).toBe(403);
  expect(await denied.text()).not.toContain("Retention");
});
