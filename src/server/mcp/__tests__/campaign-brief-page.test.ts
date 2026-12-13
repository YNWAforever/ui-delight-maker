import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { campaignBriefPage } from "../campaign-brief-page.server";
const mocks = vi.hoisted(() => ({ session: vi.fn(), review: vi.fn() }));
vi.mock("@/lib/auth/neon-auth.server", () => ({ getNeonAuthSession: mocks.session }));
vi.mock("@/server/commands/campaign-brief.server", () => ({ reviewCampaignBrief: mocks.review }));
vi.mock("../lead-draft-access.server", () => ({
  leadConfig: () => ({
    owner: "one",
    key: "ab".repeat(32),
    origin: "https://clientops-uat-20260930.vercel.app",
  }),
}));
const origin = "https://clientops-uat-20260930.vercel.app",
  id = "a17e85d6-83ae-4882-a42e-231083611293",
  url = origin + "/api/campaign-brief-review?id=" + id;
const user = {
  user: { id: "one" },
  profile: { id: "one", role: "sales", status: "active" },
  session: { id: "private-session" },
};
const get = (u = url) => campaignBriefPage(new Request(u));
const post = (csrf: string, action = "save", site = origin, more = {}) =>
  campaignBriefPage(
    new Request(url, {
      method: "POST",
      headers: { origin: site },
      body: new URLSearchParams({ action, csrf, ...more }),
    }),
  );
beforeEach(() => {
  vi.stubEnv("CLIENTOPS_CAMPAIGN_BRIEFS", "true");
  mocks.session.mockResolvedValue(user);
  mocks.review.mockResolvedValue({
    fields: {
      company: "<script>Company</script>",
      enquiry: "Enquiry",
      next_step: "Review",
      lead_receipt: id,
      ...{
        title: "Webinar registration",
        objective: "Increase registrations",
        audience: "Opted-in prospects",
        deliverables: "One invitation per channel and a reminder",
        timeline: "Invite two weeks before, remind one day before",
        kpis: "Registrations and attendance rate",
        budget: "To confirm",
        email_subject: "Join our webinar",
        email_body: "Reserve your place at [registration link]",
        whatsapp_message: "Register at [registration link]. Reply STOP to opt out.",
        reminders: "Remind confirmed registrants one day before",
        registration_plan: "Deduplicate registrations and track source",
        attendance_plan: "Reconcile attendees against registration IDs",
        open_questions: "Date, budget and target",
      },
    },
    expires: Date.parse("2030-09-30T16:12:34Z"),
  });
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});
it("campaign brief preview requires the matching sales browser and never saves on GET", async () => {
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
  expect(html).toContain("Save campaign brief");
  expect(html).toContain("1 Oct 2030, 00:12:34 Singapore time");
  expect(html).toContain("Join our webinar\n\nReserve your place at [registration link]");
  expect(html).toContain("Reply STOP");
  expect(html).toContain("Registration");
  expect(html).toContain("Attendance");
  expect(html).not.toContain("private-session");
  expect(mocks.review.mock.calls).toEqual([["one", id, undefined]]);
});
it("campaign brief save binds a fixed action and session and redirects only to the committed receipt", async () => {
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
  mocks.review.mockResolvedValue({ receipt });
  const result = await post(token);
  expect(result.status).toBe(303);
  expect(result.headers.get("location")).toBe(url);
  expect(mocks.review).toHaveBeenCalledWith("one", id, "save");
  const html = await (await get()).text();
  expect(html).toContain(receipt);
  expect(html).not.toContain("<form");
});
