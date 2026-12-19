// @vitest-environment jsdom
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import { it, beforeEach, afterEach, expect, vi } from "vitest";
import { NativeOps } from "../native-ops";
import { nativeRoles } from "@/lib/native-ops";
const api = vi.hoisted(() => ({
  dailySalesBriefing: vi.fn(),
  client360Preview: vi.fn(),
  callbackPreview: vi.fn(),
  getNativeOps: vi.fn(),
  nativeWorkPreview: vi.fn(),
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
  expect(screen.queryAllByText("Planned")).toHaveLength(0);
  expect(screen.getAllByText("On demand")).toHaveLength(2);
  expect(screen.getAllByText("Local preview")).toHaveLength(5);
});
it("previews both follow-up groups without a roster, save or send controls", async () => {
  api.getNativeOps.mockResolvedValue({ ...fixture, cutover: true });
  const step = {
    purpose: "thanks",
    title: "Thank attendees",
    timing: "After attendance",
    email: 2,
    whatsapp: 1,
    excluded: 3,
    subject: "Thanks",
    body: "Thanks for joining",
    message: "Thank you",
  };
  api.nativeWorkPreview.mockImplementation(async ({ data }) =>
    data.action === "list"
      ? {
          kind: "list",
          choices: [
            { id: "campaign", sessionId: "event", name: "Lantern", detail: "June webinar" },
            { id: "lost", name: "Different campaign", detail: "Launch" },
          ],
        }
      : data.campaignId === "lost"
        ? Promise.reject(new Error("access revoked"))
        : {
            kind: "campaign",
            href: "/campaigns/campaign",
            name: "Lantern",
            steps: [
              step,
              {
                ...step,
                purpose: "recording",
                title: "Confirmed no-shows",
                email: 0,
                whatsapp: 0,
                message: "Replay copy",
                body: "Recording copy",
              },
            ],
            note: "Review the links first.",
          },
  );
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Plan campaign" }));
  await screen.findByText("Thanks for joining");
  const old = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  try {
    fireEvent.click(screen.getByRole("button", { name: "Copy Email draft" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Thanks\n\nThanks for joining"));
    fireEvent.click(screen.getByRole("button", { name: "Copy WhatsApp draft" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Thank you"));
  } finally {
    if (old) Object.defineProperty(navigator, "clipboard", old);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
  expect(api.nativeWorkPreview).toHaveBeenCalledWith({
    data: { action: "campaign", campaignId: "campaign", sessionId: "event" },
  });
  expect(screen.queryByRole("button", { name: /send|save|export/i })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Confirmed no-shows/ }));
  expect(screen.getByText("Recording copy")).toBeTruthy();
  expect(screen.getByText(/No eligible recipients/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Campaign or webinar"), { target: { value: "lost" } });
  await screen.findByRole("alert");
  expect(screen.queryByText("Recording copy")).toBeNull();
  expect(screen.queryByLabelText("Campaign or webinar")).toBeNull();
});
it("opens a quote-specific checklist and retains human control of acceptance", async () => {
  api.getNativeOps.mockResolvedValue({ ...fixture, cutover: true });
  api.nativeWorkPreview
    .mockResolvedValueOnce({
      kind: "list",
      choices: [{ id: "quote", name: "Q202600001", detail: "draft" }],
    })
    .mockResolvedValueOnce({
      kind: "handoff",
      href: "/quotes/quote",
      number: "Q202600001",
      title: "Manager approval needed",
      next: "Check the reporting line.",
      checks: [{ label: "Eligible reviewer", ok: false, detail: "Missing manager" }],
      sheet: null,
    });
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Check handoff" }));
  await screen.findByText("Manager approval needed");
  expect(screen.getByText("Missing manager")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open quote" }).getAttribute("href")).toBe(
    "/quotes/quote",
  );
  expect(screen.queryByRole("button", { name: /accept|approve|create/i })).toBeNull();
});
it("does not offer assistant controls to a restricted viewer", async () => {
  api.getNativeOps.mockResolvedValue({ ...fixture, cutover: true, canRun: false });
  await mount();
  expect(
    screen.queryByRole("button", {
      name: /Plan campaign|Check handoff|Daily briefing|Client 360|Prepare callback/,
    }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Agent Workforce" }));
  expect(
    screen.queryByRole("button", {
      name: /Plan campaign|Check handoff|Daily briefing|Client 360|Prepare callback/,
    }),
  ).toBeNull();
});
it("groups the read-only daily briefing, shows partial coverage and rechecks an item", async () => {
  api.getNativeOps.mockResolvedValue({ ...fixture, cutover: true });
  const action = {
    priority: 1,
    kind: "task",
    reason: "Overdue task",
    due: "2026-12-12",
    owner: "You",
    next: "Review today",
    group: "my_actions",
    label: "Callback",
    reference: "a".repeat(24),
  };
  const first = {
    local_date: "2026-12-13",
    as_of: "2026-12-12T20:00:00Z",
    timezone: "Asia/Hong_Kong",
    page: 1,
    partial: true,
    unavailable_sources: ["renewals"],
    next_page: 2,
    total: 7,
    items: [
      action,
      {
        ...action,
        group: "waiting_on_others",
        owner: "Manager",
        label: "Quote review",
        reference: "b".repeat(24),
      },
    ],
  };
  api.dailySalesBriefing.mockImplementation(async ({ data }) =>
    data.reference
      ? {
          ...first,
          next_page: null,
          items: [],
          notice: "This item is no longer available. Refresh your briefing.",
        }
      : data.page === 2
        ? { ...first, page: 2, next_page: null, items: [{ ...action, label: "Second page" }] }
        : first,
  );
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Daily briefing" }));
  const dialog = within(await screen.findByRole("dialog"));
  await dialog.findByText("Callback");
  expect(dialog.getByText(/Partial briefing/)).toBeTruthy();
  expect(dialog.getByText("My actions")).toBeTruthy();
  expect(dialog.getByText("Waiting on others")).toBeTruthy();
  expect(dialog.queryByRole("button", { name: /save|approve|send/i })).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Show more" }));
  await dialog.findByText("Second page");
  expect(dialog.queryByText("Callback")).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Recheck Second page" }));
  await dialog.findByText(/no longer available/);
  expect(dialog.queryByText("Second page")).toBeNull();
  expect(api.dailySalesBriefing).toHaveBeenLastCalledWith({
    data: { reference: action.reference },
  });
});
const selected = {
  name: "Harbour Lantern",
  scope: "lead_only",
  date: "2026-12-12",
  reference: "c".repeat(24),
};
const summary = {
  ...selected,
  status: "brief",
  read_only: true,
  as_of: "2026-12-13T00:02:00Z",
  timezone: "Asia/Hong_Kong",
  stage: "New enquiry",
  interactions: [],
  commitments: [],
  opportunities: [],
  quotes: [{ source: "Q202609800", date: "2026-12-12", detail: "Draft" }],
  campaigns: [],
  job_sheets: [],
  renewals: [],
  suggested_question: "What should we confirm?",
  guidance: "Keep this enquiry separate.",
};
it("chooses a Client 360 match, clears previous facts during a new lookup and rechecks access", async () => {
  api.getNativeOps.mockResolvedValue({ ...fixture, cutover: true, canClient360: true });
  const list = {
    status: "choose",
    page: 1,
    more: false,
    choices: [selected, { ...selected, name: "Lantern East", reference: "b".repeat(24) }],
    next_action: "Choose a record.",
  };
  api.client360Preview
    .mockResolvedValueOnce(list)
    .mockResolvedValueOnce(list)
    .mockResolvedValueOnce(summary)
    .mockResolvedValueOnce({ status: "unavailable", next_action: "No verified match." });
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Client 360" }));
  const dialog = within(await screen.findByRole("dialog"));
  await dialog.findByText("Lantern East");
  fireEvent.change(dialog.getByRole("searchbox"), { target: { value: "Lantern" } });
  fireEvent.click(dialog.getByRole("button", { name: "Search" }));
  await waitFor(() =>
    expect(api.client360Preview).toHaveBeenLastCalledWith({ data: { query: "Lantern", page: 1 } }),
  );
  expect(dialog.queryByText("Q202609800")).toBeNull();
  fireEvent.click(await dialog.findByRole("button", { name: /Harbour Lantern/ }));
  await dialog.findByText("Q202609800");
  expect(api.client360Preview).toHaveBeenLastCalledWith({
    data: { reference: selected.reference, page: 1 },
  });
  expect(dialog.getByText("Lead only")).toBeTruthy();
  expect(dialog.getByText("What should we confirm?")).toBeTruthy();
  expect(dialog.queryByRole("button", { name: /approve|save|send/i })).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Refresh" }));
  await dialog.findByText("No verified match.");
  expect(dialog.queryByText("Q202609800")).toBeNull();
  expect(dialog.queryByText("Harbour Lantern")).toBeNull();
  expect(api.runNativeOps).not.toHaveBeenCalled();
});
it("resolves Client 360 from a daily item without a name search", async () => {
  api.getNativeOps.mockResolvedValue({ ...fixture, cutover: true, canClient360: true });
  api.dailySalesBriefing.mockResolvedValue({
    timezone: "UTC",
    as_of: summary.as_of,
    page: 1,
    next_page: null,
    total: 1,
    items: [
      {
        has_client: true,
        group: "my_actions",
        label: "Follow up",
        reference: "a".repeat(24),
        priority: 1,
        owner: "You",
        next: "Check today",
      },
    ],
  });
  api.client360Preview.mockResolvedValue(summary);
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Daily briefing" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(await dialog.findByRole("button", { name: "Client 360" }));
  await screen.findByText("Q202609800");
  expect(api.client360Preview).toHaveBeenCalledTimes(1);
  expect(api.client360Preview).toHaveBeenLastCalledWith({
    data: { briefing_reference: "a".repeat(24), page: 1 },
  });
});
const request = {
  reference: "d".repeat(24),
  code: "CB-307129864A",
  campaign: "Launch",
  session: "Workshop",
  session_date: "2026-12-11",
};
const details = {
  read_only: true,
  owner: "You",
  local_date: "2026-12-13",
  timezone: "Asia/Hong_Kong",
  request,
  saved: false,
  next_action: "Check the request code in Consultation requests.",
};
const available = { ...details, status: "choose", choices: [request], more: false, page: 1 };
it("reviews one callback, rechecks the date, clears stale details and cancels without writes", async () => {
  api.getNativeOps.mockResolvedValue({ ...fixture, canCallback: true, cutover: true });
  api.callbackPreview.mockImplementation(async ({ data }) =>
    !data.reference
      ? available
      : !data.due_date
        ? { ...details, status: "needs_date" }
        : data.due_date === "2026-12-14"
          ? {
              ...details,
              status: "preview",
              due_date: data.due_date,
              title: "Consultation · Workshop",
              priority: "medium",
            }
          : { status: "unavailable", next_action: "Request no longer available." },
  );
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Prepare callback" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(await dialog.findByRole("button", { name: /CB-307129864A/ }));
  const due = await dialog.findByLabelText("Due date");
  expect(dialog.getByText("You")).toBeTruthy();
  expect(dialog.queryByRole("button", { name: /confirm|save|send|create/i })).toBeNull();
  fireEvent.change(due, { target: { value: "2026-12-14" } });
  fireEvent.click(dialog.getByRole("button", { name: "Preview" }));
  await dialog.findByText("Consultation · Workshop");
  expect(dialog.getByText("2026-12-14")).toBeTruthy();
  expect(dialog.getByText(/No task was created/)).toBeTruthy();
  expect(dialog.getByRole("link", { name: "Open campaigns" }).getAttribute("href")).toBe(
    "/campaigns",
  );
  expect(api.callbackPreview).toHaveBeenLastCalledWith({
    data: { reference: request.reference, page: 1, due_date: "2026-12-14" },
  });
  fireEvent.click(dialog.getByRole("button", { name: "Edit date" }));
  fireEvent.change(await dialog.findByLabelText("Due date"), { target: { value: "2026-12-15" } });
  fireEvent.click(dialog.getByRole("button", { name: "Preview" }));
  await dialog.findByText("Request no longer available.");
  expect(dialog.queryByText(request.code)).toBeNull();
  expect(dialog.queryByRole("link", { name: "Open campaigns" })).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.runNativeOps).not.toHaveBeenCalled();
});
it("carries the verified daily consultation reference into the callback picker", async () => {
  api.getNativeOps.mockResolvedValue({ ...fixture, canCallback: true, cutover: true });
  api.callbackPreview.mockResolvedValue(available);
  const reference = "1".repeat(24);
  api.dailySalesBriefing.mockResolvedValue({
    as_of: summary.as_of,
    timezone: "UTC",
    total: 1,
    page: 1,
    next_page: null,
    items: [
      {
        reference,
        kind: "consultation",
        priority: 3,
        group: "my_actions",
        label: "Consultations",
        owner: "You",
        reason: "2 requests",
        next: "Review",
      },
    ],
  });
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Daily briefing" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(await dialog.findByRole("button", { name: "Prepare callback" }));
  await screen.findByText(request.code);
  expect(api.callbackPreview).toHaveBeenCalledWith({
    data: { briefing_reference: reference, page: 1 },
  });
});
it("scopes callback choices to the selected Client 360 record", async () => {
  api.getNativeOps.mockResolvedValue({
    ...fixture,
    cutover: true,
    canClient360: true,
    canCallback: true,
  });
  api.client360Preview.mockResolvedValue(summary);
  api.callbackPreview.mockResolvedValue(available);
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Client 360" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(await dialog.findByRole("button", { name: "Prepare callback" }));
  await screen.findByText(request.code);
  expect(api.callbackPreview).toHaveBeenCalledWith({
    data: { client_reference: summary.reference, page: 1 },
  });
});

it.each([
  [true, true, true, true],
  [true, true, false, false],
  [true, false, true, false],
  [false, true, true, false],
])(
  "gates the Sales action centre entry on cutover %s, run access %s and availability %s",
  async (cutover, canRun, canSalesActions, visible) => {
    api.getNativeOps.mockResolvedValue({ ...fixture, cutover, canRun, canSalesActions });
    await mount();
    const entry = screen.queryByRole("link", { name: "Sales action centre" });
    if (visible) {
      expect(entry?.getAttribute("href")).toBe("/sales-actions");
      expect(screen.getByRole("button", { name: "Daily briefing" })).toBeTruthy();
    } else {
      expect(entry).toBeNull();
    }
  },
);

it("does not expose the Sales action centre when the native view rejects access", async () => {
  api.getNativeOps.mockRejectedValueOnce(new Error("Authentication required"));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NativeOps actorId="sales" legacy={<p>Original run directory</p>} />
    </QueryClientProvider>,
  );
  expect((await screen.findByRole("alert")).textContent).toMatch(/check your access/i);
  expect(screen.queryByRole("link", { name: "Sales action centre" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Daily briefing" })).toBeNull();
});
