import { beforeEach, expect, it, vi } from "vitest";
import { outcomePage } from "../callback-outcome-page.server";

const mocks = vi.hoisted(() => ({ session: vi.fn(), review: vi.fn() }));
vi.mock("@/lib/auth/neon-auth.server", () => ({ getNeonAuthSession: mocks.session }));
vi.mock("@/server/commands/callback-outcomes.server", () => ({
  outcomesEnabled: () => true,
  reviewOutcome: mocks.review,
}));
vi.mock("../lead-draft-access.server", () => ({
  leadConfig: () => ({
    owner: "one",
    key: "ab".repeat(32),
    origin: "https://clientops-uat-20260930.vercel.app",
  }),
}));
const origin = "https://clientops-uat-20260930.vercel.app";
const review = "a17e85d6-83ae-4882-a42e-231083611293";
const url = `${origin}/api/callback-outcome-review?id=${review}`;
const session = {
  user: { id: "one" },
  profile: { id: "one", role: "sales", status: "active" },
  session: { id: "session-1" },
};
const post = (csrf: string, requestOrigin = origin) =>
  outcomePage(
    new Request(url, {
      method: "POST",
      headers: { origin: requestOrigin },
      body: new URLSearchParams({ action: "save", csrf }),
    }),
  );

beforeEach(() => {
  vi.resetAllMocks();
  mocks.session.mockResolvedValue(session);
  mocks.review.mockResolvedValue({
    kind: "preview",
    expires: Date.now() + 3600000,
    code: "CB-0405060708",
    campaign: "December Lab",
    session: "Private rehearsal",
    currentStatus: "open",
    timezone: "Asia/Singapore",
    details: { outcome: "stop_contact", summary: "<script>no contact</script>" },
    status: "done",
  });
});

it("escapes notes and requires the same authorized browser to save", async () => {
  mocks.session.mockResolvedValueOnce({ ...session, user: { id: "other" } });
  expect((await outcomePage(new Request(url))).status).toBe(403);
  expect(mocks.review).not.toHaveBeenCalled();
  const response = await outcomePage(new Request(url));
  const body = await response.text();
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(body).toContain("&lt;script&gt;");
  expect(body).toContain("Hold all verified channels");
  expect(body).toContain("CB-0405060708");
  expect(mocks.review).toHaveBeenCalledExactlyOnceWith("one", review, undefined);
  const token = body.match(/name="csrf" value="([a-f0-9]{64})"/)![1];
  expect((await post(token, "https://other.example")).status).toBe(403);
  mocks.session.mockResolvedValueOnce({ ...session, session: { id: "session-2" } });
  mocks.review.mockRejectedValueOnce(new Error("No committed receipt"));
  expect((await post(token)).status).toBe(403);
  expect(mocks.review).not.toHaveBeenCalledWith("one", review, "save");
  mocks.review.mockResolvedValue({ kind: "saved", receipt: "confirmed-receipt" });
  expect((await post(token)).headers.get("location")).toBe(url);
  const saved = await (await outcomePage(new Request(url))).text();
  expect(saved).toContain("confirmed-receipt");
  expect(saved).not.toContain("Save outcome");
});
