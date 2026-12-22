import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { confirmBy } from "../browser-review-html.server";
import { guidedIssuePage, guidedIssuedDownload } from "../guided-quotation-issue-page.server";

const mocks = vi.hoisted(() => ({ session: vi.fn(), issue: vi.fn() }));
vi.mock("@/lib/auth/neon-auth.server", () => ({ getNeonAuthSession: mocks.session }));
vi.mock("../lead-draft-access.server", () => ({
  leadConfig: () => ({
    owner: "owner",
    key: "cd".repeat(32),
    origin: "https://clientops-uat-20260930.vercel.app",
  }),
}));
vi.mock("@/server/commands/guided-quotation-pdf.server", () => ({
  guidedQuotationPdfEnabled: () => true,
}));
vi.mock("@/server/commands/guided-quotation-issue.server", () => ({
  guidedQuotationIssue: mocks.issue,
}));

const id = "1f4ce8df-6a66-49d8-8c45-3f217ac7f98a";
const origin = "https://clientops-uat-20260930.vercel.app";
const url = origin + "/api/guided-quotation-issue?id=" + id;
const file = origin + "/api/guided-quotation-issued-pdf?id=" + id;
const session = {
  profile: { id: "owner", role: "sales", status: "active" },
  user: { id: "owner" },
  session: { id: "first" },
};
const ready = {
  status: "ready",
  number: "Q202600198",
  decision: "decision-id",
  internal: "internal-id",
  seeded: true,
  digest: "a".repeat(64),
  predecessor: "Q202600188",
  document: {
    number: "Q202600198",
    company: "Example <script>",
    title: "Webinar",
    unit: "fimmick",
    currency: "HKD",
    total: 4800,
    rights: "30 days",
    payment: "On signing",
    exclusions: "Fees",
    validity: "Valid until 31 December 2099",
    lines: [{ service: "Invitations", description: "Copy", qty: 2, rate: 2400, total: 4800 }],
  },
  quote: { assumptions: "Private data" },
};
const issued = {
  ...ready,
  status: "issued",
  version: 1,
  receipt: "receipt-id",
  at: "2026-12-14T20:00:00Z",
  current: true,
  url: file,
};
const get = () => guidedIssuePage(new Request(url));
const post = (fields: Record<string, string>, source = origin) =>
  guidedIssuePage(
    new Request(url, {
      method: "POST",
      body: new URLSearchParams(fields),
      headers: { origin: source },
    }),
  );
beforeEach(() => {
  mocks.session.mockResolvedValue(session);
  mocks.issue.mockResolvedValue(ready);
});
afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

it("requires the unchanged review in the owner's session, then shows one receipt on reopen", async () => {
  const response = await get();
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  const html = await response.text();
  for (const text of [
    "Example &lt;script&gt;",
    "Seeded test approval",
    "Q202600188",
    "4,800.00",
    "Valid until 31 December 2099",
    "Issue this UAT quotation",
    "decision-id",
    "internal-id",
  ])
    expect(html).toContain(text);
  expect(html).not.toContain("Private data");
  const fields = {
    action: "issue",
    csrf: html.match(/name="csrf" value="(\w+)"/)![1],
    expires: html.match(/name="expires" value="(\d+)"/)![1],
  };
  expect(html).toContain(confirmBy(Number(fields.expires)));
  expect((await post(fields, "https://other.example")).status).toBe(403);
  expect((await post({ ...fields, amount: "0" })).status).toBe(403);
  expect((await post({ ...fields, action: "convert" })).status).toBe(403);
  mocks.session.mockResolvedValueOnce({ ...session, session: { id: "changed" } });
  expect((await post(fields)).status).toBe(403);
  mocks.issue.mockResolvedValueOnce({ ...ready, digest: "b".repeat(64) });
  expect((await post(fields)).status).toBe(403);
  vi.useFakeTimers();
  vi.setSystemTime(Number(fields.expires) + 1);
  expect((await post(fields)).status).toBe(403);
  vi.useRealTimers();
  expect(mocks.issue.mock.calls.every((call) => call.length === 2)).toBe(true);
  mocks.issue.mockResolvedValueOnce(ready).mockResolvedValue(issued);
  const submit = await post(fields);
  expect(submit.status).toBe(303);
  expect(submit.headers.get("location")).toBe(url);
  expect(mocks.issue).toHaveBeenLastCalledWith("owner", id, {
    digest: ready.digest,
    expires: Number(fields.expires),
  });
  const receipt = await (await get()).text();
  expect(receipt).toContain("receipt-id");
  expect(receipt).toContain("Sending unconfirmed");
  expect(receipt).toContain(file);
  expect(receipt).not.toContain("<form");
  expect((await post(fields)).status).toBe(303);
  expect(mocks.issue.mock.calls.filter((call) => call.length > 2)).toHaveLength(1);
});
it("authenticates the issued download separately and serves the exact immutable bytes", async () => {
  const read = () => guidedIssuedDownload(new Request(file));
  mocks.session
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...session, user: { id: "other" } });
  expect((await read()).status).toBe(403);
  expect((await read()).status).toBe(403);
  expect((await guidedIssuedDownload(new Request(url))).status).toBe(403);
  expect(mocks.issue).not.toHaveBeenCalled();
  const pdf = Buffer.from("%PDF-1.7");
  mocks.issue.mockResolvedValue({ ...issued, pdf });
  const response = await read();
  expect(mocks.issue).toHaveBeenCalledWith("owner", id, undefined, true);
  expect(response.headers.get("content-disposition")).toContain("Q202600198-UAT-issued-v1.pdf");
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(pdf);
});
