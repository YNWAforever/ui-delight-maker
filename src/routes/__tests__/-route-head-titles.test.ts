import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({ options }),
  Link: () => null,
  useNavigate: () => vi.fn(),
  useRouter: () => ({ invalidate: vi.fn() }),
}));
vi.mock("@/server-functions/admin-access", () => ({ getAdminAuditSummaryFn: vi.fn() }));
vi.mock("@/server-functions/admin-users", () => ({ getAdminOverviewFn: vi.fn() }));
vi.mock("@/server-functions/dashboard", () => ({ getDashboardRead: vi.fn() }));
vi.mock("@/server-functions/leads", () => ({
  moveLeadStage: vi.fn(),
  triggerLeadAgent: vi.fn(),
  triggerLeadReplyDraft: vi.fn(),
}));
vi.mock("@/server-functions/quotes", () => ({ triggerQuoteAgent: vi.fn() }));
vi.mock("@/server-functions/tasks", () => ({ createTask: vi.fn() }));

type HeadResult = { meta: Array<{ title?: string }> };
type RouteWithHead = { options: { head: (context: unknown) => HeadResult } };

function titleOf(route: unknown, context: unknown = {}) {
  const head = (route as RouteWithHead).options.head(context);
  return head.meta.find((entry) => entry.title)?.title;
}

describe("route document titles", () => {
  it("gives the admin overview its own title", async () => {
    const { Route } = await import("../admin.index");
    expect(titleOf(Route)).toBe("Overview · Admin · Fimmick ClientOps");
  });

  it("gives Work overview a stable landing page title", async () => {
    const { Route } = await import("../index");
    expect(titleOf(Route)).toBe("Work overview · FIMMICK ClientOps");
  });

  it("titles the Revenue Desk by what the session can reach", async () => {
    const { Route } = await import("../revenue-desk");
    expect(titleOf(Route, { loaderData: { access: { leads: true } } })).toBe(
      "Revenue Desk - Fimmick ClientOps",
    );
    expect(titleOf(Route, { loaderData: { access: { leads: false } } })).toBe(
      "Today - Fimmick ClientOps",
    );
  });
});
