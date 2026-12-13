// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WebinarPanel } from "../webinar-panel";

vi.mock("@/components/sales/lead-intake", () => ({
  LeadIntake: () => <div>Qualify a consultation</div>,
}));
vi.mock("../import-session-panel", () => ({ ImportSessionPanel: () => null }));
vi.mock("@/server-functions/webinars", () => ({
  getWebinars: async () => ({
    canReconcile: true,
    sessions: ["June", "July"].map((id) => ({ id, title: id, starts_at: "2026-06-11T02:00:00Z" })),
  }),
  getWebinarSummary: async () => ({ reportVersion: 1, reportComplete: true }),
  getConsultations: async ({ data }: { data: string }) => ({
    items: [{ id: data, code: "Code " + data, label: "Guest " + data }],
  }),
  confirmCallbacks: vi.fn(),
  confirmCorrections: vi.fn(),
  createWebinar: vi.fn(),
  completeWebinar: vi.fn(),
}));
afterEach(cleanup);
it("keeps one consultation panel and drops the old selection on session changes and report refresh", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <WebinarPanel campaignId="Summit" />
    </QueryClientProvider>,
  );
  const picker = await screen.findByRole("combobox", { name: "Session" });
  const first = await screen.findByLabelText(/Guest June/);
  fireEvent.click(first);
  expect((first as HTMLInputElement).checked).toBe(true);
  for (const data of ["July", "June", "July"]) {
    fireEvent.change(picker, { target: { value: data } });
    await screen.findByText("Code " + data);
    expect(screen.getAllByText(/Consultation requests ·/)).toHaveLength(1);
    expect(screen.getAllByText("Qualify a consultation")).toHaveLength(1);
    expect(screen.queryByText("Code " + (data === "July" ? "June" : "July"))).toBeNull();
    expect((screen.getByLabelText(/Guest /) as HTMLInputElement).checked).toBe(false);
  }
  fireEvent.click(screen.getByLabelText(/Guest July/));
  client.setQueryData(["webinar-summary", "Summit", "July"], {
    reportVersion: 2,
    reportComplete: true,
  });
  await waitFor(() =>
    expect((screen.getByLabelText(/Guest July/) as HTMLInputElement).checked).toBe(false),
  );
  expect(screen.getAllByText(/Consultation requests ·/)).toHaveLength(1);
  view.unmount();
  client.clear();
});
