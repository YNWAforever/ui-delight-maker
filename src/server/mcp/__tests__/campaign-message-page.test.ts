import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { messagePage } from "../campaign-message-page.server";
const mocks = vi.hoisted(() => ({ session: vi.fn(), review: vi.fn() }));
vi.mock("@/lib/auth/neon-auth.server", () => ({ getNeonAuthSession: mocks.session }));
vi.mock("@/server/commands/message-review.server", () => ({ reviewMessages: mocks.review }));
vi.mock("../lead-draft-access.server", () => ({
  leadConfig: () => ({
    owner: "one",
    key: "ab".repeat(32),
    origin: "https://clientops-uat-20260930.vercel.app",
  }),
}));
const origin = "https://clientops-uat-20260930.vercel.app",
  id = "a17e85d6-83ae-4882-a42e-231083611293",
  url = origin + "/api/campaign-message-review?id=" + id;
const user = {
  user: { id: "one" },
  profile: { id: "one", role: "sales", status: "active" },
  session: { id: "private-session" },
};
const get = (u = url) => messagePage(new Request(u));
const post = (csrf: string, action = "save", site = origin, more = {}) =>
  messagePage(
    new Request(url, {
      method: "POST",
      headers: { origin: site },
      body: new URLSearchParams({ action, csrf, ...more }),
    }),
  );
beforeEach(() => {
  vi.stubEnv("CLIENTOPS_CAMPAIGN_OPERATIONS", "true");
  vi.stubEnv("CLIENTOPS_CAMPAIGN_MESSAGE_REVIEWS", "true");
  mocks.session.mockResolvedValue(user);
  mocks.review.mockResolvedValue({
    copy: {
      subject: "Hello <script>",
      emailBody: "Thank you",
      whatsappBody: "Reply STOP",
      cta: "Reply",
      reminder: "After webinar",
      timezone: "Asia/Hong_Kong",
      audience: { purpose: "thanks" },
    },
    campaign: "Sample",
    session: "Webinar",
    summary: { email: 0, whatsapp: 0, candidates: 4, excluded: 4 },
    expires: Date.now() + 10000,
  });
});
afterEach(() => vi.resetAllMocks());
it("message drafts preview requires the matching sales browser and never saves on GET", async () => {
  for (const value of [
    null,
    { ...user, user: { id: "other" } },
    { ...user, session: {} },
    { ...user, profile: { ...user.profile, role: "admin" } },
  ]) {
    mocks.session.mockResolvedValueOnce(value);
    expect((await get()).ok).toBe(false);
  }
  expect((await get(url + "&save=true")).ok).toBe(false);
  expect(mocks.review).not.toHaveBeenCalled();
  const response = await get(),
    html = await response.text();
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(html).toContain("&lt;script&gt;");
  expect(html).toContain("Save message drafts");
  expect(html).toContain("No eligible recipients.");
  expect(html).not.toContain("private-session");
  expect(mocks.review.mock.calls).toEqual([["one", id, undefined]]);
});
it("message drafts save binds a fixed action and session and redirects only to the committed receipt", async () => {
  const token = (await (await get()).text()).match(/name="csrf" value="([0-9a-f]{64})"/)![1];
  mocks.review.mockClear();
  expect((await post(token, "save", "https://wrong.example")).ok).toBe(false);
  expect((await post(token, "create")).ok).toBe(false);
  expect((await post(token, "save", origin, { company: "other" })).ok).toBe(false);
  expect(mocks.review).not.toHaveBeenCalled();
  mocks.session.mockResolvedValueOnce({ ...user, session: { id: "another" } });
  expect((await post(token)).ok).toBe(false);
  expect(mocks.review).not.toHaveBeenCalledWith("one", id, "save");
  const receipt = "b57e1433-a833-4c30-a344-423962a171ed";
  mocks.review.mockResolvedValue({ receipt, version: 1 });
  const result = await post(token);
  expect(result.status).toBe(303);
  expect(result.headers.get("location")).toBe(url);
  expect(mocks.review).toHaveBeenCalledWith("one", id, "save");
  const html = await (await get()).text();
  expect(html).toContain(receipt);
  expect(html).not.toContain("<form");
});
