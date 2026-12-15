import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renewalDraftPage } from "../renewal-draft-page.server";

const f = vi.hoisted(() => ({
  request: vi.fn(),
  review: vi.fn(),
  enabled: vi.fn(() => true),
}));

vi.mock("../renewal-draft-request.server", () => ({
  renewalDraftRequest: f.request,
}));

vi.mock("@/server/commands/renewal-draft.server", () => ({
  renewalDraftEnabled: f.enabled,
  reviewRenewalDraft: f.review,
}));

const origin = "https://clientops-uat-20260930.vercel.app";
const id = "26c458fa-e454-4e14-a905-8c191b5c6195";
const reviewUrl = origin + "/api/renewal-review?id=" + id;
const csrf = "a".repeat(64);
const receipt = "5d481769-9aec-47ea-aaa3-34bfbfc85369";

const proposal = {
  owner_id: "sales",
  company: "Maple <script> Quay",
  product_name: "ClientOps CRM Retainer",
  engagement_status: "active",
  renewal_date: "2027-01-10",
  goal_label: "Renew similar scope",
  business_unit: "fimmick",
  title: "Maple Quay renewal 2027",
  objective: "Continue the monthly CRM operating rhythm.",
  audience: "Marketing and sales operations",
  kpi: "Monthly review delivered",
  timeline: "Twelve months",
  exclusions: "Paid media",
  dependencies: "CRM access",
  rights: "Internal client use",
  payment_terms: "Monthly in advance",
  valid_days: 30,
  valid_until: "2027-01-15",
  currency: "HKD",
  planned_budget: 30000,
  budget_variance: 2000,
  over_budget: false,
  total: 28000,
  lines: [
    {
      service: "ClientOps CRM Retainer",
      description: "Monthly CRM operating retainer",
      quantity: 1,
      gross: 28000,
      total: 28000,
      rights: "Internal client use",
    },
  ],
  baseline: {
    status: "verified",
    quote_id: "53642c5d-02ed-4969-88a5-2b3b9561efdf",
    quote_number: "Q5AUAT1216",
    accepted_version: 1,
    currency: "HKD",
    total: 25000,
    job_reference: "J5AUAT1216",
  },
  delivery_evidence: {
    status: "recorded",
    totals: {
      counts: {
        registered: 2,
        confirmed_attended: 2,
        explicit_consultation_interest: 1,
      },
    },
  },
};

const saved = {
  renewal_draft_id: "28ba10e0-c5ce-4c48-bb22-0ae2c01f22a1",
  receipt,
  proposal_digest: "b".repeat(64),
  title: "Maple Quay renewal 2027",
  goal_label: "Renew similar scope",
  currency: "HKD",
  total: 28000,
  planned_budget: 30000,
  budget_variance: 2000,
  over_budget: false,
  valid_until: "2027-01-15",
  baseline: {
    status: "verified",
    quote_id: "53642c5d-02ed-4969-88a5-2b3b9561efdf",
    quote_number: "Q5AUAT1216",
    accepted_version: 1,
  },
  lines: [
    {
      service: "ClientOps CRM Retainer",
      description: "Monthly CRM operating retainer",
      quantity: 1,
      unit_rate: 28000,
      total: 28000,
    },
  ],
  opportunity: {
    deal_id: "26943352-9ba0-4d44-a467-6138fbcc9b66",
    name: "Maple Quay renewal 2027",
    stage: "proposal",
    status: "open",
    value: 28000,
    currency: "HKD",
    probability: 0,
  },
  quotation: {
    quote_id: "5819a4b7-21de-48d6-b3ce-7c42cc338b42",
    number: "Q202600004",
    status: "draft",
    total: 28000,
    currency: "HKD",
    reviewer: "UAT manager",
    approval_status: "not_requested",
    quote_url: origin + "/quotes/5819a4b7-21de-48d6-b3ce-7c42cc338b42",
  },
  client_url: origin + "/clients/27f18c94-55cb-44a5-9752-224ffbdf3c87",
};

function request(form?: "save" | "cancel" | "other", csrfValue = csrf) {
  const params = form ? new URLSearchParams({ action: form, csrf: csrfValue }) : undefined;
  f.request.mockResolvedValue({
    c: { origin },
    id,
    actor: "sales",
    form: params,
    proof: () => csrf,
    verify: (token: string) => {
      if (params?.get("csrf") !== token) throw new Error("csrf");
    },
  });
  return new Request(reviewUrl, { method: form ? "POST" : "GET" });
}

beforeEach(() => {
  f.request.mockReset();
  f.review.mockReset();
  f.enabled.mockReturnValue(true);
  f.review.mockResolvedValue({
    status: "preview",
    saved: false,
    proposal,
    expires_at: Date.now() + 3600000,
  });
});

afterEach(() => {
  vi.resetAllMocks();
});

it("renders the exact renewal draft privately and rejects edited or unknown actions", async () => {
  const response = await renewalDraftPage(request());
  const html = await response.text();
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(html).toContain("&lt;script&gt;");
  expect(html).toContain("28,000.00");
  expect(html).toContain("Q5AUAT1216");
  expect(html).toContain("J5AUAT1216");
  expect(html).toContain("Save renewal draft and quotation");
  expect(html).not.toContain('value="submit"');
  f.review.mockClear();
  expect((await renewalDraftPage(request("other"))).status).toBe(403);
  expect((await renewalDraftPage(request("save", "b".repeat(64)))).status).toBe(403);
  expect(f.review).not.toHaveBeenCalled();
});

it("shows the stored receipt and quotation handoff after confirmation", async () => {
  f.review.mockResolvedValueOnce({ status: "saved", ...saved, saved: true });
  const confirmed = await renewalDraftPage(request("save"));
  expect(confirmed.status).toBe(303);
  expect(f.review).toHaveBeenCalledWith("sales", id, "save");
  f.review.mockResolvedValueOnce({ status: "saved", ...saved, saved: true });
  const page = await renewalDraftPage(request());
  const html = await page.text();
  expect(html).toContain(receipt);
  expect(html).toContain("Renewal draft saved");
  expect(html).toContain("Q202600004");
  expect(html).toContain("Open quotation draft");
  expect(html).toContain("UAT manager");
  expect(html).toContain("No manager approval request");
  expect(html).not.toContain('name="action"');
});

it("shows a stale or cancelled review without saving", async () => {
  f.review.mockResolvedValueOnce({ status: "stale", saved: false });
  expect((await renewalDraftPage(request("save"))).status).toBe(409);
  f.review.mockResolvedValueOnce({ status: "cancelled", saved: false });
  const cancelled = await renewalDraftPage(request("cancel"));
  expect(await cancelled.text()).toContain(
    "No renewal draft, opportunity or quotation was created.",
  );
});
