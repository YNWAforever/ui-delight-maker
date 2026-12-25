// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { SidebarProvider } from "@/components/ui/sidebar";

vi.mock("@tanstack/react-router", () => ({
  useRouterState: () => "/",
  Link: ({ to, children, ...props }: ComponentProps<"a"> & { to: string }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

import { AppSidebar } from "../app-sidebar";

afterEach(() => cleanup());

describe("AppSidebar", () => {
  it("renders personal favorites and labels the Account route Accounts", () => {
    render(
      <SidebarProvider>
        <AppSidebar
          profile={{
            id: "profile-1",
            email: "ada@example.com",
            name: "Ada",
            role: "sales",
            status: "active",
            avatar_url: null,
            job_title: null,
            phone: null,
            locale: "en-HK",
            timezone: "Asia/Hong_Kong",
            primary_department_id: null,
            manager_profile_id: null,
            last_active_at: null,
            session_invalid_before: null,
            suspended_at: null,
            suspended_by: null,
            suspension_reason: null,
            deactivated_at: null,
            deactivated_by: null,
            deactivation_reason: null,
            availability_status: "available",
            leave_starts_at: null,
            leave_ends_at: null,
            created_at: "2026-01-01T00:00:00Z",
          }}
          onSignOut={vi.fn()}
          favorites={[{ id: "f1", label: "At-risk accounts", href: "/accounts?view=at-risk" }]}
        />
      </SidebarProvider>,
    );

    expect(screen.getByRole("link", { name: "Accounts" }).getAttribute("href")).toBe("/accounts");
    expect(screen.getByRole("link", { name: "Active Clients" }).getAttribute("href")).toBe(
      "/clients",
    );
    expect(screen.getByRole("link", { name: "At-risk accounts" }).getAttribute("href")).toBe(
      "/accounts?view=at-risk",
    );
  });

  it("files every workspace under the lifecycle stage it belongs to", () => {
    render(
      <SidebarProvider>
        <AppSidebar profile={null} onSignOut={vi.fn()} favorites={[]} />
      </SidebarProvider>,
    );

    // Groups are the user's mental model of the lifecycle, so membership is a product
    // decision, not styling. Campaigns and Job Sheets were both filed under Convert:
    // Campaigns feeds the top of the funnel and Job Sheets is post-acceptance delivery,
    // so neither belonged there. Assert the group each item sits in, not just that the
    // link exists — a link can be present and still be in the wrong place.
    const groupOf = (linkName: string) => {
      const link = screen.getByRole("link", { name: linkName });
      const group = link.closest("[data-sidebar='group']");
      return group?.querySelector("[data-sidebar='group-label']")?.textContent ?? null;
    };

    expect(groupOf("Leads")).toBe("Acquire");
    expect(groupOf("Campaigns")).toBe("Acquire");
    expect(groupOf("AI Review")).toBe("Acquire");

    expect(groupOf("Quotes")).toBe("Convert");
    expect(groupOf("Approvals")).toBe("Convert");

    expect(groupOf("Job Sheets")).toBe("Deliver");

    expect(groupOf("Accounts")).toBe("Retain & Grow");
    expect(groupOf("Tasks")).toBe("Retain & Grow");

    expect(groupOf("Reports")).toBe("Operate");
    expect(groupOf("Settings")).toBe("Operate");
  });

  it("labels the agent control tower AI Ops while keeping the /agents route", () => {
    render(
      <SidebarProvider>
        <AppSidebar profile={null} onSignOut={vi.fn()} favorites={[]} />
      </SidebarProvider>,
    );

    // The page is a control tower over runs, failures and approvals, not a directory of
    // agents. Renaming the label must not drag the route id along with it.
    expect(screen.getByRole("link", { name: "AI Ops" }).getAttribute("href")).toBe("/agents");
    expect(screen.queryByRole("link", { name: "Agents" })).not.toBeTruthy();
  });

  it("offers only the workspaces the session can open", () => {
    // Accounting's shape on UAT: no leads, campaigns or agents. Following those links used
    // to replace the app with "You do not have this capability" (audit UX-03).
    render(
      <SidebarProvider>
        <AppSidebar
          profile={null}
          onSignOut={vi.fn()}
          favorites={[]}
          capabilities={[
            "quotes.view",
            "approvals.view",
            "job_sheets.view",
            "accounts.view",
            "engagements.view",
            "products.view",
            "tasks.view",
            "reports.view",
          ]}
        />
      </SidebarProvider>,
    );

    for (const hidden of ["Leads", "Campaigns", "AI Review", "AI Ops", "Settings"]) {
      expect(screen.queryByRole("link", { name: hidden })).toBeNull();
    }
    // A group with nothing left in it is not rendered as an empty heading.
    expect(screen.queryByText("Acquire")).toBeNull();
    for (const shown of ["Work overview", "Quotes", "Approvals", "Job Sheets", "Renewals"]) {
      expect(screen.getByRole("link", { name: shown })).toBeTruthy();
    }
    // Accounting retains the home workspace without a sales-only navigation link.
    expect(screen.queryByRole("link", { name: "Revenue Desk" })).toBeNull();
    expect(screen.getByRole("link", { name: "Work overview" }).getAttribute("href")).toBe("/");
  });

  it("hides nothing when the capability set could not be loaded", () => {
    render(
      <SidebarProvider>
        <AppSidebar profile={null} onSignOut={vi.fn()} favorites={[]} capabilities={[]} />
      </SidebarProvider>,
    );
    expect(screen.getByRole("link", { name: "Leads" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "AI Ops" })).toBeTruthy();
  });

  it("hides Admin navigation without capability and collapses it to one entry", () => {
    const { rerender } = render(
      <SidebarProvider>
        <AppSidebar profile={null} onSignOut={vi.fn()} favorites={[]} adminNavigation={[]} />
      </SidebarProvider>,
    );

    expect(screen.queryByRole("link", { name: "Admin workspace" })).not.toBeTruthy();

    rerender(
      <SidebarProvider>
        <AppSidebar
          profile={null}
          onSignOut={vi.fn()}
          favorites={[]}
          adminNavigation={[
            { key: "people", label: "People", capability: "users.view", href: "/admin/people" },
            { key: "audit", label: "Audit", capability: "audit.view", href: "/admin/audit" },
          ]}
        />
      </SidebarProvider>,
    );

    // Sub-destinations belong to the AdminShell sidebar, not the global one.
    expect(screen.queryByRole("link", { name: "People" })).not.toBeTruthy();
    expect(screen.queryByRole("link", { name: "Audit" })).not.toBeTruthy();

    // The single entry targets the first permitted destination, not a hardcoded /admin
    // that an actor without overview capability could not open.
    expect(screen.getByRole("link", { name: "Admin workspace" }).getAttribute("href")).toBe(
      "/admin/people",
    );
  });

  it.each([
    ["a session that can read leads", ["leads.view"]],
    ["a session whose capabilities are unknown", []],
  ])("offers the sales desk alongside the overview for %s", (_name, capabilities) => {
    render(
      <SidebarProvider>
        <AppSidebar
          profile={null}
          onSignOut={vi.fn()}
          favorites={[]}
          capabilities={capabilities as never}
        />
      </SidebarProvider>,
    );

    expect(screen.getByRole("link", { name: "Revenue Desk" }).getAttribute("href")).toBe(
      "/revenue-desk",
    );
    expect(screen.queryByRole("link", { name: "Today" })).toBeNull();
  });

  it("wraps the workspace links in a Primary navigation landmark", () => {
    render(
      <SidebarProvider>
        <AppSidebar profile={null} onSignOut={vi.fn()} favorites={[]} />
      </SidebarProvider>,
    );

    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(within(nav).getByRole("link", { name: "Leads" })).toBeTruthy();
    expect(within(nav).getByRole("link", { name: "Accounts" })).toBeTruthy();
    // The account footer is not navigation.
    expect(within(nav).queryByRole("button", { name: "Sign out" })).toBeNull();
  });

  it("offers quotation reviews only to a signed-in manager", () => {
    const manager = {
      id: "manager-1",
      email: "manager@example.com",
      name: "Manager",
      role: "manager" as const,
      status: "active" as const,
      avatar_url: null,
      job_title: null,
      phone: null,
      locale: "en-HK",
      timezone: "Asia/Singapore",
      primary_department_id: null,
      manager_profile_id: null,
      last_active_at: null,
      session_invalid_before: null,
      suspended_at: null,
      suspended_by: null,
      suspension_reason: null,
      deactivated_at: null,
      deactivated_by: null,
      deactivation_reason: null,
      availability_status: "available" as const,
      leave_starts_at: null,
      leave_ends_at: null,
      created_at: "2026-01-01T00:00:00Z",
    };
    const { rerender } = render(
      <SidebarProvider>
        <AppSidebar
          profile={manager}
          onSignOut={vi.fn()}
          favorites={[]}
          capabilities={["quotes.view", "approvals.view"]}
          quotationReviewsAvailable
        />
      </SidebarProvider>,
    );
    expect(screen.getByRole("link", { name: "Quotation reviews" }).getAttribute("href")).toBe(
      "/quotation-reviews",
    );

    rerender(
      <SidebarProvider>
        <AppSidebar
          profile={{ ...manager, role: "sales" }}
          onSignOut={vi.fn()}
          favorites={[]}
          capabilities={["quotes.view", "approvals.view"]}
          quotationReviewsAvailable
        />
      </SidebarProvider>,
    );
    expect(screen.queryByRole("link", { name: "Quotation reviews" })).toBeNull();
  });

  it("hides quotation reviews when the UAT pilot is unavailable", () => {
    render(
      <SidebarProvider>
        <AppSidebar
          profile={{
            id: "manager-1",
            email: "manager@example.com",
            name: "Manager",
            role: "manager",
            status: "active",
            avatar_url: null,
            job_title: null,
            phone: null,
            locale: "en-HK",
            timezone: "Asia/Singapore",
            primary_department_id: null,
            manager_profile_id: null,
            last_active_at: null,
            session_invalid_before: null,
            suspended_at: null,
            suspended_by: null,
            suspension_reason: null,
            deactivated_at: null,
            deactivated_by: null,
            deactivation_reason: null,
            availability_status: "available",
            leave_starts_at: null,
            leave_ends_at: null,
            created_at: "2026-01-01T00:00:00Z",
          }}
          onSignOut={vi.fn()}
          favorites={[]}
          capabilities={["quotes.view", "approvals.view"]}
        />
      </SidebarProvider>,
    );
    expect(screen.queryByRole("link", { name: "Quotation reviews" })).toBeNull();
  });
});
