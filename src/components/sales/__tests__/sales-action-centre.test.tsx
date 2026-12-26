// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { SalesAction, SalesActionPage } from "@/lib/sales-actions";
import { SalesActionCentre } from "../sales-action-centre";

const api = vi.hoisted(() => ({
  salesActionCentre: vi.fn(),
  prepareSalesCallLog: vi.fn(),
  confirmOwnedSalesCall: vi.fn(),
}));
vi.mock("@/server-functions/native-ops", () => api);

const action = (title: string, fields: Partial<SalesAction> = {}): SalesAction => ({
  reference: `opaque-${title}`,
  title,
  kind: "quote",
  reason: "Approved PDF is ready",
  next: "Review the recorded version",
  group: "my_actions",
  owner: "You",
  due: null,
  age_days: 2,
  urgency: "ready_now",
  why_now: "Ready for your next step",
  ...fields,
});

const page = (
  items: SalesAction[] = [],
  fields: Partial<SalesActionPage> = {},
): SalesActionPage => ({
  read_only: true,
  as_of: "2026-12-18T16:15:00Z",
  timezone: "Asia/Singapore",
  local_date: "2026-12-19",
  partial: false,
  unavailable_sources: [],
  total: items.length,
  page: 1,
  next_page: null,
  items,
  ...fields,
});

function mount() {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <SalesActionCentre actorId="sales-actor" />
    </QueryClientProvider>,
  );
}

const titles = (section: string) =>
  within(screen.getByRole("region", { name: section }))
    .getAllByRole("heading", { level: 3 })
    .map((heading) => heading.textContent);

beforeEach(() => {
  api.salesActionCentre.mockReset();
  api.prepareSalesCallLog.mockReset();
});
afterEach(cleanup);

it("renders the server's order and only its public action facts in each section", async () => {
  const waiting = { group: "waiting_on_others", urgency: "waiting" } as const;
  const finance = {
    ...action("Accounting verification", {
      ...waiting,
      owner: "Accounting",
      link: {
        label: "Open acceptance evidence",
        url: "/handoff?ref=finance",
        audience: "accounting",
      },
    }),
    family: "raw-family",
    source_key: "raw-source",
  };
  api.salesActionCentre.mockResolvedValue(
    page([
      action("Quotation A", {
        amount: { currency: "USD", value: 1234.5 },
        link: { label: "Review approved PDF", url: "/review?id=returned", audience: "you" },
      }),
      action("Quotation B", { urgency: "due_now", due: "2026-12-18" }),
      finance,
      action("Manager decision", {
        ...waiting,
        owner: "Assigned manager",
        due: "2026-12-20",
        amount: { currency: "HKD", value: 90 },
        link: { label: "Inspect manager review", url: "/handoff?ref=manager", audience: "manager" },
      }),
      action("Waiting for client", {
        ...waiting,
        owner: "Client",
        reason: "Follow-up is recorded",
      }),
    ]),
  );
  mount();

  await screen.findByRole("heading", { name: "Quotation A" });
  expect(titles("My next actions")).toEqual(["Quotation A", "Quotation B"]);
  expect(titles("Waiting on others")).toEqual([
    "Accounting verification",
    "Manager decision",
    "Waiting for client",
  ]);
  expect(screen.getByText("19 Dec 2026, 00:15").closest("p")?.textContent).toBe(
    "Checked 19 Dec 2026, 00:15 · Asia/Singapore",
  );
  expect(screen.getByRole("link", { name: "My projects" }).getAttribute("href")).toBe(
    "/sales-projects",
  );
  const [first, second] = within(
    screen.getByRole("region", { name: "My next actions" }),
  ).getAllByRole("listitem");
  expect(within(first).getByText("USD 1,234.50")).toBeTruthy();
  expect(within(first).getByText("Approved PDF is ready")).toBeTruthy();
  expect(within(first).getByText("Review the recorded version")).toBeTruthy();
  expect(within(first).getByText("Ready for your next step")).toBeTruthy();
  expect(within(first).getByText("2 days")).toBeTruthy();
  expect(within(first).getAllByRole("link")).toHaveLength(1);
  expect(
    within(first).getByRole("link", { name: "Review approved PDF" }).getAttribute("href"),
  ).toBe("/review?id=returned");
  expect(within(second).queryByText("Value")).toBeNull();
  expect(within(second).queryByRole("link")).toBeNull();
  const [accounting, manager, client] = within(
    screen.getByRole("region", { name: "Waiting on others" }),
  ).getAllByRole("listitem");
  expect(within(accounting).getByText("Handoff for Accounting")).toBeTruthy();
  expect(
    within(accounting)
      .getByRole("link", {
        name: "Open acceptance evidence",
        description: "Handoff for Accounting",
      })
      .getAttribute("href"),
  ).toBe("/handoff?ref=finance");
  expect(within(manager).getByText("Handoff for the assigned manager")).toBeTruthy();
  expect(
    within(manager)
      .getByRole("link", {
        name: "Inspect manager review",
        description: "Handoff for the assigned manager",
      })
      .getAttribute("href"),
  ).toBe("/handoff?ref=manager");
  expect(within(manager).getByText("20 Dec 2026")).toBeTruthy();
  expect(within(manager).getByText("HKD 90.00")).toBeTruthy();
  expect(within(manager).getByText("Assigned manager")).toBeTruthy();
  expect(within(manager).queryByRole("button")).toBeNull();
  expect(within(accounting).queryByRole("button")).toBeNull();
  expect(within(client).queryByRole("link")).toBeNull();
  expect(within(client).getByText("Follow-up is recorded")).toBeTruthy();
  expect(screen.queryByText(/raw-family|raw-source|opaque-/)).toBeNull();
});

it("names missing sources when the queue is partial and empty", async () => {
  api.salesActionCentre.mockResolvedValue(
    page([], { partial: true, unavailable_sources: ["tasks", "commercial"] }),
  );
  mount();
  expect((await screen.findByRole("alert")).textContent).toMatch(/incomplete.*tasks.*commercial/i);
  expect(screen.queryByText("No sales actions to show.")).toBeNull();
});

it("shows an empty state only for a healthy empty queue", async () => {
  api.salesActionCentre.mockResolvedValue(page());
  mount();
  await screen.findByText("No sales actions to show.");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("confirms a submitted call and reuses the request key after an uncertain save", async () => {
  api.salesActionCentre.mockResolvedValue(
    page(
      [
        action("Engagement", {
          kind: "renewal",
          reason: "Renewal within 60 days",
          engagement_id: "11111111-1111-4111-8111-111111111111",
        }),
      ],
      { call_logging: true },
    ),
  );
  api.confirmOwnedSalesCall
    .mockRejectedValueOnce(new Error("Connection dropped"))
    .mockResolvedValueOnce({ receiptId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" });
  mount();
  await screen.findByText("Renewal within 60 days");
  expect(api.confirmOwnedSalesCall).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Call note"), { target: { value: "Spoke with buyer" } });
  fireEvent.change(screen.getByLabelText("Next follow-up"), { target: { value: "2026-12-30" } });
  fireEvent.click(screen.getByRole("button", { name: "Confirm call" }));
  expect(api.confirmOwnedSalesCall).toHaveBeenCalledTimes(1);
  await screen.findByText(/Couldn’t confirm the save/);
  fireEvent.click(screen.getByRole("button", { name: "Confirm call" }));
  await screen.findByText(/Saved · receipt aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/);
  expect(api.confirmOwnedSalesCall).toHaveBeenCalledTimes(2);
  expect(api.confirmOwnedSalesCall.mock.calls[1][0]).toEqual(
    api.confirmOwnedSalesCall.mock.calls[0][0],
  );
  expect(screen.queryByRole("button", { name: "Confirm call" })).toBeNull();
});

it("drops stale actions when refreshing fails and refreshes the same page on retry", async () => {
  api.salesActionCentre
    .mockResolvedValueOnce(page([action("Old action")]))
    .mockRejectedValueOnce(new Error("internal failure"))
    .mockResolvedValueOnce(page([action("Recovered action")]));
  mount();
  await screen.findByRole("heading", { name: "Old action" });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/unavailable/i);
  expect(screen.queryByText("Old action")).toBeNull();
  expect(screen.queryByText(/internal failure|No sales actions/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await screen.findByRole("heading", { name: "Recovered action" });
  expect(api.salesActionCentre).toHaveBeenCalledTimes(3);
  expect(api.salesActionCentre).toHaveBeenLastCalledWith({ data: { view: "actions", page: 1 } });
});

it("uses the server's next page and refreshes its rows with the new server order", async () => {
  let resolveRefresh!: (value: SalesActionPage) => void;
  api.salesActionCentre
    .mockResolvedValueOnce(page([action("First page")], { next_page: 2 }))
    .mockResolvedValueOnce(page([action("Zed"), action("Alpha")], { page: 2 }))
    .mockImplementationOnce(
      () =>
        new Promise<SalesActionPage>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
  mount();
  expect(screen.getByRole("status").textContent).toMatch(/loading/i);
  await screen.findByRole("heading", { name: "First page" });
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  await screen.findByRole("heading", { name: "Zed" });
  expect(titles("My next actions")).toEqual(["Zed", "Alpha"]);
  expect(api.salesActionCentre).toHaveBeenLastCalledWith({ data: { view: "actions", page: 2 } });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect((await screen.findByRole("status")).textContent).toMatch(/refreshing/i);
  expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
  expect(titles("My next actions")).toEqual(["Zed", "Alpha"]);
  resolveRefresh(page([action("Server replacement")], { page: 2 }));
  await screen.findByRole("heading", { name: "Server replacement" });
  expect(titles("My next actions")).toEqual(["Server replacement"]);
  expect(api.salesActionCentre).toHaveBeenLastCalledWith({ data: { view: "actions", page: 2 } });
});

it("renders returned text literally without creating injected links or elements", async () => {
  const reason = '<a href="/unverified">Injected link</a>';
  const why_now = "<img src=x>";
  api.salesActionCentre.mockResolvedValue(
    page([action("<em>Raw title</em>", { reason, why_now })]),
  );
  mount();
  await screen.findByRole("heading", { name: "<em>Raw title</em>" });
  expect(screen.getByText(reason)).toBeTruthy();
  expect(screen.getByText(why_now)).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Injected link" })).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
});

it("identifies an emptied later page and rereads the remaining queue through Previous", async () => {
  const remaining = Array.from({ length: 5 }, (_, index) => action("Remaining " + (index + 1)));
  api.salesActionCentre
    .mockResolvedValueOnce(page(remaining, { total: 6, next_page: 2 }))
    .mockResolvedValueOnce(page([action("Last action")], { total: 6, page: 2 }))
    .mockResolvedValueOnce(page([], { total: 5, page: 2 }))
    .mockResolvedValueOnce(page(remaining));

  mount();
  await screen.findByRole("heading", { name: "Remaining 1" });
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  await screen.findByRole("heading", { name: "Last action" });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

  expect(await screen.findByText("No sales actions on this page.")).toBeTruthy();
  expect(screen.queryByText("No sales actions to show.")).toBeNull();
  expect(screen.queryByText("Last action")).toBeNull();
  expect(api.salesActionCentre).toHaveBeenLastCalledWith({ data: { view: "actions", page: 2 } });

  fireEvent.click(screen.getByRole("button", { name: "Previous" }));
  await screen.findByRole("heading", { name: "Remaining 1" });
  expect(titles("My next actions")).toEqual(remaining.map(({ title }) => title));
  expect(api.salesActionCentre).toHaveBeenLastCalledWith({ data: { view: "actions", page: 1 } });
  expect(api.salesActionCentre).toHaveBeenCalledTimes(4);
});

it("keeps a server notice in place of either empty message", async () => {
  const notice = "This item is no longer available. Refresh your briefing.";
  api.salesActionCentre.mockResolvedValue(page([], { notice }));
  mount();
  expect(await screen.findByText(notice)).toBeTruthy();
  expect(screen.queryByText("No sales actions to show.")).toBeNull();
  expect(screen.queryByText("No sales actions on this page.")).toBeNull();
});

it("links a private quotation action to its stable project page", async () => {
  api.salesActionCentre.mockResolvedValue(
    page([
      action("Private quotation", {
        project_url: "/sales-projects/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }),
    ]),
  );
  mount();
  expect((await screen.findByRole("link", { name: "Open project" })).getAttribute("href")).toBe(
    "/sales-projects/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  );
});

it("prepares but does not save a factual call from an eligible action", async () => {
  const reference = "a".repeat(24);
  const review = "/api/sales-call-review?id=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  api.salesActionCentre.mockResolvedValue(
    page(
      [
        action("Expiring quote", {
          reference,
          call_log_target: "quote",
          last_contact: "2026-12-17",
          due: "2026-12-22",
        }),
      ],
      { call_logging: true },
    ),
  );
  api.prepareSalesCallLog.mockResolvedValue({
    status: "awaiting_browser",
    saved: false,
    review_url: review,
    preview: { target_label: "Quotation · 2199E3" },
  });
  mount();
  const row = (await screen.findByRole("heading", { name: "Expiring quote" })).closest("li")!;
  expect(within(row).getByText("Last contact")).toBeTruthy();
  expect(within(row).getByText("17 Dec 2026")).toBeTruthy();
  fireEvent.click(within(row).getByRole("button", { name: "Log call" }));
  const form = screen.getByRole("region", { name: "Log call and next task" });
  fireEvent.change(within(form).getByLabelText("What happened"), {
    target: { value: "Buyer requested Friday." },
  });
  fireEvent.change(within(form).getByLabelText("Call time"), {
    target: { value: "2026-12-19T09:30" },
  });
  fireEvent.change(within(form).getByLabelText("Next task"), {
    target: { value: "Call buyer Friday" },
  });
  fireEvent.change(within(form).getByLabelText("Follow-up due"), {
    target: { value: "2026-12-22" },
  });
  fireEvent.click(within(form).getByRole("button", { name: "Prepare for confirmation" }));
  expect(await screen.findByText(/Nothing is saved or sent yet/)).toBeTruthy();
  expect(api.prepareSalesCallLog).toHaveBeenCalledWith({
    data: {
      action_reference: reference,
      outcome: "connected",
      occurred_at: new Date("2026-12-19T09:30").toISOString(),
      summary: "Buyer requested Friday.",
      next_task_title: "Call buyer Friday",
      next_due_date: "2026-12-22",
    },
  });
  expect(screen.getByRole("link", { name: "Review and confirm call" }).getAttribute("href")).toBe(
    review,
  );
});

it("offers general call logging without exceeding the header action limit", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    api.salesActionCentre.mockResolvedValue(page([], { call_logging: true }));
    mount();
    const header = within(screen.getByRole("banner"));
    const log = await header.findByRole("button", { name: "Log call" });
    expect(header.getByRole("link", { name: "My projects" })).toBeTruthy();
    expect(header.getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('WorkspaceHeader "Sales action centre"'),
    );
    fireEvent.click(log);
    expect(screen.getByText(/General note: no existing engagement/)).toBeTruthy();
    expect(api.prepareSalesCallLog).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

it("does not expose call logging without the owner-scoped release flag", async () => {
  api.salesActionCentre.mockResolvedValue(
    page([
      action("Stale lead", { kind: "lead", call_log_target: "lead" }),
      action("Renewal", {
        kind: "renewal",
        engagement_id: "11111111-1111-4111-8111-111111111111",
      }),
    ]),
  );
  mount();
  await screen.findByRole("heading", { name: "Stale lead" });
  expect(screen.queryByRole("button", { name: "Log call" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Confirm call" })).toBeNull();
  expect(screen.queryByLabelText("Call note")).toBeNull();
});
