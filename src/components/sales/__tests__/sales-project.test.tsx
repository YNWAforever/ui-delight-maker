// @vitest-environment jsdom
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { SalesProjectView } from "@/lib/sales-project";
import { SalesProject } from "../sales-project";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...props }: ComponentProps<"a"> & { to: string }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));

const api = vi.hoisted(() => ({
  salesProject: vi.fn(),
  renewSalesProjectReview: vi.fn(),
}));
vi.mock("@/server-functions/sales-project", () => api);

const draftReceipt = "11111111-1111-4111-8111-111111111111";
const submissionReceipt = "22222222-2222-4222-8222-222222222222";
const decisionReceipt = "33333333-3333-4333-8333-333333333333";
const officialQuoteId = "55555555-5555-4555-8555-555555555555";
const issuedVersionId = "66666666-6666-4666-8666-666666666666";
const accountingUrl = `/api/quotation-acceptance?id=${officialQuoteId}&version=${issuedVersionId}`;
const jobSheetUrl = "/job-sheets/77777777-7777-4777-8777-777777777777";
const acceptanceReceipt = "88888888-8888-4888-8888-888888888888";

const project = (overrides: Partial<SalesProjectView> = {}): SalesProjectView => ({
  read_only: true,
  as_of: "2026-12-24T02:00:00Z",
  local_date: "2026-12-24",
  timezone: "Asia/Singapore",
  project: {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    company: "Atlas Studio",
    title: "Launch webinar",
    created_at: "2026-12-24T00:10:00Z",
  },
  brief: {
    objective: "Fill the launch seats",
    deliverables: "Email and WhatsApp invitations",
    timeline: "January",
    budget: "HKD 24,000",
    kpis: "80 registrations",
    next_step: "Confirm date",
  },
  stage: "pending_manager",
  stage_label: "Submitted for approval",
  next_owner: "UAT manager",
  next_step:
    "Waiting for UAT manager to approve in their own signed-in browser. This page checks automatically for the recorded decision.",
  waiting: true,
  attention: false,
  amount: { currency: "HKD", value: 24000 },
  reviewer: "UAT manager",
  manager_notes: null,
  last_receipt: {
    label: "Submitted for manager approval",
    receipt: submissionReceipt,
    at: "2026-12-24T01:30:00Z",
  },
  timeline: [
    {
      id: "brief",
      kind: "brief_saved",
      label: "Campaign brief saved",
      at: "2026-12-24T00:10:00Z",
      receipt: "44444444-4444-4444-8444-444444444444",
    },
    {
      id: "draft",
      kind: "draft_saved",
      label: "Quotation draft saved",
      at: "2026-12-24T01:00:00Z",
      receipt: draftReceipt,
    },
    {
      id: "submission",
      kind: "submitted",
      label: "Submitted for manager approval",
      at: "2026-12-24T01:30:00Z",
      receipt: submissionReceipt,
    },
  ],
  primary_action: null,
  ...overrides,
});

const approved = (overrides: Partial<SalesProjectView> = {}) =>
  project({
    stage: "approved",
    stage_label: "Approved by manager",
    next_owner: "You",
    next_step:
      "Internal approval is recorded. Continue with the official quotation from the Sales action centre.",
    waiting: false,
    manager_notes: "Approved for the January launch",
    last_receipt: {
      label: "Approved by manager",
      receipt: decisionReceipt,
      at: "2026-12-24T01:45:00Z",
    },
    timeline: [
      ...project().timeline,
      {
        id: decisionReceipt,
        kind: "approved",
        label: "Approved by manager",
        at: "2026-12-24T01:45:00Z",
        receipt: decisionReceipt,
        detail: "Approved for the January launch",
      },
    ],
    ...overrides,
  });

function mount(receiptId?: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <SalesProject
        actorId="sales-actor"
        projectId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        receiptId={receiptId}
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  api.salesProject.mockReset();
  api.renewSalesProjectReview.mockReset();
});

afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  vi.useRealTimers();
});

it("shows the manager decision, separate receipts and the routed receipt", async () => {
  api.salesProject.mockResolvedValue(approved());
  mount(decisionReceipt);

  expect(
    await screen.findByRole("heading", { level: 1, name: "Atlas Studio · Launch webinar" }),
  ).toBeTruthy();
  expect(screen.getByRole("heading", { level: 2, name: "Approved by manager" })).toBeTruthy();
  expect(screen.getByText("HKD 24,000.00")).toBeTruthy();
  expect(screen.getAllByText("Approved for the January launch").length).toBeGreaterThan(0);
  expect(screen.getAllByText(decisionReceipt).length).toBeGreaterThan(0);
  expect(screen.getByText(submissionReceipt)).toBeTruthy();
  expect(screen.getByText("Last verified receipt")).toBeTruthy();

  const events = screen
    .getAllByRole("listitem")
    .filter(
      (item) =>
        item.textContent?.includes("Submitted for manager approval") ||
        item.textContent?.includes("Approved by manager"),
    );
  expect(events).toHaveLength(2);
  const submitted = events.find((item) => item.textContent?.includes(submissionReceipt))!;
  const decided = events.find((item) => item.textContent?.includes(decisionReceipt))!;
  expect(submitted.getAttribute("aria-current")).toBeNull();
  expect(decided.getAttribute("aria-current")).toBe("true");
  expect(within(decided).getByText("Verified")).toBeTruthy();
  const checked = screen.getAllByText(
    (_, element) =>
      element?.tagName === "P" && (element.textContent?.startsWith("Checked") ?? false),
  )[0];
  expect(checked.textContent).toBe("Checked 24 Dec 2026, 10:00 · Asia/Singapore");
});

it("polls while waiting and replaces the stage with the recorded manager decision", async () => {
  api.salesProject.mockResolvedValueOnce(project()).mockResolvedValueOnce(approved());
  mount();
  await screen.findByRole("heading", { level: 2, name: "Submitted for approval" });
  expect(api.salesProject).toHaveBeenCalledTimes(1);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 6100));
  });
  await waitFor(() => expect(api.salesProject).toHaveBeenCalledTimes(2));
  expect(screen.getByRole("heading", { level: 2, name: "Approved by manager" })).toBeTruthy();
  expect(screen.getAllByText("Approved for the January launch").length).toBeGreaterThan(0);
}, 12_000);

it("drops stale project details and actions after a failed refresh and rereads on retry", async () => {
  api.salesProject
    .mockResolvedValueOnce(
      approved({
        stage: "conversion_required",
        primary_action: {
          kind: "navigate",
          label: "Review official quotation",
          audience: "you",
          url: `/api/quotation-conversion?id=${officialQuoteId}`,
        },
      }),
    )
    .mockRejectedValueOnce(new Error("database detail"))
    .mockResolvedValueOnce(
      approved({
        manager_notes: "Refreshed record",
        last_receipt: {
          label: "Approved by manager",
          receipt: "55555555-5555-4555-8555-555555555555",
          at: "2026-12-24T02:05:00Z",
        },
      }),
    );
  mount();
  expect(
    (await screen.findByRole("link", { name: "Review official quotation" })).getAttribute("href"),
  ).toBe(`/api/quotation-conversion?id=${officialQuoteId}`);
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/unavailable/i);
  expect(screen.queryByRole("heading", { level: 1, name: /Atlas Studio/ })).toBeNull();
  expect(screen.queryByText("database detail")).toBeNull();
  expect(screen.queryByRole("link", { name: "Review official quotation" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(api.salesProject).toHaveBeenCalledTimes(3));
  await screen.findByText("Refreshed record", { exact: false });
  expect(api.salesProject).toHaveBeenCalledTimes(3);
});

it("links to the exact official quote and does not open a write review itself", async () => {
  api.salesProject.mockResolvedValue(
    approved({
      stage: "issuance_required",
      stage_label: "Official quotation ready for issuance",
      official_quote: { number: "Q202600042", issued_version: null },
      primary_action: {
        kind: "navigate",
        label: "Open quotation",
        audience: "you",
        url: `/quotes/${officialQuoteId}`,
      },
    }),
  );
  mount();
  const link = await screen.findByRole("link", { name: "Open quotation" });
  expect(link.getAttribute("href")).toBe(`/quotes/${officialQuoteId}`);
  expect(screen.getByText("Q202600042")).toBeTruthy();
  expect(api.renewSalesProjectReview).not.toHaveBeenCalled();
});

it("labels the Accounting handoff and refreshes the project on browser focus", async () => {
  const pending = approved({
    stage: "acceptance_required",
    stage_label: "Issued · Accounting verification pending",
    official_quote: { number: "Q202600042", issued_version: 1 },
    next_owner: "Accounting",
    waiting: true,
    primary_action: {
      kind: "navigate",
      label: "Accounting review",
      audience: "accounting",
      url: accountingUrl,
    },
    timeline: [
      ...approved().timeline,
      {
        id: issuedVersionId,
        kind: "quotation_issued",
        label: "Quotation issued",
        at: "2026-12-24T02:00:00Z",
        receipt: null,
      },
    ],
  });
  api.salesProject.mockResolvedValueOnce(pending).mockResolvedValueOnce({
    ...pending,
    stage: "accounting_accepted",
    stage_label: "Accounting accepted",
    next_step: "The job sheet is locked. Refer any changes to Accounting.",
    waiting: false,
    job_sheet: { number: "JS-2026-0031", status: "accepted" },
    last_receipt: {
      label: "Client acceptance verified",
      receipt: acceptanceReceipt,
      at: "2026-12-24T02:05:00Z",
    },
    timeline: [
      ...pending.timeline,
      {
        id: acceptanceReceipt,
        kind: "client_acceptance_verified",
        label: "Client acceptance verified",
        receipt: acceptanceReceipt,
        at: "2026-12-24T02:05:00Z",
      },
      {
        id: "job-sheet-locked:77777777-7777-4777-8777-777777777777",
        kind: "job_sheet_locked",
        label: "Accounting accepted and locked the job sheet",
        receipt: null,
        at: "2026-12-24T02:10:00Z",
      },
    ],
    primary_action: {
      kind: "navigate",
      label: "Open job sheet",
      audience: "you",
      url: jobSheetUrl,
    },
  });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  mount(issuedVersionId);
  const link = await screen.findByRole("link", { name: "Accounting review" });
  expect(link.getAttribute("href")).toBe(accountingUrl);
  expect(screen.getByText(/for Accounting.*sign-in/i)).toBeTruthy();
  expect(screen.getByText(/issued version 1/i)).toBeTruthy();
  expect(screen.queryByText(/checks automatically.*manager/i)).toBeNull();
  const issued = screen.getByText("Quotation issued").closest("li")!;
  expect(issued.getAttribute("aria-current")).toBeNull();
  expect(within(issued).queryByText("Verified")).toBeNull();

  await act(async () => vi.advanceTimersByTimeAsync(6100));
  expect(api.salesProject).toHaveBeenCalledTimes(1);
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await screen.findByRole("heading", { level: 2, name: "Accounting accepted" });
  expect(screen.getByRole("link", { name: "Open job sheet" }).getAttribute("href")).toBe(
    jobSheetUrl,
  );
  expect(screen.getByText(/JS-2026-0031.*Accepted/)).toBeTruthy();
  expect(screen.getByText("Accounting accepted and locked the job sheet")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Accounting review" })).toBeNull();
  expect(api.renewSalesProjectReview).not.toHaveBeenCalled();
});

it.each([
  ["accounting_review", "Accounting review in progress"],
  ["ready_for_accounting", "Ready for Accounting review"],
] as const)("opens the same authorized job sheet in %s", async (stage, stageLabel) => {
  api.salesProject.mockResolvedValue(
    approved({
      stage,
      stage_label: stageLabel,
      next_owner: "Accounting",
      waiting: true,
      job_sheet: { number: "JS-2026-0031", status: "accounting_review" },
      primary_action: {
        kind: "navigate",
        label: "Open job sheet",
        audience: "you",
        url: jobSheetUrl,
      },
    }),
  );
  mount();
  const status = await screen.findByRole("region", { name: stageLabel });
  expect(within(status).getByRole("link", { name: "Open job sheet" }).getAttribute("href")).toBe(
    jobSheetUrl,
  );
  expect(within(status).getAllByRole("link")).toHaveLength(1);
});

it.each([
  approved(),
  approved({
    stage: "quotation_expired",
    stage_label: "Quotation expired",
    official_quote: { number: "Q202600042", issued_version: 1 },
    attention: true,
  }),
  approved({
    stage: "reconciliation_required",
    stage_label: "Quotation evidence needs review",
    attention: true,
  }),
])("shows $stage without a commercial action", async (data) => {
  api.salesProject.mockResolvedValue(data);
  mount();
  const status = await screen.findByRole("region", { name: data.stage_label });
  expect(within(status).queryAllByRole("link")).toHaveLength(0);
});

it("prepares an expired review before navigating to its fresh context and surfaces failure", async () => {
  const originalLocation = window.location;
  const assign = vi.fn();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { assign },
  });
  try {
    api.salesProject.mockResolvedValue(
      project({
        stage: "review_expired",
        stage_label: "Quotation review expired",
        waiting: false,
        attention: true,
        next_owner: "You",
        next_step:
          "Prepare a fresh review of the same quotation. Check its current total, scope and reviewer before saving.",
        amount: null,
        reviewer: null,
        last_receipt: null,
        timeline: [],
        primary_action: { kind: "refresh_review", label: "Prepare fresh quotation review" },
      }),
    );
    api.renewSalesProjectReview.mockRejectedValueOnce(new Error("changed")).mockResolvedValueOnce({
      review_url: "/api/quotation-review?id=66666666-6666-4666-8666-666666666666",
      expires_at: "2026-12-24T03:00:00Z",
    });
    mount();
    const button = await screen.findByRole("button", {
      name: "Prepare fresh quotation review",
    });
    fireEvent.click(button);
    expect(await screen.findByText(/Could not prepare a fresh review/i)).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Prepare fresh quotation review" }));
    await vi.waitFor(() =>
      expect(assign).toHaveBeenCalledWith(
        "/api/quotation-review?id=66666666-6666-4666-8666-666666666666",
      ),
    );
  } finally {
    Object.defineProperty(window, "location", {
      configurable: true,
      value: originalLocation,
    });
  }
});
