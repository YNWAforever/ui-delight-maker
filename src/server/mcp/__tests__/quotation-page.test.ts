import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { quotationPage, managerPage } from "../quotation-page.server";

const f = vi.hoisted(() => ({
  identity: vi.fn(),
  profile: vi.fn(),
  revoked: vi.fn(),
  session: vi.fn(),
  review: vi.fn(),
  manager: vi.fn(),
}));
vi.mock("@/lib/auth/neon-auth.server", () => ({
  getNeonAuthIdentity: f.identity,
  sessionIsRevoked: f.revoked,
  getNeonAuthSession: f.session,
}));
vi.mock("@/server/repositories/profiles", () => ({ getProfileById: f.profile }));
vi.mock("@/server/commands/quotation-draft.server", () => ({
  reviewQuotation: f.review,
  managerQuotation: f.manager,
  privateSubmissionWindow: 3600000,
}));
vi.mock("../lead-draft-access.server", () => ({
  leadConfig: () => ({
    owner: "sales",
    key: "cd".repeat(32),
    origin: "https://clientops-uat-20260930.vercel.app",
  }),
}));
const origin = "https://clientops-uat-20260930.vercel.app";
const id = "26c458fa-e454-4e14-a905-8c191b5c6195";
const briefId = "46e13f70-5f8e-4c91-8ed6-6f9a01b7a004";
const sales = origin + "/api/quotation-review?id=" + id,
  manager = origin + "/api/quotation-approval?id=" + id;
const who = (role: string) => ({
  user: { id: role },
  session: { id: "session-" + role },
  profile: { id: role, status: "active", role },
});
const offer = {
  company: "Orchid <script>",
  title: "Webinar",
  business_unit: "fimmick",
  currency: "HKD",
  budget: "to confirm",
  payment_terms: "To confirm",
  valid_days: 30,
  rights: "One use",
  exclusions: "No sends",
  timeline: "To confirm",
  deliverables: "Invitations",
  reviewer: "manager",
  total: 6000,
  lines: [
    {
      quantity: 1,
      service: "Invitations",
      description: "Email and WhatsApp",
      reason: "Simulated rate",
      standard: null,
      discount: 0,
      gross: 6000,
      net: 6000,
      total: 6000,
      exception: true,
    },
  ],
};
const post = (url: string, csrf: string, action: string, site = origin, extra = {}) =>
  new Request(url, {
    method: "POST",
    headers: { origin: site },
    body: new URLSearchParams({ csrf, action, ...extra }),
  });
const token = (html: string) => html.match(/name="csrf" value="([0-9a-f]{64})"/)![1];
const receipt = "5d481769-9aec-47ea-aaa3-34bfbfc85369";
beforeEach(() => {
  vi.stubEnv("CLIENTOPS_QUOTATION_DRAFTS", "true");
  f.session.mockResolvedValue(who("sales"));
  f.review.mockResolvedValue({ offer, expires: Date.now() + 3600000, status: "preview" });
  f.manager.mockResolvedValue({ offer, digest: "a".repeat(64), status: "pending_manager" });
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});
it("quotation sales review is private, displays custom pricing and rejects cross-site or edited submissions", async () => {
  const r = await quotationPage(new Request(sales)),
    html = await r.text();
  expect(r.headers.get("cache-control")).toContain("no-store");
  expect(html).toContain("&lt;script&gt;");
  expect(html).toContain("6,000.00");
  expect(html).toContain("Simulated rate");
  expect(html).toContain("Save and request approval");
  expect(html).not.toContain("session-sales");
  const csrf = token(html);
  f.review.mockClear();
  for (const bad of [
    post(sales, csrf, "approve"),
    post(sales, csrf, "submit", "https://other.example"),
    post(sales, csrf, "submit", origin, { total: "1" }),
    post(sales, csrf, "submit", origin, { reviewer: "me" }),
  ])
    expect((await quotationPage(bad)).ok).toBe(false);
  expect(f.review).not.toHaveBeenCalled();
  f.review.mockResolvedValue({
    offer,
    receipt,
    quotationId: id,
    briefId,
    status: "pending_manager",
  });
  const redirected = await quotationPage(post(sales, csrf, "submit"));
  expect(redirected.status).toBe(303);
  expect(redirected.headers.get("location")).toBe(
    origin + "/sales-projects/" + briefId + "?receipt=" + receipt,
  );
  expect(f.review).toHaveBeenCalledWith("sales", id, "submit");
  const saved = await (await quotationPage(new Request(sales))).text();
  expect(saved).toContain(receipt);
  expect(saved).toContain(manager);
  expect(saved).toContain("/sales-projects/" + briefId);
  expect(saved).not.toContain('name="action"');
});
it("quotation approval requires an independent manager session and an unchanged reviewed digest", async () => {
  expect((await managerPage(new Request(manager))).ok).toBe(false);
  expect(f.manager).not.toHaveBeenCalled();
  f.session.mockResolvedValue(who("manager"));
  const r = await managerPage(new Request(manager)),
    html = await r.text(),
    csrf = token(html);
  expect(html).toContain("Approve draft");
  expect(html).toContain("Simulated rate");
  expect(html).not.toContain("session-manager");
  for (const bad of [
    post(manager, csrf, "approve", "null"),
    post(manager, csrf, "approve", origin, { total: "2" }),
    post(manager, csrf, "save"),
    post(manager, "a".repeat(64), "approve"),
  ])
    expect((await managerPage(bad)).ok).toBe(false);
  f.manager.mockResolvedValueOnce({ offer, digest: "b".repeat(64), status: "pending_manager" });
  expect((await managerPage(post(manager, csrf, "approve"))).ok).toBe(false);
  expect(f.manager.mock.calls.every((c) => !c[2])).toBe(true);
  f.manager
    .mockResolvedValueOnce({ offer, digest: "a".repeat(64), status: "pending_manager" })
    .mockResolvedValueOnce({
      offer,
      digest: "a".repeat(64),
      status: "approved",
      decisionReceipt: receipt,
    });
  const decided = await managerPage(post(manager, csrf, "approve"));
  expect(decided.status).toBe(303);
  expect(decided.headers.get("location")).toBe(origin + "/quotation-reviews?receipt=" + receipt);
  expect(f.manager).toHaveBeenCalledWith(
    "manager",
    id,
    expect.objectContaining({ action: "approve", digest: "a".repeat(64) }),
    undefined,
  );
});
it("opens a fresh submission for an assigned saved draft and pins the form to that reviewer and expiry", async () => {
  const assignedSubmission = { digest: "a".repeat(64), reviewerId: "manager" };
  const draft = {
    offer,
    status: "draft",
    receipt,
    quotationId: id,
    briefId,
    assignedSubmission,
  };
  f.review.mockResolvedValue(draft);
  const html = await (await quotationPage(new Request(sales))).text();
  expect(html).toContain("Review and submit for approval");
  expect(html).not.toContain("Save draft only");
  const csrf = token(html);
  const expires = html.match(/name="expires" value="(\d+)"/)![1];
  expect(
    (
      await quotationPage(
        post(sales, csrf, "submit-assigned", origin, {
          expires: String(Number(expires) + 60000),
        }),
      )
    ).status,
  ).toBe(403);
  f.review.mockResolvedValueOnce({
    ...draft,
    assignedSubmission: { ...assignedSubmission, reviewerId: "other" },
  });
  expect(
    (await quotationPage(post(sales, csrf, "submit-assigned", origin, { expires }))).status,
  ).toBe(403);
  const submissionReceipt = "bac28135-d966-4758-a5f7-ece652af735a";
  f.review.mockResolvedValueOnce(draft).mockResolvedValueOnce({
    ...draft,
    status: "pending_manager",
    submissionReceipt,
  });
  const submitted = await quotationPage(post(sales, csrf, "submit-assigned", origin, { expires }));
  expect(submitted.status).toBe(303);
  expect(submitted.headers.get("location")).toBe(
    origin + "/sales-projects/" + briefId + "?receipt=" + submissionReceipt,
  );
  expect(f.review).toHaveBeenCalledWith("sales", id, "submit-assigned", {
    ...assignedSubmission,
    expires: Number(expires),
  });
  f.review.mockResolvedValue({ ...draft, status: "pending_manager", submissionReceipt });
  const saved = await (await quotationPage(new Request(sales))).text();
  expect(saved).toContain(submissionReceipt);
  expect(saved).toContain(receipt);
  expect(saved).toContain(manager);
  expect(saved).toContain("/sales-projects/" + briefId);
  expect(saved).not.toContain("Submit for approval");
});
it("quotation pilot binds only the exact independent login, rejects revoked sessions and other verified logins", async () => {
  const { createHash } = await import("node:crypto");
  const login = "test-login";
  vi.stubEnv("CLIENTOPS_QUOTATION_REVIEWER", "manager");
  vi.stubEnv("CLIENTOPS_QUOTATION_PILOT_BRIEF", id);
  vi.stubEnv(
    "CLIENTOPS_QUOTATION_SIGNER",
    createHash("sha256")
      .update("uat-quotation-v1:manager:" + login)
      .digest("hex"),
  );
  f.session.mockResolvedValue({ ...who("manager"), user: { id: "unrelated" } });
  expect((await managerPage(new Request(manager))).status).toBe(403);
  f.session.mockResolvedValue(null);
  f.identity.mockResolvedValue({ user: { id: "unrelated" }, session: { id: "one" } });
  expect((await managerPage(new Request(manager))).status).toBe(403);
  f.identity.mockResolvedValue({ user: { id: login }, session: { id: "two" } });
  f.profile.mockImplementation(async (id: string) =>
    id === "manager" ? who("manager").profile : null,
  );
  f.revoked.mockReturnValueOnce(true);
  expect((await managerPage(new Request(manager))).status).toBe(403);
  expect(f.manager).not.toHaveBeenCalled();
  f.revoked.mockReturnValue(false);
  expect((await managerPage(new Request(manager))).status).toBe(200);
  expect(f.manager).toHaveBeenCalledWith("manager", id, undefined, id);
  expect((await quotationPage(new Request(sales))).status).toBe(403);
});
