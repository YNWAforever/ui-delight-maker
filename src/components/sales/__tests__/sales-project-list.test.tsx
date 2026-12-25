// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { SalesProjectList as SalesProjectListRead } from "@/lib/sales-project";
import { SalesProjectList } from "../sales-project-list";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));

const api = vi.hoisted(() => ({ salesProjects: vi.fn() }));
vi.mock("@/server-functions/sales-project", () => api);

const item = (id: string, company: string): SalesProjectListRead["items"][number] => ({
  id,
  company,
  title: "Webinar",
  stage: "draft",
  stage_label: "Draft saved",
  next_owner: "You",
  updated_at: "2026-12-24T02:00:00Z",
  amount: { currency: "HKD", value: 3000 },
});

const list = (overrides: Partial<SalesProjectListRead> = {}): SalesProjectListRead => ({
  read_only: true,
  as_of: "2026-12-24T02:00:00Z",
  local_date: "2026-12-24",
  timezone: "Asia/Singapore",
  items: [item("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Atlas Studio")],
  total: 26,
  page: 1,
  page_size: 25,
  has_more: true,
  ...overrides,
});

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SalesProjectList actorId="sales-actor" />
    </QueryClientProvider>,
  );
}

beforeEach(() => api.salesProjects.mockReset());
afterEach(cleanup);

it("pages project results and shows the total", async () => {
  api.salesProjects.mockImplementation(async (input?: { data?: { page?: number } }) =>
    (input?.data?.page ?? 1) === 2
      ? list({
          items: [item("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "Second Studio")],
          page: 2,
          has_more: false,
        })
      : list(),
  );
  mount();
  expect(await screen.findByText("Atlas Studio · Webinar")).toBeTruthy();
  expect(api.salesProjects).toHaveBeenCalledWith({ data: { page: 1 } });
  expect(screen.getByRole("navigation", { name: "Sales project pages" }).textContent).toContain(
    "Page 1 of 2 · 26 projects",
  );
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  await waitFor(() => expect(api.salesProjects).toHaveBeenCalledWith({ data: { page: 2 } }));
  expect(await screen.findByText("Second Studio · Webinar")).toBeTruthy();
  expect(screen.getByRole("navigation", { name: "Sales project pages" }).textContent).toContain(
    "Page 2 of 2 · 26 projects",
  );
});
