import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { acceptancePage } from "../quotation-acceptance-page.server";
const f = vi.hoisted(() => ({ session: vi.fn(), auth: vi.fn(), review: vi.fn(), enable: vi.fn() }));
vi.mock("@/lib/auth/neon-auth.server", () => ({ getNeonAuthSession: f.session }));
vi.mock("@/server/auth/authorization.server", () => ({ loadRequestAuthorization: f.auth }));
vi.mock("../lead-draft-access.server", () => ({
  leadConfig: () => ({ key: "ce".repeat(32), origin: "https://clientops-uat-20260930.vercel.app" }),
}));
vi.mock("@/server/commands/quotation-handoff.server", () => ({
  accountingReview: f.review,
  handoffEnabled: f.enable,
}));
const id = "b67b9395-b287-4952-ae16-24d7ca0babb8",
  version = "1654a2d6-53b4-4217-9dc1-1a7cff76b79a";
const origin = "https://clientops-uat-20260930.vercel.app",
  url = origin + "/api/quotation-acceptance?id=" + id + "&version=" + version;
const who = {
  session: { id: "session-private" },
  profile: { id: "accounting", role: "accounting", status: "active" },
  user: { id: "accounting" },
};
const preview = {
  status: "awaiting_evidence",
  quote_number: "Q202600007",
  version: 2,
  total: 6000,
  currency: "HKD",
  title: "Webinar <script>",
  lines: [{ service: "Email", description: "Invitation", qty: 1, unit_price: 6000 }],
};
const receive = (target = url) => acceptancePage(new Request(target));
const proof = async () => {
  const r = await receive(),
    html = await r.text();
  expect(html).toContain("Verify client acceptance");
  expect(html).toContain("Q202600007");
  expect(html).toContain("6,000.00");
  expect(html).toContain("Webinar &lt;script&gt;");
  expect(html).not.toContain("session-private");
  expect(r.headers.get("cache-control")).toContain("no-store");
  expect(r.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  return {
    csrf: html.match(/name="csrf" value="([a-f0-9]{64})"/)![1],
    expires: html.match(/name="expires" value="(\d{13})"/)![1],
  };
};
const send = (p: Record<string, string>, target = url, site = origin) =>
  acceptancePage(
    new Request(target, {
      method: "POST",
      headers: { origin: site },
      body: new URLSearchParams(p),
    }),
  );
beforeEach(() => {
  f.session.mockResolvedValue(who);
  f.auth.mockResolvedValue({ actor: { role: "accounting" } });
  f.enable.mockReturnValue(true);
  f.review.mockResolvedValue(preview);
});
afterEach(() => vi.resetAllMocks());
it("requires an authenticated accounting reviewer, the exact issued version and an explicit human check", async () => {
  for (const session of [
    null,
    { ...who, profile: { ...who.profile, role: "sales" } },
    { ...who, profile: { ...who.profile, status: "suspended" } },
    { ...who, session: {} },
  ]) {
    f.session.mockResolvedValueOnce(session);
    expect((await receive()).ok).toBe(false);
  }
  expect((await receive(url + "&version=" + id)).ok).toBe(false);
  expect((await receive(url.replace(origin, "https://wrong.example"))).ok).toBe(false);
  expect(f.review).not.toHaveBeenCalled();
  const p = {
    ...(await proof()),
    kind: "signed_document",
    reference: "signed-123",
    verified: "yes",
  };
  f.review.mockClear();
  for (const response of [
    send(p, url, "null"),
    send({ ...p, reference: " " }),
    send({ ...p, kind: "chat" }),
    send({ ...p, verified: "no" }),
    send({ ...p, expires: "1000000000000" }),
    send({ ...p, amount: "1" }),
    send(p, url.replace(version, id)),
  ])
    expect((await response).ok).toBe(false);
  f.session.mockResolvedValueOnce({ ...who, session: { id: "changed-session" } });
  expect((await send(p)).ok).toBe(false);
  expect(f.review).not.toHaveBeenCalled();
});
it("redirects a verified submission to the single job and never exposes the evidence in the result", async () => {
  const form = await proof();
  f.review.mockResolvedValue({
    ...preview,
    status: "accounting_review",
    job_number: "JS-2026-0001",
    job_id: id,
    receipt: version,
  });
  const r = await send({
    ...form,
    kind: "client_email",
    reference: "email-private",
    verified: "yes",
  });
  expect(r.status).toBe(303);
  expect(r.headers.get("location")).toBe(url);
  expect(f.review).toHaveBeenLastCalledWith(expect.anything(), id, version, {
    kind: "client_email",
    reference: "email-private",
    verified: true,
  });
  const html = await (await receive()).text();
  expect(html).toContain("JS-2026-0001");
  expect(html).toContain("/job-sheets/" + id);
  expect(html).toContain(version);
  expect(html).not.toMatch(/email-private|<form/);
});
