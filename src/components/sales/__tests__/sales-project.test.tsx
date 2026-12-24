// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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

it("drops stale project details after a failed refresh and rereads on retry", async () => {
  api.salesProject
    .mockResolvedValueOnce(approved())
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
  await screen.findByRole("heading", { level: 2, name: "Approved by manager" });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/unavailable/i);
  expect(screen.queryByRole("heading", { level: 1, name: /Atlas Studio/ })).toBeNull();
  expect(screen.queryByText("database detail")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(api.salesProject).toHaveBeenCalledTimes(3));
  await screen.findByText("Refreshed record", { exact: false });
  expect(api.salesProject).toHaveBeenCalledTimes(3);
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
