// @vitest-environment jsdom
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import { it, beforeEach, afterEach, expect, vi } from "vitest";
import { NativeOps } from "../native-ops";
import { nativeRoles } from "@/lib/native-ops";
const api = vi.hoisted(() => ({
  getNativeOps: vi.fn(),
  runNativeOps: vi.fn(),
  decideNativeFinding: vi.fn(),
  changeNativePolicy: vi.fn(),
  explainNativeFinding: vi.fn(),
}));
vi.mock("@/server-functions/native-ops", () => api);
afterEach(cleanup);
const fixture = {
  canRun: true,
  canConfigure: false,
  schedule: false,
  explain: false,
  retries: true,
  jobs: [
    {
      id: "job",
      role_key: "approvals",
      state: "completed",
      attempts: 1,
      created_at: "2026-12-12T13:00:00Z",
      outcome: "completed",
      origin: "manual",
    },
  ],
  policies: [],
  usage: { requests: 0, tokens: null, estimated: null },
  findings: [
    {
      id: "1",
      role: "approvals",
      rule: "no_manager",
      state: "open",
      label: "Q202600001",
      target: "q-id",
      version: 1,
      lastSeen: "2026-12-12T14:00:00Z",
      changed: false,
    },
  ],
};
beforeEach(() => {
  vi.clearAllMocks();
  api.getNativeOps.mockResolvedValue(fixture);
  api.runNativeOps.mockResolvedValue({ state: "completed" });
});
async function mount() {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <NativeOps actorId="sales" legacy={<p>Original run directory</p>} />
    </QueryClientProvider>,
  );
  await screen.findByText("No eligible manager assigned");
}
it("separates all roles from the three enabled checks and exposes the legacy directory", async () => {
  await mount();
  expect(screen.getAllByRole("tab")).toHaveLength(5);
  expect(screen.getByRole("link", { name: /Q202600001/ }).getAttribute("href")).toBe(
    "/quotes/q-id",
  );
  fireEvent.click(screen.getByRole("tab", { name: "Agent Workforce" }));
  for (const r of nativeRoles) expect(screen.getByText(r.name)).toBeTruthy();
  expect(screen.getAllByText("Planned")).toHaveLength(7);
  expect(screen.getByText("Operator only")).toBeTruthy();
  const triggers = screen.getAllByRole("button", { name: /Run now/ });
  expect(triggers).toHaveLength(3);
  fireEvent.click(triggers[0]);
  await waitFor(() => expect(api.runNativeOps).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Legacy Workforce" }));
  expect(screen.getByText("Original run directory")).toBeTruthy();
});
it("does not offer writes, provider calls or scans to a viewer", async () => {
  api.getNativeOps.mockResolvedValue({ ...fixture, canRun: false });
  await mount();
  expect(screen.queryByRole("button", { name: /Run checks|Acknowledge|Explain/ })).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Agent Workforce" }));
  expect(screen.queryByRole("button", { name: /Run now|Pause|Resume/ })).toBeNull();
});
it("never reports an unchecked or failed role as clean", async () => {
  api.getNativeOps.mockResolvedValue({
    ...fixture,
    jobs: [{ ...fixture.jobs[0], state: "failed" }],
  });
  await mount();
  expect(screen.queryByText("No open system findings.")).toBeNull();
  expect(screen.queryByText("No outstanding reviews found.")).toBeNull();
});
it("links to the intended approval even outside the first page", async () => {
  api.getNativeOps.mockResolvedValue({
    ...fixture,
    findings: [
      ...fixture.findings,
      {
        ...fixture.findings[0],
        rule: "overdue",
        id: "2",
        target: "exact-id",
        label: "Review record",
      },
    ],
  });
  await mount();
  expect(screen.getByRole("link", { name: "Review record" }).getAttribute("href")).toBe(
    "/approvals?reviewId=exact-id",
  );
});
it("labels local explanations, schedule delivery and maintenance access for Sales", async () => {
  api.getNativeOps.mockResolvedValue({
    ...fixture,
    simulation: true,
    schedule: true,
    maintenance: {
      latest: fixture.jobs,
      schedule: [{ role: "health", last: null, status: "Awaiting first run", next: null }],
      reports: null,
      audit: { withheld: 0, unknown: 0 },
    },
  });
  api.explainNativeFinding.mockResolvedValue({ text: "Simulated DeepSeek · A manager is needed." });
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Preview simulated explanation" }));
  await screen.findByText(/Simulated DeepSeek · A manager/);
  expect(api.explainNativeFinding).toHaveBeenCalledWith({
    data: { id: "1", version: 1, mode: "simulate" },
  });
  fireEvent.click(screen.getByRole("tab", { name: "System Health" }));
  expect(screen.getByText(/Awaiting first run/)).toBeTruthy();
  expect(screen.getByText(/Simulation only/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Copy for OpenCode Go/ })).toBeNull();
});
it("offers the pre-redacted brief only to operators", async () => {
  api.getNativeOps.mockResolvedValue({
    ...fixture,
    canConfigure: true,
    maintenance: {
      latest: fixture.jobs,
      schedule: [],
      reports: ["Case 003. Read-only review."],
      audit: { withheld: 1, unknown: 0 },
    },
  });
  await mount();
  fireEvent.click(screen.getByRole("tab", { name: "System Health" }));
  expect(screen.getByText(/Case 003/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copy for OpenCode Go" })).toBeTruthy();
});
it("shows native sales actions and separates renewal follow-up from technical faults", async () => {
  api.getNativeOps.mockResolvedValue({
    ...fixture,
    cutover: true,
    findings: [
      ...fixture.findings,
      {
        ...fixture.findings[0],
        role: "health",
        id: "renew",
        rule: "renewal_60",
        target: "client",
        label: "Sample renewal",
      },
    ],
  });
  await mount();
  expect(screen.getByRole("link", { name: "Sample renewal" }).getAttribute("href")).toBe(
    "/clients/client",
  );
  fireEvent.click(screen.getByRole("tab", { name: "Agent Workforce" }));
  expect(screen.getAllByText("Planned")).toHaveLength(2);
  expect(screen.getAllByText("Local preview")).toHaveLength(5);
});
