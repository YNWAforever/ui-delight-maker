import { describe, expect, it } from "vitest";
import { canAcceptJobSheet } from "@/lib/quote-to-cash";
import { billingChecks } from "@/server/native-ops/handoff.server";

const sheet = {
  id: "test-job",
  number: "JS-TEST",
  accepted_quote_version_id: "v1",
  status: "accounting_review",
  owner_active: true,
  instructions: true,
  po_number: "P1",
  no_po_reason: null,
  total_amount: 100,
  currency: "HKD",
};

function line(
  amount: number,
  status = "planned",
  currency = "HKD",
  target_invoice_date: string | null = "2026-12-01",
) {
  return { amount, status, currency, target_invoice_date };
}

describe("Commercial readiness across Finance and Sales", () => {
  it.each([
    { name: "valid plan", portions: [line(100)], expected: true },
    {
      name: "balanced with cancellation history",
      portions: [line(100), line(40, "cancelled")],
      expected: true,
    },
    { name: "missing date", portions: [line(100, "planned", "HKD", null)], expected: false },
    { name: "bad allocation", portions: [line(60), line(40, "cancelled")], expected: false },
    { name: "currency mismatch", portions: [line(100, "planned", "USD")], expected: false },
    { name: "blank currency", portions: [line(100, "planned", "")], expected: false },
    {
      name: "invalid date",
      portions: [line(100, "planned", "HKD", "2026-02-29")],
      expected: false,
    },
    { name: "zero active amount", portions: [line(100), line(0)], expected: false },
    { name: "offsetting credit", portions: [line(120), line(-20)], expected: false },
    { name: "no active portion", portions: [line(100, "cancelled")], expected: false },
    {
      name: "only active rows need currency and dates",
      portions: [line(100, "entered_in_xero"), line(40, "cancelled", "USD", null)],
      expected: true,
    },
  ])("$name", ({ portions, expected }) => {
    const lockHelper = canAcceptJobSheet({
      totalAmount: sheet.total_amount,
      currency: sheet.currency,
      portions,
      requirePoNumber: false,
      requirePoOrReason: true,
      poNumber: sheet.po_number,
    }).ok;
    const salesReady = billingChecks(sheet, portions).every((check) => check.ok);
    expect({ lockHelper, salesReady }).toEqual({ lockHelper: expected, salesReady: expected });
  });
});
