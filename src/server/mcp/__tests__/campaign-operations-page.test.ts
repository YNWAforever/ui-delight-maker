import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { operationsPage } from "../campaign-operations-page.server";
const f = vi.hoisted(() => ({
  session: vi.fn(),
  ops: vi.fn(),
  access: vi.fn(),
  preview: vi.fn(),
  commit: vi.fn(),
  finish: vi.fn(),
}));
vi.mock("@/lib/auth/neon-auth.server", () => ({ getNeonAuthSession: f.session }));
vi.mock("../lead-draft-access.server", () => ({
  leadConfig: () => ({
    owner: "sales",
    key: "ab".repeat(32),
    origin: "https://clientops-uat-20260930.vercel.app",
  }),
}));
vi.mock("@/server/commands/campaign-operations.server", () => ({
  campaignOperations: f.ops,
  rosterAccess: f.access,
  previewRoster: f.preview,
  commitRoster: f.commit,
  finalizeRoster: f.finish,
}));
const sid = "eec4e9f2-59ca-4211-9489-aa71fb9fba53",
  campaign = "9e437093-3270-4f8d-a6c0-a418119f050e";
const origin = "https://clientops-uat-20260930.vercel.app",
  url = origin + "/api/campaign-operations?id=" + sid;
const user = {
  session: { id: "browser" },
  profile: { id: "sales", role: "sales", status: "active" },
  user: { id: "sales" },
};
const get = () => operationsPage(new Request(url));
const post = (args: Record<string, string>, site = origin) =>
  operationsPage(
    new Request(url, {
      method: "POST",
      headers: { origin: site },
      body: new URLSearchParams(args),
    }),
  );
const input = (html: string, field: string) =>
  html.match(new RegExp('name="' + field + '" value="([^"]+)"'))![1];
const summary = {
  status: "ready",
  campaign_name: "Pilot <script>",
  session: "Briefing",
  stage: "attendance_pending",
  timezone: "Asia/Hong_Kong",
  timing: "December",
  participation: {
    registered: 2,
    cancelled: 1,
    attendedRegistered: 1,
    walkIns: 0,
    consultationRequests: 1,
    reportVersion: 3,
    noShow: null,
    openIssues: 0,
    unresolved: 0,
  },
  steps: [],
  callbacks: [],
  can_finalize: true,
};
beforeEach(() => {
  vi.stubEnv("CLIENTOPS_CAMPAIGN_OPERATIONS", "true");
  f.session.mockResolvedValue(user);
  f.access.mockResolvedValue({
    s: { id: sid, title: "Briefing", campaign_id: campaign, report_version: 3 },
    binding: "d".repeat(64),
  });
  f.ops.mockResolvedValue(summary);
  f.preview.mockResolvedValue({
    state: "preview",
    total: 2,
    creates: 2,
    updates: 0,
    skipped: 0,
    problems: [],
    sessionId: campaign,
    previewHash: "a".repeat(64),
    expires: new Date(Date.now() + 60000).toISOString(),
  });
  f.commit.mockResolvedValue({
    state: "completed",
    total: 2,
    processed: 2,
    saved: 2,
    skipped: 0,
    problems: [],
  });
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});
it("requires the named sales browser and separates registration preview from a fixed commit", async () => {
  f.session
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...user, profile: { ...user.profile, id: "other" } });
  expect((await get()).status).toBe(403);
  expect((await get()).status).toBe(403);
  expect(f.ops).not.toHaveBeenCalled();
  const page = await get(),
    html = await page.text();
  expect(page.headers.get("cache-control")).toContain("no-store");
  expect(html).toContain("Pilot &lt;script&gt;");
  expect(html).toContain("Preview registrations");
  expect(html).toContain("Preview attendance");
  expect(html).toContain("Unconfirmed");
  const token = input(
    html.split("<form").find((l) => l.includes('value="registration"'))!,
    "token",
  );
  const request = {
    token,
    csv: "email,status\ntest@example.invalid,registered",
    action: "registration",
  };
  expect((await post(request, "https://wrong.example")).status).toBe(403);
  expect((await post({ ...request, action: "attendance" })).status).toBe(403);
  expect(f.preview).not.toHaveBeenCalled();
  const preview = await (await post(request)).text();
  expect(preview).not.toContain("test@example.invalid");
  expect(f.preview).toHaveBeenCalledWith("sales", campaign, sid, "registration", request.csv);
  expect(f.commit).not.toHaveBeenCalled();
  const proof = input(preview, "token");
  expect((await post({ action: "commit", token: proof, mode: "attendance" })).status).toBe(403);
  const result = await post({ action: "commit", token: proof });
  expect(f.commit).toHaveBeenCalledWith(
    "sales",
    campaign,
    sid,
    "registration",
    campaign,
    "a".repeat(64),
  );
  expect(await result.text()).toContain("2 saved");
});
it("blocks forged, stale and unconfirmed attendance decisions", async () => {
  const html = await (await get()).text();
  const token = input(html.split("<form").find((l) => l.includes('value="finalize"'))!, "token");
  expect((await post({ action: "finalize", token })).ok).toBe(false);
  expect((await post({ action: "finalize", token: token + "x", complete: "yes" })).ok).toBe(false);
  f.session.mockResolvedValueOnce({ ...user, session: { id: "other" } });
  expect((await post({ action: "finalize", token, complete: "yes" })).ok).toBe(false);
  expect(f.finish).not.toHaveBeenCalled();
  await post({ action: "finalize", token, complete: "yes" });
  expect(f.finish).toHaveBeenCalledWith("sales", campaign, sid, 3);
});
