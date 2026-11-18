// @vitest-environment jsdom

import { useState, type ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminOrganizationSearch } from "@/lib/admin/schemas";
import type { OrganizationUnitDetail as OrganizationUnitDetailData } from "@/server/repositories/admin-teams";
import { OrganizationDirectory } from "../organization-directory";
import { OrganizationUnitDetail } from "../organization-unit-detail";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: ReactNode }) => <a href="/">{children}</a>,
}));

afterEach(() => cleanup());

const detail: OrganizationUnitDetailData = {
  kind: "department",
  unit: {
    id: "dept-1",
    name: "Sales",
    description: "Revenue team",
    headProfileId: null,
    deputyProfileId: null,
    status: "active",
    createdBy: "admin-1",
    updatedBy: "admin-1",
    createdAt: "",
    updatedAt: "",
  },
  memberships: [],
  openOwnedWorkCount: 0,
};

function DetailHarness() {
  const [tab, setTab] = useState<AdminOrganizationSearch["tab"]>("overview");
  return (
    <OrganizationUnitDetail
      detail={detail}
      users={[]}
      activeTab={tab}
      canManage={false}
      onTabChange={setTab}
    />
  );
}

function DirectoryHarness() {
  const [search, setSearch] = useState<AdminOrganizationSearch>({
    kind: "department",
    tab: "overview",
    q: undefined,
    status: "active",
    unit: undefined,
  });
  return (
    <OrganizationDirectory
      data={{ departments: [], teams: [], memberships: [] }}
      search={search}
      onSearchChange={setSearch}
      onSelectUnit={vi.fn()}
      onCreate={vi.fn()}
    />
  );
}

describe("organization detail tabs", () => {
  it("uses a roving tabindex and moves with Left/Right/Home/End", async () => {
    const actor = userEvent.setup();
    render(<DetailHarness />);
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Overview", "Members", "Work", "Activity"]);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1, -1]);

    const panel = screen.getByRole("tabpanel", { name: "Overview" });
    expect(tabs[0].getAttribute("aria-controls")).toBe(panel.id);

    tabs[0].focus();
    await actor.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([-1, 0, -1, -1]);
    expect(screen.getByRole("tabpanel", { name: "Members" })).toBeTruthy();

    await actor.keyboard("{End}");
    expect(document.activeElement).toBe(tabs[3]);
    expect(screen.getByRole("tabpanel", { name: "Activity" })).toBeTruthy();

    await actor.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(tabs[0]);

    await actor.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(tabs[3]);

    await actor.keyboard("{Home}");
    expect(document.activeElement).toBe(tabs[0]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
  });

  it("puts only the selected tab in the Tab order", async () => {
    const actor = userEvent.setup();
    render(<DetailHarness />);
    await actor.tab();
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Overview" }));
    await actor.tab();
    expect(document.activeElement).toBe(screen.getByRole("tabpanel"));
  });
});

describe("organization unit type tabs", () => {
  it("switches kind with the arrow keys and controls the matching list panel", async () => {
    const actor = userEvent.setup();
    render(<DirectoryHarness />);
    const departments = screen.getByRole("tab", { name: "Departments" });
    const teams = screen.getByRole("tab", { name: "Working teams" });
    expect(departments.tabIndex).toBe(0);
    expect(teams.tabIndex).toBe(-1);
    expect(document.getElementById(teams.getAttribute("aria-controls") ?? "")).toBe(
      screen.getByRole("tabpanel", { name: "Working teams" }),
    );

    departments.focus();
    await actor.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(teams);
    expect(teams.getAttribute("aria-selected")).toBe("true");
    expect(teams.tabIndex).toBe(0);

    await actor.keyboard("{Home}");
    expect(document.activeElement).toBe(departments);
    expect(departments.getAttribute("aria-selected")).toBe("true");
  });
});
