// @vitest-environment jsdom
import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, it, expect, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { createAppQueryClient } from "@/lib/performance/query-policy";
import { ConsultationPanel } from "../consultation-panel";
const api = vi.hoisted(() => ({ getConsultations: vi.fn(), confirmCallbacks: vi.fn() }));
vi.mock("@/server-functions/webinars", () => api);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
it("loads the new selection after an import even inside the CRM freshness window", async () => {
  const client = createAppQueryClient();
  const mount = (v: number) => (
    <QueryClientProvider client={client}>
      <ConsultationPanel key={v} sessionId="test-session" reportVersion={v} />
    </QueryClientProvider>
  );
  const first = {
    items: [{ id: "one", label: "Guest 1" }],
    version: "before-import",
    ownerId: "sales",
    campaignId: "camp",
  };
  const second = { ...first, version: "after-import", items: [{ id: "two", label: "Guest 2" }] };
  api.getConsultations.mockResolvedValueOnce(first).mockResolvedValue(second);
  const screen1 = render(mount(4));
  await screen.findByLabelText("Guest 1");
  screen1.rerender(mount(5));
  await waitFor(() => expect(api.getConsultations).toHaveBeenCalledTimes(2));
  expect(screen.queryByLabelText("Guest 1")).toBeNull();
  const guest = await screen.findByLabelText("Guest 2");
  fireEvent.click(guest);
  fireEvent.change(screen.getByLabelText("My callback due date"), {
    target: { value: "2026-12-14" },
  });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  api.confirmCallbacks.mockResolvedValue({ created: 1, skipped: 0 });
  fireEvent.click(screen.getByText(/Review 1 callback/));
  await waitFor(() =>
    expect(api.confirmCallbacks).toHaveBeenCalledWith({
      data: expect.objectContaining({ version: "after-import", memberIds: ["two"] }),
    }),
  );
  expect(await screen.findByText("1 callback created.")).toBeTruthy();
  client.clear();
});
it("matches the preview code to an unchecked manual row without saving", async () => {
  const client = createAppQueryClient();
  api.getConsultations.mockResolvedValue({
    items: [{ id: "one", label: "Guest", code: "CB-ABCDEF0123" }],
  });
  api.confirmCallbacks.mockClear();
  render(
    <QueryClientProvider client={client}>
      <ConsultationPanel sessionId="one" reportVersion={1} />
    </QueryClientProvider>,
  );
  await screen.findByText("CB-ABCDEF0123");
  expect((screen.getByLabelText(/Guest/) as HTMLInputElement).checked).toBe(false);
  expect(api.confirmCallbacks).not.toHaveBeenCalled();
  client.clear();
});
