// @vitest-environment jsdom

import type { ComponentType, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { crmQueryKeys } from "@/lib/query-keys";
import type { JobSheet, JobSheetPortion } from "@/lib/types";

const acceptJobSheetMock = vi.hoisted(() => vi.fn());
const updatePortionsMock = vi.hoisted(() => vi.fn());
const updateXeroNotesMock = vi.hoisted(() => vi.fn());
const confirmXeroEntryMock = vi.hoisted(() => vi.fn());
const correctXeroEntryMock = vi.hoisted(() => vi.fn());
const invalidateRouterMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const getBulkResultMock = vi.hoisted(() => vi.fn());
const commitBulkMock = vi.hoisted(() => vi.fn());
const resumeBulkMock = vi.hoisted(() => vi.fn());
const previewBulkMock = vi.hoisted(() => vi.fn());

vi.mock("@/server-functions/bulk-operations", () => ({
  getBulkResultFn: getBulkResultMock,
  commitBulkFn: commitBulkMock,
  resumeBulkFn: resumeBulkMock,
  previewBulkFn: previewBulkMock,
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    useLoaderData: vi.fn(),
  }),
  useRouter: () => ({ invalidate: invalidateRouterMock }),
  Link: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() },
}));
vi.mock("@/server-functions/job-sheets", () => ({
  acceptJobSheetForAccounting: acceptJobSheetMock,
  updateJobSheetPortions: updatePortionsMock,
  updateXeroNotes: updateXeroNotesMock,
  confirmXeroEntry: confirmXeroEntryMock,
  correctXeroEntry: correctXeroEntryMock,
}));
vi.mock("@/server-functions/operations", () => ({ getJobSheetRead: vi.fn() }));
// Header fields and picker have their own tests; these cases exercise portion actions.
vi.mock("@/components/job-sheets/handoff-header-form", () => ({ HandoffHeaderForm: () => null }));
// The reconciliation table is a read-only summary of the same portions; rendering it here
// would only duplicate the numbers the assertions already read off the editor.
vi.mock("@/components/job-sheets/billing-portions-table", () => ({
  BillingPortionsTable: () => null,
}));

import { Route } from "../job-sheets.$id";

const now = "2026-08-01T09:00:00.000Z";

const jobSheet: JobSheet = {
  id: "js-1",
  number: "JS-2041",
  quote_id: "q-1",
  accepted_quote_version_id: "qv-1",
  account_id: null,
  client_id: null,
  contact_id: null,
  sales_owner: null,
  accounting_owner: "accounting-1",
  status: "accounting_review",
  accepted_scope_summary: null,
  po_number: "PO-9",
  no_po_reason: null,
  row_version: 0,
  client_order_number: null,
  xero_customer_reference: null,
  accounting_notes: null,
  special_billing_instructions: "Bill on completion",
  total_amount: 10_000,
  currency: "HKD",
  accepted_at: null,
  accepted_by: null,
  locked_at: null,
  created_by: null,
  created_at: now,
  updated_at: now,
};

const portion = (overrides: Partial<JobSheetPortion>): JobSheetPortion => ({
  id: "p-1",
  job_sheet_id: "js-1",
  name: "Deposit",
  source_quote_line_item_ids: [],
  description: null,
  amount: 10_000,
  currency: "HKD",
  target_invoice_date: "2026-09-01",
  billing_type: "deposit",
  status: "planned",
  row_version: 0,
  xero_confirmed_at: null,
  xero_confirmed_by: null,
  xero_corrected_at: null,
  xero_corrected_by: null,
  xero_correction_reason: null,
  xero_invoice_number: null,
  xero_invoice_reference: null,
  xero_invoice_date: null,
  xero_notes: null,
  internal_note: null,
  sort_order: 0,
  created_at: now,
  updated_at: now,
  ...overrides,
});

type ActionAccess = {
  canUpdateHeader?: boolean;
  canUpdateInvoiceByPortion?: Record<string, boolean>;
};
function renderDetail(
  portions: JobSheetPortion[],
  actionAccess: ActionAccess = {
    canUpdateHeader: true,
    canUpdateInvoiceByPortion: Object.fromEntries(portions.map((item) => [item.id, true])),
  },
  sheetOverrides: Partial<JobSheet> = {},
) {
  vi.mocked(Route.useLoaderData).mockReturnValue({
    jobSheet: { ...jobSheet, ...sheetOverrides },
    portions,
    quote: null,
    client: null,
    canAcceptJobSheet: true,
    accountingOwnerActive: true,
    acceptedSnapshotMatches: true,
    ...actionAccess,
  } as never);

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue();
  const Component = Route.options.component as ComponentType;
  render(
    <QueryClientProvider client={queryClient}>
      <Component />
    </QueryClientProvider>,
  );
  return queryClient;
}

beforeEach(() => {
  sessionStorage.clear();
  getBulkResultMock.mockReset();
  commitBulkMock.mockReset();
  resumeBulkMock.mockReset();
  previewBulkMock.mockReset();
  acceptJobSheetMock.mockReset().mockResolvedValue(undefined);
  updatePortionsMock.mockReset();
  updateXeroNotesMock.mockReset();
  confirmXeroEntryMock.mockReset();
  correctXeroEntryMock.mockReset();
  invalidateRouterMock.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Accept & lock is confirmed, and the confirmation says what is lost", () => {
  it.each([
    ["dated portion", [portion({})], true],
    [
      "cancelled history",
      [
        portion({}),
        portion({ id: "old", status: "cancelled", amount: 4000, target_invoice_date: null }),
      ],
      true,
    ],
    [
      "short active plan",
      [portion({ amount: 6000 }), portion({ id: "old", status: "cancelled", amount: 4000 })],
      false,
    ],
    ["foreign currency", [portion({ currency: "USD" })], false],
    ["missing date", [portion({ target_invoice_date: null })], false],
  ] as const)("uses the Accounting gate for %s", (_, portions, ready) => {
    renderDetail([...portions]);
    const button = screen.getByRole("button", { name: /Accept & lock/ });
    expect(button.hasAttribute("disabled")).toBe(!ready);
    expect(!!screen.queryByText(/Billing plan reconciles and can be accepted/)).toBe(ready);
  });

  it("does not offer sign-off without billing instructions", () => {
    renderDetail([portion({})], undefined, { special_billing_instructions: " " });
    expect(screen.getByRole("button", { name: /Accept & lock/ }).hasAttribute("disabled")).toBe(
      true,
    );
  });

  it("keeps a dirty plan tied to its original version across background refreshes", async () => {
    const client = renderDetail([portion({})]);
    fireEvent.change(screen.getByLabelText("Portion 1"), { target: { value: "Local edit" } });
    const split = [
      portion({ amount: 6000 }),
      portion({ id: "p-2", name: "Final", sort_order: 1, amount: 4000 }),
    ];
    client.setQueryData(crmQueryKeys.jobSheets.detail(jobSheet.id), {
      ...Route.useLoaderData(),
      jobSheet: { ...jobSheet, row_version: 1, number: "JS-2042" },
      portions: split,
    });
    await screen.findByText("JS-2042");
    expect(screen.getByDisplayValue("Local edit")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save billing plan" }));
    expect(updatePortionsMock).not.toHaveBeenCalled();
    expect(screen.getByText(/billing plan changed/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Discard billing changes" }));
    expect(screen.getByDisplayValue("Final")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Portion 1"), { target: { value: "New edit" } });
    updatePortionsMock.mockResolvedValue({ result: split, receipt: "saved" });
    fireEvent.click(screen.getByRole("button", { name: "Save billing plan" }));
    expect(updatePortionsMock).toHaveBeenCalledWith({
      data: {
        id: jobSheet.id,
        expectedVersion: 1,
        portions: [
          expect.objectContaining({ name: "New edit", amount: 6000 }),
          expect.objectContaining({ name: "Final", amount: 4000 }),
        ],
      },
    });
    await waitFor(() => expect(invalidateRouterMock).toHaveBeenCalled());
  });

  it("treats a cleared zero as incomplete until explicitly re-entered", () => {
    renderDetail([portion({ amount: 0 })]);
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save billing plan" }));
    expect(screen.getByText("Enter a billing amount before saving.")).toBeTruthy();
    expect(updatePortionsMock).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "0" } });
    expect(screen.queryByRole("button", { name: "Discard billing changes" })).toBeNull();
  });

  it("does not accept on the first click — it asks, naming the consequence", async () => {
    renderDetail([portion({})]);

    fireEvent.click(screen.getByRole("button", { name: /Accept & lock/ }));

    // The point of the dialog is that the write has not happened yet. A confirmation that
    // fires the mutation and then asks is decoration.
    expect(acceptJobSheetMock).not.toHaveBeenCalled();

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/Accept and lock JS-2041\?/)).toBeTruthy();

    // The rule: the description must name the consequence, not just re-ask the question.
    // "Accept and lock JS-2041?" alone tells a reader nothing about what lock means, and
    // this action has no undo anywhere in the product.
    const description = dialog.textContent ?? "";
    expect(description).toContain("stops being editable");
    expect(description).toMatch(/no unlock or reopen action/i);
    // The money at stake is stated, because the number is what the reader is signing off.
    expect(description).toContain("10,000");
  });

  it("accepts only after the confirming control is pressed", async () => {
    renderDetail([portion({})]);

    fireEvent.click(screen.getByRole("button", { name: /Accept & lock/ }));
    const dialog = await screen.findByRole("alertdialog");

    fireEvent.click(within(dialog).getByRole("button", { name: "Accept & lock" }));

    await waitFor(() => expect(acceptJobSheetMock).toHaveBeenCalledTimes(1));
    expect(acceptJobSheetMock).toHaveBeenCalledWith({ data: { id: "js-1", expectedVersion: 0 } });
  });

  it("cancelling leaves the job sheet untouched", async () => {
    renderDetail([portion({})]);

    fireEvent.click(screen.getByRole("button", { name: /Accept & lock/ }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(acceptJobSheetMock).not.toHaveBeenCalled();
  });

  it("saves accounting notes without confirming an invoice", async () => {
    updateXeroNotesMock.mockResolvedValue(portion({ xero_notes: "Awaiting PO", row_version: 1 }));
    renderDetail([portion({})]);
    fireEvent.change(screen.getByLabelText("Accounting notes"), {
      target: { value: "Awaiting PO" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save note" }));
    await waitFor(() => expect(updateXeroNotesMock).toHaveBeenCalledTimes(1));
    expect(updateXeroNotesMock).toHaveBeenCalledWith({
      data: {
        portionId: "p-1",
        notes: "Awaiting PO",
        expectedVersion: 0,
        idempotencyKey: expect.any(String),
      },
    });
    expect(confirmXeroEntryMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("records invoice evidence only after explicit confirmation", async () => {
    confirmXeroEntryMock.mockResolvedValue(
      portion({
        status: "entered_in_xero",
        xero_invoice_number: "INV-77",
        xero_invoice_date: "2026-09-27",
        row_version: 1,
      }),
    );
    renderDetail([portion({})]);
    fireEvent.change(screen.getByLabelText("Invoice number"), {
      target: { value: "INV-77" },
    });
    fireEvent.change(screen.getByLabelText("Invoice date"), {
      target: { value: "2026-09-27" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Record manual entry" }));
    expect(confirmXeroEntryMock).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toMatch(/does not contact Xero/i);
    fireEvent.click(within(dialog).getByRole("button", { name: "Record manual entry" }));
    await waitFor(() => expect(confirmXeroEntryMock).toHaveBeenCalledTimes(1));
    expect(confirmXeroEntryMock).toHaveBeenCalledWith({
      data: {
        portionId: "p-1",
        invoiceNumber: "INV-77",
        reference: "",
        invoiceDate: "2026-09-27",
        expectedVersion: 0,
        idempotencyKey: expect.any(String),
      },
    });
  });

  it("requires a reason and confirmation before reopening recorded evidence", async () => {
    correctXeroEntryMock.mockResolvedValue(portion({ status: "planned", row_version: 2 }));
    renderDetail([
      portion({
        status: "entered_in_xero",
        xero_invoice_number: "INV-77",
        xero_invoice_date: "2026-09-27",
        row_version: 1,
      }),
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Reopen after void" }));
    expect(correctXeroEntryMock).not.toHaveBeenCalled();
    expect(screen.getByText(/Enter a correction reason/i)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Correction or void reason"), {
      target: { value: "Voided in Xero" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Reopen after void" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toMatch(/does not void anything in Xero/i);
    expect(correctXeroEntryMock).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Reopen with reason" }));
    await waitFor(() => expect(correctXeroEntryMock).toHaveBeenCalledTimes(1));
    expect(correctXeroEntryMock).toHaveBeenCalledWith({
      data: {
        portionId: "p-1",
        expectedVersion: 1,
        idempotencyKey: expect.any(String),
        reason: "Voided in Xero",
        patch: { status: "planned" },
      },
    });
  });
});

describe("Xero-entered portions are commercially read-only, with the reason on screen", () => {
  it("disables amount, billing type and target date once the portion is in Xero", () => {
    renderDetail([portion({ status: "entered_in_xero", xero_invoice_number: "INV-77" })]);

    // The server silently discards edits to these three — `replaceJobSheetPortions` guards
    // them with `case when status = 'entered_in_xero'`. An enabled field here accepts
    // keystrokes, returns 200 and snaps back, and the reconciliation preview counts the
    // number the database will never hold.
    expect((screen.getByLabelText("Amount") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("Target invoice date") as HTMLInputElement).disabled).toBe(true);
    expect(
      screen.getByRole("combobox", { name: "Billing type for Deposit" }).hasAttribute("disabled"),
    ).toBe(true);

    // Disabled without a reason is its own defect: the reader sees a dead field and no
    // account of who settled it or where to change it.
    expect(
      screen.getByText(
        /Recorded invoice entries lock the amount, billing type and target invoice date here/i,
      ),
    ).toBeTruthy();
  });

  it("leaves the fields Xero does not own editable", () => {
    // The discriminating half. A blanket "disable the whole card" would pass the assertions
    // above while taking away the billing note and the portion name, which the server does
    // accept on an entered_in_xero portion.
    renderDetail([portion({ status: "entered_in_xero", xero_invoice_number: "INV-77" })]);

    expect((screen.getByLabelText(/^Portion 1/) as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByLabelText("Billing note") as HTMLTextAreaElement).disabled).toBe(false);
  });

  it("does not lock a portion that is merely planned", () => {
    // Without this the suite would still pass if every portion were locked unconditionally.
    renderDetail([portion({})]);

    expect((screen.getByLabelText("Amount") as HTMLInputElement).disabled).toBe(false);
    expect(
      screen.queryByText(
        /Recorded invoice entries lock the amount, billing type and target invoice date here/i,
      ),
    ).toBeNull();
  });

  it("refuses to remove a portion that carries Xero data, and says why", () => {
    renderDetail([portion({ status: "entered_in_xero", xero_invoice_number: "INV-77" })]);

    const remove = screen.getByRole("button", { name: /Remove portion/i });
    expect((remove as HTMLButtonElement).disabled).toBe(true);
    expect(
      screen.getByText(/has Xero details saved against it and cannot be removed/i),
    ).toBeTruthy();
  });
});

describe("billing controls follow effective sheet and portion capabilities", () => {
  it.each([false, undefined])(
    "fails closed for sheet edits when access is %s",
    (canUpdateHeader) => {
      renderDetail([portion({})], { canUpdateHeader, canUpdateInvoiceByPortion: {} });
      expect(screen.queryByRole("button", { name: "Add portion" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Remove portion" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Save billing plan" })).toBeNull();
      expect((screen.getByLabelText("Amount") as HTMLInputElement).disabled).toBe(true);
      expect((screen.getByLabelText("Billing note") as HTMLTextAreaElement).disabled).toBe(true);
      expect((screen.getByLabelText("Invoice number") as HTMLInputElement).disabled).toBe(true);
      expect(
        (screen.getByRole("button", { name: "Record manual entry" }) as HTMLButtonElement).disabled,
      ).toBe(true);
    },
  );
  it("keeps a portion-scoped invoice deny separate from allowed sheet planning", () => {
    renderDetail([portion({})], {
      canUpdateHeader: true,
      canUpdateInvoiceByPortion: { "p-1": false },
    });
    expect((screen.getByLabelText("Amount") as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByLabelText("Accounting notes") as HTMLTextAreaElement).disabled).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Record manual entry" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
  it("allows a scoped invoice grant while sheet planning remains denied", () => {
    renderDetail([portion({})], {
      canUpdateHeader: false,
      canUpdateInvoiceByPortion: { "p-1": true },
    });
    expect((screen.getByLabelText("Amount") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("Accounting notes") as HTMLTextAreaElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Accounting notes"), {
      target: { value: "Synthetic note" },
    });
    expect((screen.getByRole("button", { name: "Save note" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });
});

const savedBulkCommit = {
  kind: "pending_commit",
  operationId: "owned-operation",
  previewToken: "original-preview",
  idempotencyKey: "original-key",
};
const ownedBulkReceipt = {
  operationId: "owned-operation",
  state: "paused" as const,
  processed: 1,
  total: 2,
  remainingIds: ["pending-item"],
  results: [{ id: "succeeded-item", status: "succeeded" as const, retryable: false }],
};

describe("Job Sheet invoice date durable bulk receipt recovery", () => {
  it.each([
    { status: "accepted" as const, locked_at: null },
    { status: "accounting_review" as const, locked_at: "2026-10-01T00:00:00Z" },
  ])(
    "keeps owned results readable but removes new date selection when commercially locked: %j",
    async (locked) => {
      sessionStorage.setItem("clientops:bulk:job-sheet-portions:js-1", "owned-operation");
      getBulkResultMock.mockResolvedValue({
        ...ownedBulkReceipt,
        state: "completed",
        processed: 2,
        results: [
          ...ownedBulkReceipt.results,
          { id: "pending-item", status: "stale", retryable: false },
        ],
      });
      renderDetail([portion({})], { canUpdateHeader: true, canUpdateInvoiceByPortion: {} }, locked);
      await screen.findByText(/2 of 2 processed/);
      expect(screen.queryByRole("checkbox", { name: /for bulk date change/ })).toBeNull();
      expect(screen.queryByRole("button", { name: "Set invoice date" })).toBeNull();
      expect(screen.getByRole("button", { name: "Download failures" })).toBeTruthy();
      expect(previewBulkMock).not.toHaveBeenCalled();
      expect(commitBulkMock).not.toHaveBeenCalled();
    },
  );
  it("keeps and retries the original receipt with no selected rows, then resumes the exact saved commit key", async () => {
    const saved = JSON.stringify(savedBulkCommit);
    sessionStorage.setItem("clientops:bulk:job-sheet-portions:js-1", saved);
    getBulkResultMock
      .mockRejectedValueOnce(new TypeError("Network unavailable"))
      .mockResolvedValue(ownedBulkReceipt);
    commitBulkMock.mockResolvedValue({
      ...ownedBulkReceipt,
      state: "completed",
      processed: 2,
      results: [
        ...ownedBulkReceipt.results,
        { id: "pending-item", status: "forbidden", retryable: false },
      ],
    });
    renderDetail([portion({})], { canUpdateHeader: false, canUpdateInvoiceByPortion: {} });
    const retry = await screen.findByRole("button", { name: "Retry loading result" });
    expect(sessionStorage.getItem("clientops:bulk:job-sheet-portions:js-1")).toBe(saved);
    expect(commitBulkMock).not.toHaveBeenCalled();
    expect(previewBulkMock).not.toHaveBeenCalled();
    fireEvent.click(retry);
    fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
    await waitFor(() =>
      expect(commitBulkMock).toHaveBeenCalledWith({
        data: { previewToken: "original-preview", idempotencyKey: "original-key" },
      }),
    );
    expect(resumeBulkMock).not.toHaveBeenCalled();
    expect(previewBulkMock).not.toHaveBeenCalled();
    await screen.findByText(/2 of 2 processed; 1 succeeded; 1 need review/);
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
    expect(screen.getByRole("button", { name: "Download failures" })).toBeTruthy();
    expect(sessionStorage.getItem("clientops:bulk:job-sheet-portions:js-1")).toBe(
      "owned-operation",
    );
  });
  it("keeps an owned receipt readable when no row can be changed and can dismiss it without a command", async () => {
    sessionStorage.setItem(
      "clientops:bulk:job-sheet-portions:js-1",
      JSON.stringify(savedBulkCommit),
    );
    getBulkResultMock.mockResolvedValue({ ...ownedBulkReceipt, state: "completed", processed: 2 });
    renderDetail([portion({})], { canUpdateHeader: false, canUpdateInvoiceByPortion: {} });
    await screen.findByText(/2 of 2 processed/);
    fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
    expect(sessionStorage.getItem("clientops:bulk:job-sheet-portions:js-1")).toBeNull();
    expect(commitBulkMock).not.toHaveBeenCalled();
    expect(previewBulkMock).not.toHaveBeenCalled();
  });
  it("discards an inaccessible receipt without exposing its details or offering a write", async () => {
    sessionStorage.setItem("clientops:bulk:job-sheet-portions:js-1", "another-actor-operation");
    getBulkResultMock.mockRejectedValue(new Error("Bulk operation owner access denied"));
    renderDetail([portion({})], { canUpdateHeader: false, canUpdateInvoiceByPortion: {} });
    await waitFor(() =>
      expect(sessionStorage.getItem("clientops:bulk:job-sheet-portions:js-1")).toBeNull(),
    );
    expect(screen.queryByRole("button", { name: "Retry loading result" })).toBeNull();
    expect(document.body.textContent).not.toContain("another-actor-operation");
    expect(commitBulkMock).not.toHaveBeenCalled();
    expect(previewBulkMock).not.toHaveBeenCalled();
  });
});
