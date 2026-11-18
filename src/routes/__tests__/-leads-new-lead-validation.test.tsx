// @vitest-environment jsdom

import type { ComponentType, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createLeadMock = vi.hoisted(() => vi.fn());
const toastErrorMock = vi.hoisted(() => vi.fn());
// A stable reference, as the real loader returns: a fresh object per render loops effects.
const loaderData = vi.hoisted(() => ({
  items: [],
  can_create: true,
  total: 0,
  page: 1,
  limit: 50,
}));
const search = vi.hoisted(() => ({ page: 1, limit: 50 }));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    fullPath: "/leads",
    useLoaderData: () => loaderData,
    useSearch: () => search,
  }),
  useNavigate: () => vi.fn(),
  useRouter: () => ({ invalidate: vi.fn() }),
  Outlet: () => null,
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock("@/lib/routing-utils", () => ({ useIsExactPath: () => true }));
vi.mock("sonner", () => ({
  toast: { error: toastErrorMock, success: vi.fn(), message: vi.fn() },
}));
vi.mock("@/server-functions/leads", () => ({
  getLeadsPage: vi.fn(),
  createLead: createLeadMock,
}));
vi.mock("@/server-functions/bulk-operations", () => ({
  previewBulkFn: vi.fn(),
  commitBulkFn: vi.fn(),
  resumeBulkFn: vi.fn(),
  getBulkResultFn: vi.fn(),
}));
vi.mock("@/server-functions/assignable-profiles", () => ({
  listAssignableProfilesFn: vi.fn().mockResolvedValue({ items: [], total: 0, nextCursor: null }),
  resolveAssignableProfileFn: vi.fn().mockResolvedValue(null),
}));

import { Route } from "../leads";

beforeEach(() => {
  createLeadMock.mockReset();
  toastErrorMock.mockReset();
});
afterEach(cleanup);

function renderLeads() {
  const Component = Route.options.component as ComponentType;
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <Component />
    </QueryClientProvider>,
  );
}

describe("new lead required fields", () => {
  it("marks required fields and reports missing ones inline, focusing the first", async () => {
    const actor = userEvent.setup();
    renderLeads();
    await actor.click(screen.getAllByRole("button", { name: "New lead" })[0]);
    const dialog = screen.getByRole("dialog", { name: "New lead" });

    const company = within(dialog).getByRole("textbox", { name: "Company" });
    const contact = within(dialog).getByRole("textbox", { name: "Contact name" });
    expect(company.getAttribute("aria-required")).toBe("true");
    expect(contact.getAttribute("aria-required")).toBe("true");
    expect(company.hasAttribute("aria-invalid")).toBe(false);
    expect(within(dialog).getByText(/Fields marked \* are required/)).toBeTruthy();

    await actor.click(within(dialog).getByRole("button", { name: "Create lead" }));

    expect(createLeadMock).not.toHaveBeenCalled();
    expect(company.getAttribute("aria-invalid")).toBe("true");
    expect(contact.getAttribute("aria-invalid")).toBe("true");
    expect(
      document.getElementById(company.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toBe("Enter the company name.");
    expect(
      document.getElementById(contact.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toBe("Enter the contact name.");
    expect(document.activeElement).toBe(company);

    await actor.type(company, "Northstar");
    expect(company.hasAttribute("aria-invalid")).toBe(false);
    await actor.click(within(dialog).getByRole("button", { name: "Create lead" }));
    expect(document.activeElement).toBe(contact);
    expect(contact.getAttribute("aria-invalid")).toBe("true");
  });
});
