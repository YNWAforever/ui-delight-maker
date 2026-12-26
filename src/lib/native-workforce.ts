import { z } from "zod";
export const assistantType = z.enum(["campaign", "handoff"]);
export type AssistantType = z.infer<typeof assistantType>;
export const assistantInput = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list"), kind: assistantType }),
  z.strictObject({
    action: z.literal("campaign"),
    campaignId: z.uuid(),
    sessionId: z.uuid().optional(),
  }),
  z.strictObject({ action: z.literal("handoff"), quoteId: z.uuid() }),
]);
export type Choice = {
  id: string;
  name: string;
  sessionId?: string;
  sessionTitle?: string;
  localDate?: string;
  detail: string;
};
export type CampaignStep = {
  purpose: "outreach" | "invitation" | "logistics" | "thanks" | "recording";
  title: string;
  timing: string;
  subject: string;
  body: string;
  message: string;
  email: number;
  whatsapp: number;
  excluded: number;
};
export type CampaignPlan = {
  kind: "campaign";
  name: string;
  href: string;
  session: string | null;
  timing: string | null;
  note: string;
  steps: CampaignStep[];
};
export type Check = {
  code:
    | "reviewer"
    | "issued_version"
    | "acceptance_evidence"
    | "po"
    | "accounting_owner"
    | "instructions"
    | "allocation"
    | "invoice_dates";
  label: string;
  ok: boolean;
  detail: string;
};
export type HandoffPlan = {
  kind: "handoff";
  quoteStatus: string;
  sheetStatus: string | null;
  sheetStage:
    | "unverified"
    | "cancelled"
    | "accounting_review"
    | "ready_for_accounting"
    | "accounting_accepted"
    | "reconciliation_required";
  title: string;
  number: string;
  next: string;
  href: string;
  checks: Check[];
  sheet: string | null;
  send_url?: string;
  outcome_url?: string;
  accounting_url?: string;
  send_receipt?: string;
  follow_up_task?: string;
  follow_up_due?: string;
  client_outcome?: string;
  client_outcome_receipt?: string;
  issued_pdf_url?: string;
  revision_url?: string;
  revision_receipt?: string;
  replacement_reference?: string;
  replacement_status?: string;
  revision_delta?: {
    currency: string;
    baseline_total: number;
    proposed_total: number;
    change: number;
    percent_change: number | null;
  };
  approval_request_receipt?: string;
};
