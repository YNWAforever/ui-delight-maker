import { expect, it } from "vitest";
import { campaignCopy } from "../campaign.server";
import { billingChecks } from "../handoff.server";
import { assistantInput } from "@/lib/native-workforce";
it("distinguishes launch, invitations, reminders and confirmed attendance follow-up", () => {
  const get = (phase: "upcoming" | "outreach" | "followup") =>
    campaignCopy("Launch\nBcc: sample", "1 Jan, 15:00 Asia/Singapore", phase);
  expect(get("upcoming").map((s) => s.purpose)).toEqual(["invitation", "logistics"]);
  expect(get("outreach").map((s) => s.purpose)).toEqual(["outreach"]);
  expect(get("followup").map((s) => s.purpose)).toEqual(["thanks", "recording"]);
  expect(get("upcoming")[0].subject).not.toMatch(/[\r\n]/);
  expect(get("upcoming")[1].message).toContain("[joining link]");
  expect(get("followup")[1].message).toContain("[approved recording link]");
  expect(
    assistantInput.safeParse({ action: "list", kind: "campaign", owner: "other" }).success,
  ).toBe(false);
});
it("blocks missing invoice dates, inactive owners, cancelled portions and mixed currencies", () => {
  const sheet = {
    id: "s",
    number: "1",
    status: "accounting_review",
    accepted_quote_version_id: "v",
    currency: "HKD",
    total_amount: 200,
    po_number: null,
    no_po_reason: "Confirmed exception",
    owner_active: false,
    instructions: true,
  };
  const part = { amount: 200, currency: "HKD", status: "planned", target_invoice_date: null };
  const incomplete = (changes: Partial<typeof part>) =>
    billingChecks(sheet, [{ ...part, ...changes }])
      .filter((c) => !c.ok)
      .map((c) => c.label);
  expect(incomplete({})).toEqual(["Accounting owner", "Invoice dates"]);
  expect(incomplete({ currency: "USD" })).toContain("Billing allocation");
  expect(incomplete({ status: "cancelled" })).toContain("Billing allocation");
  expect(
    billingChecks(sheet, [part, { ...part, status: "cancelled", amount: 20 }]).find(
      (c) => c.label === "Billing allocation",
    )?.ok,
  ).toBe(false);
  expect(incomplete({ amount: 199.99 })).toContain("Billing allocation");
});
