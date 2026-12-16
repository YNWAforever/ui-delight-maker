import { beforeEach, expect, it, vi } from "vitest";
import { renewalAcceptancePage } from "../renewal-acceptance-page.server";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  review: vi.fn(),
  accept: vi.fn(),
  enabled: vi.fn(() => true),
}));
vi.mock("@/lib/auth/neon-auth.server", () => ({ getNeonAuthSession: mocks.session }));
vi.mock("@/server/auth/authorization.server", () => ({
  loadRequestAuthorization: async () => ({
    actor: { profileId: "accounting", role: "accounting", status: "active" },
  }),
}));
vi.mock("@/server/commands/renewal-draft.server", () => ({ renewalDraftEnabled: mocks.enabled }));
vi.mock("@/server/commands/guided-quote-subject.server", () => ({
  renewalFollowthroughEnabled: mocks.enabled,
}));
vi.mock("@/server/commands/renewal-acceptance.server", () => ({
  getRenewalAcceptanceReview: mocks.review,
  acceptVerifiedRenewal: mocks.accept,
}));
vi.mock("../lead-draft-access.server", () => ({
  leadConfig: () => ({
    owner: "sales",
    key: "ab".repeat(32),
    origin: "https://clientops-uat-20260930.vercel.app",
  }),
}));

const origin = "https://clientops-uat-20260930.vercel.app";
const quoteId = "1f4ce8df-6a66-49d8-8c45-3f217ac7f98a";
const versionId = "2f4ce8df-6a66-49d8-8c45-3f217ac7f98b";
const url = origin + "/api/renewal-acceptance?id=" + quoteId + "&version=" + versionId;
const accounting = {
  user: { id: "accounting" },
  profile: { id: "accounting", role: "accounting", status: "active" },
  session: { id: "accounting-browser" },
};
const ready = {
  status: "ready",
  quoteId,
  issuedVersionId: versionId,
  number: "Q202600021",
  company: "Maple Quay <Studio>",
  version: 1,
  currency: "HKD",
  total: 28000,
  lines: [
    {
      service: "ClientOps CRM Retainer",
      description: "Monthly operating retainer",
      quantity: 1,
      unitPrice: 28000,
    },
  ],
};
const accepted = {
  status: "accepted",
  receiptId: "9a5ef809-8874-4c74-845e-b0de6e232b29",
  jobSheetId: "8a5ef809-8874-4c74-845e-b0de6e232b28",
  jobNumber: "JS-2026-0101",
};
const proof = async () => {
  const html = await (await renewalAcceptancePage(new Request(url))).text();
  expect(html).toContain("Maple Quay &lt;Studio&gt;");
  expect(html).toContain("Record verified acceptance and create renewal job");
  return {
    kind: "signed_document",
    reference: "UAT signed renewal",
    verified: "yes",
    csrf: html.match(/name="csrf" value="([a-f0-9]{64})"/)![1],
    expires: html.match(/name="expires" value="(\d{13})"/)![1],
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.enabled.mockReturnValue(true);
  mocks.session.mockResolvedValue(accounting);
  mocks.review.mockResolvedValue(ready);
  mocks.accept.mockResolvedValue(accepted);
});

it("records one Accounting verification only from the real signed form proof", async () => {
  const fields = await proof();
  const post = (values: Record<string, string>, site = origin) =>
    renewalAcceptancePage(
      new Request(url, {
        method: "POST",
        headers: { origin: site },
        body: new URLSearchParams(values),
      }),
    );
  for (const bad of [
    await post(fields, "https://other.invalid"),
    await post({ ...fields, csrf: "b".repeat(64) }),
    await post({ ...fields, verified: "no" }),
    await post({ ...fields, extra: "1" }),
  ])
    expect(bad.status).toBe(403);
  expect(mocks.accept).not.toHaveBeenCalled();
  mocks.session.mockResolvedValueOnce({ ...accounting, session: { id: "other-browser" } });
  expect((await post(fields)).status).toBe(403);
  const ok = await renewalAcceptancePage(
    new Request(url, {
      method: "POST",
      headers: { origin },
      body: new URLSearchParams(fields),
    }),
  );
  expect(ok.status).toBe(303);
  expect(ok.headers.get("location")).toBe(url);
  expect(mocks.accept).toHaveBeenCalledWith(
    expect.objectContaining({ actor: expect.objectContaining({ profileId: "accounting" }) }),
    {
      quoteId,
      issuedVersionId: versionId,
      evidence: { kind: "signed_document", reference: "UAT signed renewal" },
    },
  );
});

it("rejects Sales identity and shows an original receipt without a form", async () => {
  mocks.session.mockResolvedValueOnce({
    ...accounting,
    profile: { ...accounting.profile, role: "sales" },
  });
  expect((await renewalAcceptancePage(new Request(url))).status).toBe(403);
  mocks.review.mockResolvedValueOnce({
    status: "accepted",
    quoteId,
    existingReceipt: accepted.receiptId,
    jobNumber: accepted.jobNumber,
  });
  const html = await (await renewalAcceptancePage(new Request(url))).text();
  expect(html).toContain("Client acceptance recorded");
  expect(html).toContain(accepted.receiptId);
  expect(html).toContain("JS-2026-0101");
  expect(html).not.toContain('method="post"');
});
