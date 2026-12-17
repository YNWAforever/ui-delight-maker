import { createHmac } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  GuidedApprovalReceipt,
  GuidedApprovalReviewResult,
  GuidedApprovalReviewView,
  GuidedApprovalSummary,
} from "@/server/commands/guided-quote-approval.server";
import { guidedQuoteApprovalPage } from "../guided-quote-approval-page.server";

const f = vi.hoisted(() => ({
  origin: "https://clientops-uat-20260930.vercel.app",
  session: vi.fn(),
  enabled: vi.fn(() => true),
  read: vi.fn(),
  binding: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock("@/lib/auth/neon-auth.server", () => ({
  getNeonAuthSession: f.session,
}));

vi.mock("../lead-draft-access.server", () => ({
  leadConfig: () => ({ origin: f.origin, owner: "sales", key: "ab".repeat(32) }),
}));

vi.mock("@/server/commands/guided-quote-approval.server", () => ({
  guidedApprovalSubmissionEnabled: f.enabled,
  readGuidedApprovalReview: f.read,
  readGuidedApprovalReviewBinding: f.binding,
  confirmGuidedApprovalReview: f.confirm,
}));

const origin = f.origin;
const id = "26c458fa-e454-4e14-a905-8c191b5c6195";
const route = `${origin}/api/guided-quote-submission?id=${id}`;
const digest = "a".repeat(64);
const sessionId = "sales-session";
const csrfLabel = "guided-quote-approval-page-v1";
let csrf: string;

const singaporeTime = (value: string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Singapore",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(Date.parse(value));

const session = {
  session: { id: sessionId },
  user: { id: "sales" },
  profile: { id: "sales", role: "sales", status: "active" },
};

const summary: GuidedApprovalSummary = {
  quoteId: "5d481769-9aec-47ea-aaa3-34bfbfc85369",
  quoteNumber: "Q202600009",
  company: "Maple <script> & Quay",
  businessUnit: "fimmick",
  briefTitle: "Retention <Plan> & review",
  briefVersion: 3,
  currency: "HKD",
  total: 1980,
  validUntil: "2027-01-15",
  reviewer: { id: "reviewer-id", name: "UAT <Manager> & Co" },
  pricing: [
    {
      service: "CRM <Retainer>",
      description: "Monthly <support> & reporting",
      quantity: 2,
      standard: 1100,
      gross: 1100,
      discount: 10,
      net: 990,
      total: 1980,
      exception: true,
      reason: "Internal <reason> & margin",
    },
  ],
  budget: 2000,
  budgetVariance: 20,
  scope: {
    objective: "Grow <leads> & win",
    audience: "Retail <teams>",
    timeline: "Two weeks",
    kpi: "300 <enquiries>",
    dependencies: "Client's <assets>",
    exclusions: "Paid <media>",
  },
};

const receipt: GuidedApprovalReceipt = {
  reviewId: id,
  approvalId: "5e54c6a8-e24d-47eb-b618-f0d4c90e5181",
  receiptId: "f5e4af20-1e49-4a21-a811-2e625c960f17",
  quoteId: summary.quoteId,
  quoteNumber: summary.quoteNumber,
  ownerId: "sales",
  reviewerId: "reviewer-id",
  reviewerName: "UAT <Manager> & Co",
  currency: "HKD",
  total: 1980,
  briefVersion: 3,
  digest,
  confirmedAt: "2026-12-17T01:02:03.000Z",
};

const pending: GuidedApprovalReviewView = {
  reviewId: id,
  state: "pending",
  expiresAt: "2026-12-17T02:00:00.000Z",
  digest,
  reviewerId: "reviewer-id",
  summary,
  receipt: null,
  current: { quoteStatus: "draft", approvalStatus: "none" },
};

const confirmed: GuidedApprovalReviewView = {
  ...pending,
  state: "confirmed",
  receipt,
  current: { quoteStatus: "pending_approval", approvalStatus: "pending" },
};

const binding = {
  reviewId: id,
  state: "pending" as const,
  digest,
  reviewerId: "reviewer-id",
};

const csrfFrom = (html: string) => html.match(/name="csrf" value="([a-f0-9]{64})"/)?.[1] ?? "";

const expectedProof = createHmac("sha256", Buffer.from("ab".repeat(32), "hex"))
  .update(
    JSON.stringify([
      csrfLabel,
      "/api/guided-quote-submission",
      id,
      "sales",
      sessionId,
      digest,
      "reviewer-id",
    ]),
  )
  .digest("hex");

function post(
  options: {
    action?: string;
    csrf?: string;
    origin?: string | null;
    contentType?: string;
    body?: string;
    url?: string;
  } = {},
) {
  const body =
    options.body ??
    new URLSearchParams({
      action: options.action ?? "submit",
      csrf: options.csrf ?? csrf,
    }).toString();
  const headers = new Headers({
    "content-type": options.contentType ?? "application/x-www-form-urlencoded",
  });
  if (options.origin !== null) headers.set("origin", options.origin ?? origin);
  return new Request(options.url ?? route, { method: "POST", headers, body });
}

beforeEach(async () => {
  f.session.mockResolvedValue(session);
  f.enabled.mockReturnValue(true);
  f.read.mockResolvedValue(pending);
  f.binding.mockResolvedValue(binding);
  f.confirm.mockResolvedValue({ state: "review", review: confirmed });
  const html = await (await guidedQuoteApprovalPage(new Request(route))).text();
  csrf = csrfFrom(html);
  if (!csrf) throw new Error("Missing guided approval form proof");
  f.read.mockClear();
  f.binding.mockClear();
  f.confirm.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it("renders the private pending summary, pricing and internal reasons without confirming", async () => {
  const response = await guidedQuoteApprovalPage(new Request(route));
  const html = await response.text();
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("referrer-policy")).toBe("same-origin");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(response.headers.get("content-security-policy")).toContain("form-action 'self'");
  expect(html).toContain("Review and submit for approval");
  expect(html).toContain("Maple &lt;script&gt; &amp; Quay");
  expect(html).toContain("Q202600009");
  expect(html).toContain("brief v3");
  expect(html).toContain("UAT &lt;Manager&gt; &amp; Co");
  expect(html).toContain("2027-01-15");
  expect(html).toContain(singaporeTime(pending.expiresAt));
  expect(html).not.toContain(pending.expiresAt);
  expect(html).toContain("CRM &lt;Retainer&gt;");
  expect(html).toContain("Monthly &lt;support&gt; &amp; reporting");
  expect(html).toContain("10% discount");
  expect(html).toContain("Net unit HKD 990.00");
  expect(html).toContain("HKD 1,980.00");
  expect(html).toContain("HKD 2,000.00");
  expect(html).toContain("Internal &lt;reason&gt; &amp; margin");
  expect(html).toContain("Grow &lt;leads&gt; &amp; win");
  expect(html).toContain("does not issue or send the quotation");
  expect(html).not.toContain("Maple <script>");
  expect(html).not.toContain("Internal <reason>");
  expect(html).not.toContain("Proposed total");
  expect(html.replace(/<details\b[^>]*>[\s\S]*?<\/details>/g, "")).toContain(
    `<dt>Review link ID</dt><dd>${id}</dd>`,
  );
  expect(html).toContain("Review link ID");
  expect(html).toContain(id);
  expect(html).not.toContain("reviewer-id");
  expect(html).not.toContain(summary.quoteId);
  expect(html.match(/Q202600009/g)).toHaveLength(1);
  expect(html.match(/brief v3/g)).toHaveLength(1);
  expect(html.match(/UAT &lt;Manager&gt; &amp; Co/g)).toHaveLength(1);
  expect(html.match(/>Submit for approval<\/button>/g)).toHaveLength(1);
  expect(html).toContain('name="action" value="submit"');
  expect(html).toContain(`name="csrf" value="${csrf}"`);
  expect(html).toContain(`name="csrf" value="${expectedProof}"`);
  expect(html).not.toContain(sessionId);
  expect(f.read).toHaveBeenCalledWith("sales", id);
  expect(f.confirm).not.toHaveBeenCalled();
});

it("shows standard, fixed and discounted pricing with exact totals and reasons", async () => {
  const line = summary.pricing[0];
  const pricing = [
    {
      ...line,
      service: "Standard",
      standard: 28000,
      gross: 28000,
      discount: 0,
      net: 28000,
      total: 28000,
      exception: false,
      reason: "",
    },
    {
      ...line,
      service: "Fixed",
      standard: null,
      gross: 24000,
      discount: 0,
      net: 24000,
      total: 24000,
      exception: true,
      reason: "Budget <review>",
    },
    {
      ...line,
      service: "Discounted",
      standard: 28000,
      gross: 28000,
      discount: 10,
      net: 25200,
      total: 50400,
      exception: true,
      reason: "Retention & support",
    },
  ];
  f.read.mockResolvedValueOnce({
    ...pending,
    summary: { ...summary, pricing, total: 102400, budgetVariance: -1000 },
  });
  const html = await (await guidedQuoteApprovalPage(new Request(route))).text();
  expect(html).toContain("standard price");
  expect(html).toContain("proposed fixed unit price");
  expect(html).toContain("10% discount");
  expect(html).toContain("Standard rate HKD 28,000.00");
  expect(html).toContain("Unlisted price");
  expect(html).toContain("Net unit HKD 25,200.00");
  expect(html).toContain("HKD 50,400.00");
  expect(html).toContain("HKD 102,400.00");
  expect(html).toContain("Over by HKD 1,000.00");
  expect(html).toContain("Budget &lt;review&gt;");
  expect(html).toContain("Retention &amp; support");
});

it("escapes special-character currency once", async () => {
  f.read.mockResolvedValueOnce({
    ...pending,
    summary: { ...summary, currency: "HKD & <USD>" },
  });
  const html = await (await guidedQuoteApprovalPage(new Request(route))).text();
  expect(html).toContain("Standard rate HKD &amp; &lt;USD&gt; 1,100.00");
  expect(html).toContain("Total · HKD &amp; &lt;USD&gt; 1,980.00");
  expect(html).toContain("HKD &amp; &lt;USD&gt; 2,000.00");
  expect(html).not.toContain("&amp;amp;");
});

it("verifies the bound proof, redirects on confirmation and preserves the same receipt on replay", async () => {
  expect(csrf).toBe(expectedProof);
  const confirmedResponse = await guidedQuoteApprovalPage(
    post({ contentType: "application/x-www-form-urlencoded; charset=UTF-8" }),
  );
  expect(confirmedResponse.status).toBe(303);
  expect(confirmedResponse.headers.get("location")).toBe(route);
  expect(confirmedResponse.headers.get("cache-control")).toBe("private, no-store");
  expect(confirmedResponse.headers.get("referrer-policy")).toBe("same-origin");
  expect(f.confirm).toHaveBeenCalledTimes(1);
  expect(f.confirm).toHaveBeenCalledWith("sales", id);

  f.read.mockResolvedValue(confirmed);
  const replay = await guidedQuoteApprovalPage(post());
  expect(replay.status).toBe(303);
  expect(replay.headers.get("location")).toBe(route);
  expect(f.confirm).toHaveBeenCalledTimes(2);
  expect(f.confirm).toHaveBeenLastCalledWith("sales", id);

  f.confirm.mockClear();
  const receiptResponse = await guidedQuoteApprovalPage(new Request(route));
  const html = await receiptResponse.text();
  expect(receiptResponse.status).toBe(200);
  expect(receiptResponse.headers.get("cache-control")).toBe("private, no-store");
  expect(receiptResponse.headers.get("referrer-policy")).toBe("same-origin");
  expect(receiptResponse.headers.get("x-frame-options")).toBe("DENY");
  expect(html).toContain("<h1>Sent for the assigned manager's approval</h1>");
  expect(html.match(/Sent for the assigned manager's approval/g)).toHaveLength(2);
  expect(html).not.toContain("<h2>Sent for the assigned manager's approval</h2>");
  expect(html).toContain(receipt.receiptId);
  expect(html).toContain(receipt.approvalId);
  expect(html).toContain(receipt.reviewId);
  expect(html).toContain("Approval request ID");
  expect(html).toContain("Submission receipt ID");
  expect(html).toContain("Quote number");
  expect(html).toContain("Reviewer");
  expect(html.replace(/<details\b[^>]*>[\s\S]*?<\/details>/g, "")).toContain(
    `<dt>Review link ID</dt><dd>${id}</dd>`,
  );
  expect(html).toContain("Review link ID");
  expect(html).toContain("UAT &lt;Manager&gt; &amp; Co");
  expect(html).toContain(singaporeTime(receipt.confirmedAt));
  expect(html).toContain("Singapore time");
  expect(html).not.toContain(receipt.confirmedAt);
  expect(html).toContain("Q202600009");
  expect(html).toContain("HKD 1,980.00");
  expect(html).toContain("Pending manager approval");
  expect(html).not.toContain("pending_approval");
  expect(html).not.toContain(receipt.digest);
  expect(html).not.toContain(receipt.reviewerId);
  expect(html).not.toContain(summary.quoteId);
  expect(html).not.toContain("Submitted by");
  expect(html).not.toContain("UAT <Manager>");
  expect(html).not.toContain("Internal pricing reason");
  expect(html).not.toContain("Internal <reason>");
  expect(html).not.toContain("<form");
  expect(f.confirm).not.toHaveBeenCalled();
});

it("shows pending, approved and changes-requested current states without changing the receipt", async () => {
  const states = [
    ["pending_approval", "pending", "Pending manager approval"],
    ["approved", "approved", "Approved internally"],
    ["rejected", "rejected", "Changes requested"],
    ["draft", "approved", "Approval recorded · Current quotation changed"],
    ["pending_approval", "none", "Approval not current"],
    ["approved", "none", "Approval not current · Quotation approved"],
    ["sent", "approved", "Issued · Sending unconfirmed"],
    ["viewed", "approved", "Issued · Sending unconfirmed"],
    ["expired", "approved", "Quotation expired"],
    ["accepted", "approved", "Accepted"],
  ] as const;
  for (const [quoteStatus, approvalStatus, label] of states) {
    f.read.mockResolvedValueOnce({
      ...confirmed,
      current: { quoteStatus, approvalStatus },
    });
    const html = await (await guidedQuoteApprovalPage(new Request(route))).text();
    expect(html).toContain(`<dt>Status</dt><dd>${label}</dd>`);
    expect(html).not.toContain("pending_approval");
    expect(html).toContain(receipt.receiptId);
    expect(html).not.toContain("Internal pricing reason");
    expect(html).not.toContain("<form");
    expect(f.confirm).not.toHaveBeenCalled();
  }
});

it("uses verified issuance and send evidence with conservative labels", async () => {
  const states: Array<[GuidedApprovalReviewView["current"], string, string[]]> = [
    [
      {
        quoteStatus: "sent",
        approvalStatus: "approved",
        issued: true,
        currentIssued: true,
        sendRecorded: false,
      },
      "Issued · Sending unconfirmed",
      ["sent to the client", "delivered"],
    ],
    [
      {
        quoteStatus: "sent",
        approvalStatus: "approved",
        issued: true,
        currentIssued: true,
        sendRecorded: true,
      },
      "Issued · Send recorded by Sales",
      ["delivered"],
    ],
    [
      {
        quoteStatus: "sent",
        approvalStatus: "approved",
        issued: true,
        currentIssued: false,
        sendRecorded: false,
      },
      "Earlier issued version · Current quotation needs review",
      ["delivered"],
    ],
    [
      { quoteStatus: "expired", approvalStatus: "approved", issued: false },
      "Quotation expired",
      ["Approved ·", "delivered"],
    ],
    [
      { quoteStatus: "pending_approval", approvalStatus: "none" },
      "Approval not current",
      ["Pending manager approval"],
    ],
  ];
  for (const [current, label, forbidden] of states) {
    f.read.mockResolvedValueOnce({ ...confirmed, current });
    const html = await (await guidedQuoteApprovalPage(new Request(route))).text();
    expect(html).toContain(`<dt>Status</dt><dd>${label}</dd>`);
    expect(html).toContain(receipt.receiptId);
    expect(html).not.toContain("pending_approval");
    for (const text of forbidden) expect(html).not.toContain(text);
  }
});

it.each([
  ["expired", "Approval request expired"],
  ["cancelled", "Approval request cancelled"],
  ["superseded", "Approval request superseded"],
] as const)(
  "shows a no-write message and blocks submission for a %s review",
  async (state, title) => {
    f.read.mockResolvedValue({ ...pending, state });
    const page = await guidedQuoteApprovalPage(new Request(route));
    const html = await page.text();
    expect(page.status).toBe(410);
    expect(html).toContain(title);
    expect(html).toContain("Nothing was submitted");
    expect(html).not.toContain("Submit for approval");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("Internal pricing reason");
    expect(f.confirm).not.toHaveBeenCalled();

    f.confirm.mockResolvedValueOnce({
      state: "blocked",
      reason: state === "expired" ? "review_expired" : "review_unavailable",
      message: "Private blocked detail",
    });
    const blocked = await guidedQuoteApprovalPage(post());
    expect(blocked.status).toBe(410);
    expect(await blocked.text()).toContain("Nothing was submitted");
    expect(f.confirm).toHaveBeenCalledWith("sales", id);
  },
);

it.each([
  ["quote_changed", 409],
  ["reviewer_unavailable", 409],
  ["existing_approval", 409],
  ["conflict", 409],
  ["not_guided", 409],
  ["not_ready", 409],
  ["no_reviewer", 409],
  ["review_expired", 410],
] as const)("maps %s confirmation blocks to %i without leaking details", async (reason, status) => {
  f.confirm.mockResolvedValueOnce({
    state: "blocked",
    reason,
    message: "Private <message> & detail",
  } satisfies GuidedApprovalReviewResult);
  const response = await guidedQuoteApprovalPage(post());
  const html = await response.text();
  expect(response.status).toBe(status);
  expect(html).toContain("Nothing was submitted");
  expect(html).not.toContain("Private");
  expect(html).not.toContain("Maple");
  expect(html).not.toContain("Internal");
  expect(html).not.toContain("<form");
  expect(f.confirm).toHaveBeenCalledWith("sales", id);
});

it.each(["quote_changed", "reviewer_unavailable", "existing_approval"] as const)(
  "reaches confirmation and maps stale %s to 409 when the ready view is hidden",
  async (reason) => {
    f.read.mockResolvedValueOnce(null);
    f.binding.mockResolvedValueOnce(binding);
    f.confirm.mockResolvedValueOnce({
      state: "blocked",
      reason,
      message: "Private <blocked> detail",
    } satisfies GuidedApprovalReviewResult);
    const response = await guidedQuoteApprovalPage(post());
    const html = await response.text();
    expect(response.status).toBe(409);
    expect(html).toContain("Nothing was submitted");
    expect(html).not.toContain("Maple");
    expect(html).not.toContain("Internal");
    expect(html).not.toContain("Private");
    expect(f.binding).toHaveBeenCalledWith("sales", id);
    expect(f.confirm).toHaveBeenCalledWith("sales", id);
  },
);

it("keeps access refusals and invalid proofs at 403 when the ready view is hidden", async () => {
  f.read.mockResolvedValue(null);
  f.binding.mockResolvedValueOnce(null);
  expect((await guidedQuoteApprovalPage(post())).status).toBe(403);
  expect(f.binding).toHaveBeenCalledWith("sales", id);
  expect(f.confirm).not.toHaveBeenCalled();

  f.binding.mockResolvedValueOnce(binding);
  expect((await guidedQuoteApprovalPage(post({ csrf: "b".repeat(64) }))).status).toBe(403);
  expect(f.confirm).not.toHaveBeenCalled();

  f.binding.mockResolvedValueOnce({ ...binding, reviewerId: "other-reviewer" });
  expect((await guidedQuoteApprovalPage(post())).status).toBe(403);
  expect(f.confirm).not.toHaveBeenCalled();
});

it("keeps a non-terminal review_unavailable result denied and maps supersession to 410", async () => {
  f.confirm.mockResolvedValueOnce({
    state: "blocked",
    reason: "review_unavailable",
    message: "Private <message> & detail",
  } satisfies GuidedApprovalReviewResult);
  const deniedResponse = await guidedQuoteApprovalPage(post());
  expect(deniedResponse.status).toBe(403);
  expect(await deniedResponse.text()).not.toContain("Private");
  expect(f.confirm).toHaveBeenCalledWith("sales", id);

  f.read.mockResolvedValueOnce(null);
  f.binding
    .mockResolvedValueOnce(binding)
    .mockResolvedValueOnce({ ...binding, state: "superseded" });
  f.confirm.mockResolvedValueOnce({
    state: "blocked",
    reason: "review_unavailable",
    message: "Private <message> & detail",
  } satisfies GuidedApprovalReviewResult);
  const superseded = await guidedQuoteApprovalPage(post());
  expect(superseded.status).toBe(410);
  expect(await superseded.text()).toContain("Approval request superseded");
  expect(f.confirm).toHaveBeenCalledTimes(2);
});

it("refuses invalid sessions, origins, forms, CSRF and methods before confirmation", async () => {
  const invalid: Array<[string, Request, unknown]> = [
    ["absent session", new Request(route), null],
    ["wrong user", post(), { ...session, user: { id: "other" } }],
    ["wrong profile", post(), { ...session, profile: { ...session.profile, id: "other" } }],
    ["wrong role", post(), { ...session, profile: { ...session.profile, role: "manager" } }],
    [
      "inactive profile",
      post(),
      { ...session, profile: { ...session.profile, status: "suspended" } },
    ],
    [
      "wrong GET origin",
      new Request(`https://other.invalid/api/guided-quote-submission?id=${id}`),
      session,
    ],
    ["wrong path", post({ url: `${origin}/api/guided-quote-approval?id=${id}` }), session],
    ["extra query key", new Request(`${route}&extra=1`), session],
    ["invalid UUID", new Request(`${origin}/api/guided-quote-submission?id=bad`), session],
    ["wrong POST origin", post({ origin: "https://other.invalid" }), session],
    ["absent POST origin", post({ origin: null }), session],
    ["wrong content type", post({ contentType: "application/json" }), session],
    ["duplicate action", post({ body: `action=submit&action=submit&csrf=${csrf}` }), session],
    ["duplicate csrf", post({ body: `action=submit&csrf=${csrf}&csrf=${csrf}` }), session],
    ["missing action", post({ body: `csrf=${csrf}` }), session],
    ["missing csrf", post({ body: "action=submit" }), session],
    ["wrong action", post({ body: `action=cancel&csrf=${csrf}` }), session],
    ["extra form key", post({ body: `action=submit&csrf=${csrf}&extra=1` }), session],
    ["invalid csrf", post({ csrf: "b".repeat(64) }), session],
    [
      "oversized body",
      post({ body: `action=submit&csrf=${csrf}&padding=${"x".repeat(8000)}` }),
      session,
    ],
    ["PUT method", new Request(route, { method: "PUT" }), session],
    ["DELETE method", new Request(route, { method: "DELETE" }), session],
  ];

  for (const [name, request, who] of invalid) {
    f.session.mockResolvedValue(who);
    f.confirm.mockClear();
    const response = await guidedQuoteApprovalPage(request);
    const html = await response.text();
    expect(response.status, name).toBe(403);
    expect(html, name).not.toContain("Maple");
    expect(html, name).not.toContain("Internal");
    expect(html, name).not.toContain(sessionId);
    expect(html, name).not.toContain(csrf);
    expect(f.confirm, name).not.toHaveBeenCalled();
  }
});

it("blocks pending forms and writes when disabled but preserves confirmed receipts", async () => {
  f.enabled.mockReturnValue(false);
  f.read.mockResolvedValueOnce(pending);
  const pendingPage = await guidedQuoteApprovalPage(new Request(route));
  const pendingHtml = await pendingPage.text();
  expect(pendingPage.status).toBe(403);
  expect(pendingHtml).not.toContain("Maple");
  expect(pendingHtml).not.toContain("Internal");
  expect(pendingHtml).not.toContain("<form");

  const write = await guidedQuoteApprovalPage(post());
  expect(write.status).toBe(403);
  expect(f.confirm).not.toHaveBeenCalled();

  f.read.mockResolvedValueOnce({ ...pending, state: "expired" });
  expect((await guidedQuoteApprovalPage(new Request(route))).status).toBe(410);

  f.read.mockResolvedValueOnce(confirmed);
  const history = await guidedQuoteApprovalPage(new Request(route));
  const historyHtml = await history.text();
  expect(history.status).toBe(200);
  expect(historyHtml).toContain("Sent for the assigned manager's approval");
  expect(historyHtml).toContain(receipt.receiptId);
  expect(historyHtml).not.toContain("Internal pricing reason");
  expect(historyHtml).not.toContain("<form");
  expect(f.confirm).not.toHaveBeenCalled();
});

it("records exactly one pending GET event with the verified review and quote", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const response = await guidedQuoteApprovalPage(new Request(route));
  expect(response.status).toBe(200);
  expect(await response.text()).not.toContain(receipt.receiptId);
  expect(info.mock.calls).toEqual([
    [
      "[guided-approval]",
      {
        method: "GET",
        httpStatus: 200,
        outcome: "pending",
        state: "pending",
        reviewId: id,
        quoteNumber: summary.quoteNumber,
      },
    ],
  ]);
});

it("records matching persisted identifiers on the confirmation redirect and receipt GET", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const redirect = await guidedQuoteApprovalPage(post());
  expect(redirect.status).toBe(303);
  expect(redirect.headers.get("location")).toBe(route);
  expect(redirect.headers.get("cache-control")).toBe("private, no-store");

  f.read.mockResolvedValueOnce(confirmed);
  const response = await guidedQuoteApprovalPage(new Request(redirect.headers.get("location")!));
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain(receipt.approvalId);
  expect(html).toContain(receipt.receiptId);

  const identifiers = {
    outcome: "confirmed",
    state: "confirmed",
    reviewId: id,
    quoteNumber: receipt.quoteNumber,
    approvalId: receipt.approvalId,
    receiptId: receipt.receiptId,
  };
  expect(info.mock.calls).toEqual([
    ["[guided-approval]", { method: "POST", httpStatus: 303, ...identifiers }],
    ["[guided-approval]", { method: "GET", httpStatus: 200, ...identifiers }],
  ]);
  const logged = JSON.stringify(info.mock.calls);
  for (const sensitive of [
    summary.company,
    summary.pricing[0].reason,
    receipt.reviewerName,
    sessionId,
    csrf,
    digest,
    String(receipt.total),
  ]) {
    expect(logged).not.toContain(sensitive);
  }
});

it.each(["expired", "superseded", "cancelled"] as const)(
  "records a %s GET without receipt evidence",
  async (state) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    f.read.mockResolvedValueOnce({ ...pending, state });
    expect((await guidedQuoteApprovalPage(new Request(route))).status).toBe(410);
    expect(info.mock.calls).toEqual([
      [
        "[guided-approval]",
        { method: "GET", httpStatus: 410, outcome: state, state, reviewId: id },
      ],
    ]);
  },
);

it("records stale confirmation as blocked even if the initial read was confirmed", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  f.read.mockResolvedValueOnce(confirmed);
  f.confirm.mockResolvedValueOnce({
    state: "blocked",
    reason: "quote_changed",
    message: "Private stale detail",
  } satisfies GuidedApprovalReviewResult);
  expect((await guidedQuoteApprovalPage(post())).status).toBe(409);
  expect(info.mock.calls).toEqual([
    [
      "[guided-approval]",
      { method: "POST", httpStatus: 409, outcome: "blocked", state: null, reviewId: id },
    ],
  ]);
});

it("records actual session and CSRF refusals without identifiers or authentication material", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  f.session.mockResolvedValueOnce(null);
  expect((await guidedQuoteApprovalPage(new Request(route))).status).toBe(403);
  expect((await guidedQuoteApprovalPage(post({ csrf: "b".repeat(64) }))).status).toBe(403);
  expect(info.mock.calls).toEqual([
    ["[guided-approval]", { method: "GET", httpStatus: 403, outcome: "denied", state: null }],
    ["[guided-approval]", { method: "POST", httpStatus: 403, outcome: "denied", state: null }],
  ]);
  expect(f.confirm).not.toHaveBeenCalled();
});

it("distinguishes a backend exception with the original validator refusal message", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  f.read.mockRejectedValueOnce(new Error("Guided approval unavailable"));

  const response = await guidedQuoteApprovalPage(new Request(route));
  expect(response.status).toBe(403);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(info.mock.calls).toEqual([
    [
      "[guided-approval]",
      { method: "GET", httpStatus: 403, outcome: "internal_error", state: null },
    ],
  ]);
});

it("correlates an uncertain POST with a later verified receipt by review ID", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  f.confirm.mockRejectedValueOnce(new Error("Private confirmation failure"));

  const response = await guidedQuoteApprovalPage(post());
  expect(response.status).toBe(403);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("location")).toBeNull();
  const html = await response.text();
  expect(html).toContain("Guided approval request unavailable");
  expect(html).not.toContain("Private confirmation failure");
  expect(html).not.toContain(receipt.receiptId);

  f.read.mockResolvedValueOnce(confirmed);
  const recovered = await guidedQuoteApprovalPage(new Request(route));
  expect(recovered.status).toBe(200);
  expect(await recovered.text()).toContain(receipt.receiptId);
  expect(info.mock.calls).toEqual([
    [
      "[guided-approval]",
      { method: "POST", httpStatus: 403, outcome: "internal_error", state: null, reviewId: id },
    ],
    [
      "[guided-approval]",
      {
        method: "GET",
        httpStatus: 200,
        outcome: "confirmed",
        state: "confirmed",
        reviewId: id,
        quoteNumber: receipt.quoteNumber,
        approvalId: receipt.approvalId,
        receiptId: receipt.receiptId,
      },
    ],
  ]);
});
