// @vitest-environment jsdom

import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REASSIGNMENT_BUCKETS } from "@/server/admin/reassignment.server";
import { EffectiveAccessTable } from "../effective-access-table";
import { TeamMemberTable } from "../team-member-table";
import { WorkReassignmentTable } from "../work-reassignment-table";

vi.mock("@/server-functions/assignable-profiles", () => ({
  listAssignableProfilesFn: vi.fn().mockResolvedValue({ items: [], nextCursor: null, total: 0 }),
  resolveAssignableProfileFn: vi.fn().mockResolvedValue(null),
}));

afterEach(() => cleanup());

function withQueries(content: ReactNode) {
  return render(<QueryClientProvider client={new QueryClient()}>{content}</QueryClientProvider>);
}

function expectScopedColumnHeaders(container: HTMLElement) {
  const headers = Array.from(container.querySelectorAll("th"));
  expect(headers.length).toBeGreaterThan(0);
  for (const header of headers) expect(header.getAttribute("scope")).toBe("col");
  expect(screen.getAllByRole("columnheader").length).toBe(headers.length);
}

describe("admin table headers declare their scope", () => {
  it("team member table", () => {
    const { container } = withQueries(
      <TeamMemberTable
        members={[
          {
            id: "membership-1",
            teamId: "team-1",
            profileId: "profile-1",
            name: "Ada Wong",
            email: "ada@example.com",
            membershipRole: "lead",
            startsAt: null,
            endsAt: null,
            createdBy: null,
            createdAt: "",
            updatedAt: "",
            profileStatus: "active",
          },
        ]}
        availableMembers={[]}
        canManage
        onAddMembers={vi.fn()}
        onUpdateMember={vi.fn()}
        onEndMember={vi.fn()}
      />,
    );
    expectScopedColumnHeaders(container);
  });

  it("work reassignment table", () => {
    const buckets = REASSIGNMENT_BUCKETS.map((bucket) => ({
      ...bucket,
      count: bucket.key === "tasks.assigned_to" ? 1 : 0,
      historyCount: 0,
    }));
    const { container } = withQueries(
      <WorkReassignmentTable
        inventory={{ profileId: "target", buckets, totalCount: 1, totalHistoryCount: 0 }}
        targetProfileId="target"
        successors={[]}
        selected={{}}
        onChange={vi.fn()}
      />,
    );
    expectScopedColumnHeaders(container);
  });

  it("effective access and override history tables", () => {
    const { container } = render(
      <EffectiveAccessTable
        roleDefaults={[{ capability: "accounts.update", allowed: true }]}
        overrides={[
          {
            id: "override-1",
            reason: "Contract restriction",
            grantedBy: "admin-1",
            createdAt: "2026-07-01T00:00:00.000Z",
            profileId: "profile-1",
            capability: "accounts.update",
            effect: "deny",
            departmentId: null,
            teamId: null,
            resourceType: null,
            resourceId: null,
            expiresAt: null,
            revokedAt: null,
          },
        ]}
        onRevoke={vi.fn()}
      />,
    );
    expectScopedColumnHeaders(container);
  });
});
