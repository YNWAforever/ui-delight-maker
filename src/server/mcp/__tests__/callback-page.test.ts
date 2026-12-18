import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callbackPage } from "../callback-page.server";
const mocks = vi.hoisted(() => ({ session: vi.fn(), review: vi.fn(), provider: vi.fn() }));
vi.mock("@/lib/auth/neon-auth.server", () => ({ getNeonAuthSession: mocks.session }));
vi.mock("@/server/commands/callback-review.server", () => ({ browserReview: mocks.review }));
vi.mock("../callback-oauth.server", () => ({
  CALLBACK_RESOURCE: "https://clientops-uat-20260930.vercel.app/api/mcp-callbacks",
  callbackProvider: mocks.provider,
}));
const origin = "https://clientops-uat-20260930.vercel.app";
const id = "41de36d6-c633-4552-860d-d5a4d69d815f";
const url = origin + "/api/callback-review?id=" + id;
const auth = {
  session: { id: "opaque-session" },
  profile: { id: "owner", role: "sales", status: "active" },
  user: { id: "owner" },
};
const get = (target = url) => callbackPage(new Request(target));
const post = (csrf: string, action = "confirm", site = origin, target = url) =>
  callbackPage(
    new Request(target, {
      method: "POST",
      headers: { origin: site },
      body: new URLSearchParams({ csrf, action }),
    }),
  );
async function token() {
  const page = await get();
  expect(page.status).toBe(200);
  const match = (await page.text()).match(/name="csrf" value="([0-9a-f]{64})"/);
  expect(match).toBeTruthy();
  return match![1];
}
beforeEach(() => {
  vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "false");
  vi.stubEnv("CLIENTOPS_CALLBACK_HOST_PROMPT", "true");
  vi.stubEnv("CLIENTOPS_CALLBACK_REHEARSAL_KEY", "bb".repeat(32));
  vi.stubEnv("CLIENTOPS_CALLBACK_PILOT_OWNER", "owner");
  mocks.provider.mockReturnValue({ baseUrl: origin });
  mocks.session.mockResolvedValue(auth);
  mocks.review.mockResolvedValue({
    fields: {
      title: "Consultation <script>alert(1)</script>",
      campaign: "Demo",
      session: "June",
      session_date: "2026-06-01",
      priority: "medium",
      owner: "You",
      due_date: "2026-12-31",
      code: "CB-0000000000",
      person: "Ada <Guest>",
      email: "ada@example.com",
      phone: "+85290000000",
      timezone: "Asia/Hong_Kong",
    },
    expires: Date.now() + 290000,
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});
it("requires the UAT host and the named active browser session before loading any details", async () => {
  for (const target of [
    url + "&id=" + id,
    url + "&action=confirm",
    url.replace(origin, "https://wrong.example"),
    url.replace(id, "bad"),
  ]) {
    expect((await get(target)).ok).toBe(false);
  }
  for (const value of [
    null,
    { ...auth, user: { id: "other" } },
    { ...auth, profile: { ...auth.profile, id: "other" } },
    { ...auth, session: {} },
  ]) {
    mocks.session.mockResolvedValueOnce(value);
    expect((await get()).ok).toBe(false);
  }
  vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "true");
  expect((await get()).ok).toBe(false);
  expect(mocks.review).not.toHaveBeenCalled();
});
it("escapes task details, keeps the session private and never changes a review on GET", async () => {
  const r = await get(),
    html = await r.text();
  expect(html).toContain("2026-12-31");
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain("opaque-session");
  expect(html).not.toContain("<script");
  expect(r.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(r.headers.get("cache-control")).toContain("no-store");
  expect(r.headers.get("referrer-policy")).toBe("same-origin");
  expect(mocks.review.mock.calls).toEqual([["owner", id, undefined]]);
});
it("binds a same-origin POST to the displayed review and the same browser session", async () => {
  const key = await token();
  mocks.review.mockClear();
  for (const bad of [
    post(key, "confirm", "https://wrong.example"),
    post(key, "confirm", "null"),
    post(key, "save"),
    post("0".repeat(64)),
    post(key, "confirm", origin, url.replace("41de", "51de")),
  ])
    expect((await bad).ok).toBe(false);
  mocks.session.mockResolvedValueOnce({ ...auth, session: { id: "other-session" } });
  expect((await post(key)).ok).toBe(false);
  expect(mocks.review).not.toHaveBeenCalled();
  const result = await post(key);
  expect(await result.text()).toContain("Test confirmed. No task was created.");
  expect(mocks.review).toHaveBeenCalledWith("owner", id, "confirm");
  expect(await (await post(key, "cancel")).text()).toContain("Nothing was saved.");
  expect(mocks.review).toHaveBeenCalledWith("owner", id, "cancel");
});
it("withholds details and success when permission or evidence changes", async () => {
  const key = await token();
  mocks.review.mockRejectedValue(new Error("internal detail"));
  const r = await post(key);
  expect(r.ok).toBe(false);
  expect(await r.text()).not.toMatch(/internal detail|Test confirmed/);
});
it("shows Create one task only for the signed browser path and reports only a committed receipt", async () => {
  const testToken = await token();
  vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "true");
  vi.stubEnv("CLIENTOPS_CALLBACK_CLICK_VERIFIED", "browser");
  vi.stubEnv("CLIENTOPS_CALLBACK_SAVE_KEY", "cc".repeat(32));
  const html = await (await get()).text();
  expect(html).toContain("Create one task");
  expect(html).toContain("Person");
  expect(html).toContain("Ada &lt;Guest&gt;");
  expect(html).not.toContain("ada@example.com");
  expect(html).not.toContain("+85290000000");
  expect(html).not.toContain("Test only");
  const key = await token();
  expect(key).not.toBe(testToken);
  mocks.review.mockClear();
  expect((await post(testToken, "create")).ok).toBe(false);
  expect((await post(key, "confirm")).ok).toBe(false);
  expect(mocks.review.mock.calls).toEqual([["owner", id, "receipt"]]);
  expect((await post(key, "create")).ok).toBe(false);
  const receipt = "04e2f688-2a7a-4252-a0cf-84a7d08b75d8";
  mocks.review.mockResolvedValue({ receipt });
  const submission = await post(key, "create");
  expect(submission.status).toBe(303);
  expect(submission.headers.get("location")).toBe(url);
  expect(submission.headers.get("cache-control")).toContain("no-store");
  const result = await (await get()).text();
  expect(result).toContain("Callback task created");
  expect(result).toContain(receipt);
  expect(result).not.toContain("<form");
  expect(mocks.review).toHaveBeenCalledWith("owner", id, "create");
});
it("redirects a stale same-origin submission only to an existing receipt, never to a write", async () => {
  vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "true");
  vi.stubEnv("CLIENTOPS_CALLBACK_CLICK_VERIFIED", "browser");
  vi.stubEnv("CLIENTOPS_CALLBACK_SAVE_KEY", "cc".repeat(32));
  const oldToken = await token();
  vi.stubEnv("CLIENTOPS_CALLBACK_SAVE_KEY", "dd".repeat(32));
  mocks.review.mockClear();
  const receipt = "04e2f688-2a7a-4252-a0cf-84a7d08b75d8";
  mocks.review.mockResolvedValue({ receipt });
  expect((await post(oldToken, "create", "https://wrong.example")).status).toBe(403);
  expect(mocks.review).not.toHaveBeenCalled();
  const response = await post(oldToken, "create");
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(url);
  expect(mocks.review.mock.calls).toEqual([["owner", id, "receipt"]]);
  expect(await (await get()).text()).toContain(receipt);
  mocks.review.mockRejectedValue(new Error("not saved"));
  expect((await post(oldToken, "create")).status).toBe(403);
});
