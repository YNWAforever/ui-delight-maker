// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AssignedQuotationReviewQueue } from "@/lib/sales-project";
import { QuotationReviews } from "../quotation-reviews";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));

const api = vi.hoisted(() => ({ quotationReviewQueue: vi.fn() }));
vi.mock("@/server-functions/sales-project", () => api);

const submissionReceipt = "22222222-2222-4222-8222-222222222222";
const decisionReceipt = "33333333-3333-4333-8333-333333333333";

const queue = (
  overrides: Partial<AssignedQuotationReviewQueue> = {},
): AssignedQuotationReviewQueue => ({
  read_only: true,
  as_of: "2026-12-24T02:00:00Z",
  local_date: "2026-12-24",
  timezone: "Asia/Singapore",
  pending: [
    {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      company: "Atlas Studio",
      title: "Launch webinar",
      currency: "HKD",
      total: 24000,
      business_unit: "fimmick",
      status: "pending_manager",
      submitted_at: "2026-12-24T01:30:00Z",
      submission_receipt: submissionReceipt,
      decision_at: null,
      decision_receipt: null,
      notes: null,
      review_url:
        "https://clientops-uat-20260930.vercel.app/api/quotation-approval?id=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    },
  ],
  decided: [
    {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      company: "Pine Studio",
      title: "Renewal campaign",
      currency: "HKD",
      total: 18000,
      business_unit: "fimmick",
      status: "approved",
      submitted_at: "2026-12-23T04:00:00Z",
      submission_receipt: "77777777-7777-4777-8777-777777777777",
      decision_at: "2026-12-23T05:00:00Z",
      decision_receipt: decisionReceipt,
      notes: "Checked the scope",
      review_url:
        "https://clientops-uat-20260930.vercel.app/api/quotation-approval?id=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    },
  ],
  ...overrides,
  pending_total: overrides.pending_total ?? overrides.pending?.length ?? 1,
  decided_total: overrides.decided_total ?? overrides.decided?.length ?? 1,
  pending_page: overrides.pending_page ?? 1,
  pending_page_size: overrides.pending_page_size ?? 25,
  pending_has_more: overrides.pending_has_more ?? false,
  decided_page: overrides.decided_page ?? 1,
  decided_page_size: overrides.decided_page_size ?? 25,
  decided_has_more: overrides.decided_has_more ?? false,
});

function mount(receiptId?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <QuotationReviews actorId="manager-actor" receiptId={receiptId} />
    </QueryClientProvider>,
  );
}

beforeEach(() => api.quotationReviewQueue.mockReset());
afterEach(cleanup);

it("shows pending assigned reviews with no decision yet and recorded decisions separately", async () => {
  api.quotationReviewQueue.mockResolvedValue(queue());
  mount(decisionReceipt);

  expect(await screen.findByRole("heading", { name: "Waiting for your decision" })).toBeTruthy();
  const pending = within(
    screen.getByRole("region", { name: "Waiting for your decision" }),
  ).getByRole("listitem");
  expect(pending.textContent).toContain("Atlas Studio · Launch webinar");
  expect(pending.textContent).toContain("HKD 24,000.00");
  expect(pending.textContent).toContain(submissionReceipt);
  expect(pending.textContent).toContain("No decision recorded yet.");
  expect(
    within(pending).getByRole("link", { name: "Review and decide" }).getAttribute("href"),
  ).toContain("/api/quotation-approval?id=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");

  const decided = within(screen.getByRole("region", { name: "Recorded decisions" })).getByRole(
    "listitem",
  );
  expect(decided.textContent).toContain("Pine Studio · Renewal campaign");
  expect(decided.textContent).toContain("Approved by manager");
  expect(decided.textContent).toContain(decisionReceipt);
  expect(decided.textContent).toContain("Checked the scope");
  expect(within(decided).getByText("Verified receipt")).toBeTruthy();
  expect(
    within(decided).getByRole("link", { name: "View decision receipt" }).getAttribute("href"),
  ).toContain("/api/quotation-approval?id=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
});

it("explains missing access and hides stale review details after a failed refresh", async () => {
  api.quotationReviewQueue
    .mockResolvedValueOnce(queue())
    .mockRejectedValueOnce(new Error("internal database detail"));
  mount();
  await screen.findByRole("heading", { name: "Waiting for your decision" });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/could not be loaded/i);
  expect(alert.textContent).not.toMatch(/not recorded under this account/i);
  expect(screen.queryByText("Atlas Studio · Launch webinar")).toBeNull();
  expect(screen.queryByText("internal database detail")).toBeNull();
});

it("says clearly when no reviews are assigned to this signed-in manager account", async () => {
  api.quotationReviewQueue.mockResolvedValue(queue({ pending: [], decided: [] }));
  mount();
  expect((await screen.findByText(/No quotation reviews are assigned/i)).textContent).toMatch(
    /No quotation reviews are assigned to this signed-in manager account/i,
  );
});

it("pages pending reviews with their total without losing the decided page", async () => {
  const second = {
    ...queue().pending[0],
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    company: "Second Studio",
    title: "Second webinar",
  };
  api.quotationReviewQueue.mockImplementation(
    async (input?: { data?: { pendingPage?: number; decidedPage?: number } }) => {
      const pendingPage = input?.data?.pendingPage ?? 1;
      return queue({
        pending: pendingPage === 2 ? [second] : queue().pending,
        pending_total: 26,
        pending_page: pendingPage,
        pending_page_size: 25,
        pending_has_more: pendingPage < 2,
      });
    },
  );
  mount();
  await screen.findByRole("heading", { name: "Waiting for your decision" });
  expect(api.quotationReviewQueue).toHaveBeenLastCalledWith({
    data: { pendingPage: 1, decidedPage: 1 },
  });
  const pages = screen.getByRole("navigation", { name: "Pending quotation review pages" });
  expect(pages.textContent).toContain("Pending page 1 of 2");
  fireEvent.click(within(pages).getByRole("button", { name: "Next page" }));
  await waitFor(() =>
    expect(api.quotationReviewQueue).toHaveBeenLastCalledWith({
      data: { pendingPage: 2, decidedPage: 1 },
    }),
  );
  expect(await screen.findByText("Second Studio · Second webinar")).toBeTruthy();
  expect(
    screen.getByRole("navigation", { name: "Pending quotation review pages" }).textContent,
  ).toContain("Pending page 2 of 2");
});
