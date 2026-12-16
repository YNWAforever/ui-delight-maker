import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { guidedRevisionPage } from "../guided-quotation-revision-page.server";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  state: vi.fn(),
  catalog: vi.fn(),
  preview: vi.fn(),
  save: vi.fn(),
  request: vi.fn(),
}));
vi.mock("@/lib/auth/neon-auth.server", () => ({ getNeonAuthSession: mocks.session }));
vi.mock("../lead-draft-access.server", () => ({
  leadConfig: () => ({
    owner: "owner",
    key: "cd".repeat(32),
    origin: "https://clientops-uat-20260930.vercel.app",
  }),
}));
vi.mock("@/server/commands/guided-quotation-revision.server", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/server/commands/guided-quotation-revision.server")>();
  return {
    ...actual,
    revisionEnabled: () => true,
    revisionState: mocks.state,
    revisionCatalog: mocks.catalog,
    previewGuidedRevision: mocks.preview,
    saveGuidedRevision: mocks.save,
    requestGuidedRevisionApproval: mocks.request,
  };
});

const id = "1f4ce8df-6a66-49d8-8c45-3f217ac7f98a",
  templateId = "5d29dc72-7c70-45d5-981d-5c0c347b7f3a",
  origin = "https://clientops-uat-20260930.vercel.app",
  url = origin + "/api/guided-quotation-revision?id=" + id;
const session = {
  profile: { id: "owner", role: "sales", status: "active" },
  user: { id: "owner" },
  session: { id: "browser" },
};
const scope = {
  title: "Webinar workshop",
  objective: "Raise attendance",
  audience: "Retail teams",
  kpi: "80 attendees",
  timeline: "Two weeks",
  exclusions: "Paid media",
  dependencies: "Client assets",
  currency: "HKD",
  budget: 5000,
  deliverables: [
    {
      service: "Workshop",
      description: "Two facilitated sessions",
      quantity: 2,
      rights: "30 days",
      kind: "priced" as const,
    },
  ],
};
const seed = {
  templateId,
  validUntil: "2026-12-31",
  paymentTerms: "30 days",
  overBudget: false,
  scope,
  prices: [
    {
      rateId: null,
      expectedRate: null,
      unitPrice: 1000,
      discount: 0,
      reason: "UAT custom workshop rate",
    },
  ],
  deliverableKeys: ["orig-0"],
};
const binding = "ef".repeat(32);
const state = {
  status: "editable_new",
  binding,
  enabled: true,
  briefId: "brief",
  ownerId: "owner",
  original: {
    quoteId: id,
    number: "Q202699991",
    issuedVersionId: "version",
    currency: "HKD",
    total: 2000,
    validUntil: "2026-12-31",
    paymentTerms: "30 days",
    templateId,
    businessUnit: "fimmick",
    briefVersion: 1,
    digest: "ab".repeat(32),
    scope,
    customerName: "Cedar Atlas Studio",
    pricing: [],
  },
  originalOutcome: {
    id: "outcome",
    kind: "changes_requested",
    summary: "Client requested a shorter workshop.",
    receiptId: "outcome-receipt",
    createdAt: "2026-12-15T05:53:53Z",
  },
  expired: false,
  replacement: null,
  seed,
  deliverableKeys: ["orig-0"],
  reviewer: { id: "manager", name: "UAT manager" },
  assignedReviewer: { id: "manager", name: "UAT manager" },
  canSave: true,
  canRequestApproval: false,
  savedReceipt: null,
  requestReceipt: null,
  revisionUrl: url,
  currentBriefVersion: 1,
};
const catalog = {
  rates: [
    {
      id: "9f1f6928-8f79-48a9-8221-b966ef27cb14",
      service: "Workshop",
      unit_price: 1000,
      currency: "HKD",
    },
  ],
  templates: [{ id: templateId, name: "FIMMICK UAT template", business_unit: "fimmick" }],
};
const delta = {
  currency: "HKD",
  baseline_total: 2000,
  proposed_total: 2500,
  change: 500,
  percent_change: 25,
  budget: 5000,
  over_budget: false,
  overage: 0,
  deliverables: {
    added: [{ service: "Follow-up clinic", kind: "priced" }],
    removed: [],
    changed: [],
  },
  lines: {
    added: [{ service: "Follow-up clinic", total: 500 }],
    removed: [],
    changed: [],
  },
  scope_changed_fields: ["deliverables"],
};
function hidden(html: string) {
  return {
    csrf: html.match(/name="csrf" value="([a-f0-9]{64})"/)![1],
    review_id: html.match(/name="review_id" value="([0-9a-f-]{36})"/)![1],
    expires: html.match(/name="expires" value="(\d{13})"/)![1],
    binding: html.match(/name="binding" value="([a-f0-9]{64})"/)![1],
  };
}
function fields() {
  return {
    template_id: templateId,
    title: scope.title,
    objective: scope.objective,
    audience: scope.audience,
    kpi: scope.kpi,
    timeline: "Three weeks",
    dependencies: scope.dependencies,
    exclusions: scope.exclusions,
    currency: "HKD",
    budget: "5000",
    valid_until: "2026-12-31",
    payment_terms: "30 days",
    d_0_key: "orig-0",
    d_0_service: "Workshop",
    d_0_description: "Two facilitated sessions",
    d_0_quantity: "2",
    d_0_rights: "30 days",
    d_0_kind: "priced",
    d_0_rate: "",
    d_0_unit_price: "1000",
    d_0_discount: "0",
    d_0_reason: "UAT custom workshop rate",
    d_1_key: "new-11111111-1",
    d_1_service: "",
    d_1_description: "",
    d_1_quantity: "1",
    d_1_rights: "",
    d_1_kind: "priced",
    d_1_rate: "",
    d_1_unit_price: "",
    d_1_discount: "0",
    d_1_reason: "",
    d_2_key: "new-11111111-2",
    d_2_service: "",
    d_2_description: "",
    d_2_quantity: "1",
    d_2_rights: "",
    d_2_kind: "priced",
    d_2_rate: "",
    d_2_unit_price: "",
    d_2_discount: "0",
    d_2_reason: "",
  };
}
async function post(data: Record<string, string>, source = origin) {
  return guidedRevisionPage(
    new Request(url, {
      method: "POST",
      body: new URLSearchParams(data),
      headers: { origin: source },
    }),
  );
}
beforeEach(() => {
  mocks.session.mockResolvedValue(session);
  mocks.state.mockResolvedValue(state);
  mocks.catalog.mockResolvedValue(catalog);
  mocks.save.mockResolvedValue({
    status: "saved",
    sourceQuoteId: id,
    quoteId: "replacement",
    number: "Q202600200",
    total: 2500,
    mode: "created",
  });
  mocks.request.mockResolvedValue({
    status: "requested",
    quoteId: "replacement",
    approvalId: "approval",
    approvalStatus: "pending",
    reviewerId: "manager",
    reviewerName: "UAT manager",
  });
  mocks.preview.mockImplementation(async (_owner: string, _id: string, draft: unknown) => ({
    ...state,
    preview: {
      draft,
      delta,
      changed: true,
      pricing: [
        {
          service: "Support",
          quantity: 3,
          standard: 100.05,
          gross: 100.05,
          discount: 10,
          net: 90.05,
          total: 270.15,
          exception: true,
          reason: "Retention <private>",
        },
      ],
    },
  }));
});
afterEach(() => vi.resetAllMocks());

it("renders the owner-only workspace and requires a signed review before save", async () => {
  const page = await guidedRevisionPage(new Request(url));
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("Review and revise quotation");
  expect(html).toContain("Cedar Atlas Studio");
  expect(html).toContain("Q202699991");
  expect(html).toContain("Client requested a shorter workshop");
  expect(html).toContain("Review changes");
  expect(html).toContain("Remove this deliverable");
  expect(mocks.save).not.toHaveBeenCalled();
  expect(mocks.preview).not.toHaveBeenCalled();
});

it("reviews a signed proposal without saving, then saves the confirmed values once", async () => {
  const html = await (await guidedRevisionPage(new Request(url))).text();
  const base = { ...hidden(html), ...fields(), action: "review" };
  expect((await post({ ...base, csrf: "0".repeat(64) })).status).toBe(403);
  expect((await post(base, "https://other.example")).status).toBe(403);
  expect((await post({ ...base, binding: "ab".repeat(32) })).status).toBe(403);
  mocks.session.mockResolvedValueOnce({ ...session, session: { id: "different" } });
  expect((await post(base)).status).toBe(403);
  const preview = await post(base);
  expect(preview.status).toBe(200);
  const previewHtml = await preview.text();
  expect(previewHtml).toContain("Proposed changes");
  expect(previewHtml).toContain("HKD 2,500.00");
  expect(previewHtml).toContain("Proposed replacement");
  expect(previewHtml).toContain("Save replacement draft");
  expect(previewHtml).toContain("HKD 90.05");
  expect(previewHtml).toContain("HKD 270.15");
  expect(previewHtml).toContain("Retention &lt;private&gt;");
  expect(mocks.preview).toHaveBeenCalledWith(
    "owner",
    id,
    expect.objectContaining({ scope: expect.objectContaining({ timeline: "Three weeks" }) }),
  );
  expect(mocks.save).not.toHaveBeenCalled();
  const saveProof = hidden(previewHtml);
  expect(saveProof.csrf).not.toBe(base.csrf);
  const changedReason = await post({
    ...saveProof,
    ...fields(),
    action: "save",
    d_0_reason: "Changed after review",
  });
  expect(changedReason.status).toBe(403);
  expect(mocks.save).not.toHaveBeenCalled();
  const saved = await post({ ...saveProof, ...fields(), action: "save" });
  expect(saved.status).toBe(303);
  expect(saved.headers.get("location")).toBe(url);
  expect(mocks.save).toHaveBeenCalledWith(
    "owner",
    id,
    expect.objectContaining({ scope: expect.objectContaining({ timeline: "Three weeks" }) }),
    { expectedState: binding, idempotencyKey: base.review_id },
  );
  // The owner's second click may hit a page whose old binding is now stale.
  // It still reaches the idempotent command and returns the original receipt.
  mocks.state.mockResolvedValue({
    ...state,
    status: "editable_draft",
    binding: "ab".repeat(32),
    savedReceipt: { id: "original-save-receipt", result: {}, createdAt: "2026-12-15T13:27:12Z" },
  });
  expect((await post({ ...saveProof, ...fields(), action: "save" })).status).toBe(303);
  expect(mocks.save).toHaveBeenCalledTimes(2);
  expect(mocks.save.mock.calls[1]).toEqual(mocks.save.mock.calls[0]);
});

it("keeps request approval as a separate signed action and shows read-only states", async () => {
  mocks.state.mockResolvedValue({
    ...state,
    status: "editable_draft",
    canRequestApproval: true,
    replacement: { quoteId: "replacement", number: "Q202600200", status: "revised", total: 2500 },
    savedReceipt: { id: "save-receipt", result: {}, createdAt: "2026-12-15T06:00:00Z" },
  });
  const html = await (await guidedRevisionPage(new Request(url))).text();
  expect(html).toContain("Replacement draft saved by Sales");
  const section = html.slice(html.indexOf("<h2>Request manager approval"));
  const approveProof = hidden(section);
  expect((await post({ ...approveProof, action: "request" })).status).toBe(303);
  expect(mocks.request).toHaveBeenCalledWith("owner", id, {
    expectedState: binding,
    idempotencyKey: approveProof.review_id,
  });
  mocks.state.mockResolvedValue({
    ...state,
    status: "change_order_required",
    canSave: false,
    canRequestApproval: false,
    replacement: { quoteId: "replacement", number: "Q202600200", status: "revised", total: 2500 },
  });
  const blocked = await (await guidedRevisionPage(new Request(url))).text();
  expect(blocked).toContain("Change-order review required");
  expect(blocked).not.toContain("Review changes");
});
