import type { SalesActionStage, SalesActionAmount } from "./sales-actions";
import { z } from "zod";
import { guideMoves } from "./sales-guide";
import type { GuidedApprovalSummary } from "@/server/commands/guided-quote-approval.server";

const page = z.int().min(1).max(10000);
const briefingPagination = {
  page: page.default(1),
  reference: z
    .string()
    .regex(/^[a-f0-9]{24}$/)
    .optional(),
};

export const briefingInput = z.strictObject({
  view: z
    .literal("deals")
    .optional()
    .describe("Only campaign scopes, quotations, their reviews and handoffs."),
  ...briefingPagination,
});

export const salesActionBriefingInput = z.strictObject({
  view: z.literal("actions"),
  ...briefingPagination,
  page: briefingPagination.page.describe(
    "Queue page. With reference, the recheck returns page one.",
  ),
});
export type SalesActionBriefingRequest = z.input<typeof salesActionBriefingInput>;

const guideFields = {
  move: z.enum(guideMoves).optional().describe("Guide only. Omit for a fresh start."),
  continuation: z
    .string()
    .optional()
    .describe("Private progress from the last complete guide turn. Omit for start."),
  position: z
    .int()
    .min(1)
    .max(3)
    .optional()
    .describe(
      "Required only for select. After advance, use only a number chosen from a fresh move=refresh list. Otherwise use the item's original number on the last numbered list. Never copy focus.",
    ),
};

export const salesGuideInput = z
  .strictObject({
    view: z.literal("guide"),
    ...guideFields,
    move: guideFields.move.default("start"),
  })
  .refine(({ move, position }) => (move === "select") === (position !== undefined), {
    message: "Select requires a position. Omit it for all other moves.",
  })
  .refine(({ move, continuation }) => move !== "start" || continuation === undefined, {
    message: "Omit continuation for a fresh start.",
  });
export type SalesGuideRequest = z.input<typeof salesGuideInput>;

// The registry requires a strict object. Leave defaults and cross-field checks to each view.
export const salesEnabledBriefingInput = briefingInput.extend({
  view: z
    .enum(["deals", "actions", "guide"])
    .optional()
    .describe(
      "Use guide for priorities, actions for the detailed queue and rechecks, or deals for commercial detail.",
    ),
  page: page.optional(),
  ...guideFields,
});

export type Signal = {
  /** Internal evidence for the action catalogue only. */
  sales_action?: {
    family?: string;
    project_id?: string;
    stage: SalesActionStage;
    amount?: SalesActionAmount;
    work?: {
      source:
        | "quote"
        | "private_quotation"
        | "engagement"
        | "task"
        | "callback"
        | "lead"
        | "campaign";
      id: string;
    };
  };
  /** Recorded action timestamp when created is only the legacy briefing sort key. */
  action_evidence_at?: string;
  /** Calendar day of the latest qualifying contact, when the reader can establish it. */
  last_contact_at?: string;
  key: string;
  priority: 1 | 2 | 3 | 4;
  created: string;
  due: string | null;
  group: "my_actions" | "waiting_on_others";
  kind:
    | "task"
    | "renewal"
    | "inactivity"
    | "review"
    | "quote"
    | "proposal"
    | "handoff"
    | "reply"
    | "consultation"
    | "lead";
  label: string;
  reason: string;
  next: string;
  owner: string;
  action_url?: string;
  manager_url?: string;
  conversion_url?: string;
  pdf_url?: string;
  pdf_receipt?: string;
  issue_url?: string;
  issue_receipt?: string;
  issue_receipt_url?: string;
  issued_version?: number;
  issued_pdf_url?: string;
  seeded_approval?: boolean;
  send_url?: string;
  outcome_url?: string;
  accounting_url?: string;
  send_receipt?: string;
  follow_up_task?: string;
  follow_up_due?: string;
  client_outcome?: string;
  client_outcome_receipt?: string;
  revision_url?: string;
  revision_receipt?: string;
  replacement_reference?: string;
  replacement_status?: "draft" | "pending_review" | "rejected" | "approved_unissued";
  revision_delta?: {
    currency: string;
    baseline_total: number;
    proposed_total: number;
    change: number;
    percent_change: number | null;
  };
  approval_request_receipt?: string;
  approval_review_url?: string;
  approval_review_expires_at?: string;
  proposal_promotion_url?: string;
  proposal_promotion_expires_at?: string;
  approval_summary?: GuidedApprovalSummary;
  approval_id?: string;
  reviewer_name?: string;
  conversion_receipt?: string;
  decision_receipt?: string;
  reviewer_notes?: string;
  decision?: "approved" | "rejected";
  reply_run_id?: string;
  /** Internal only. Public briefings expose the ability to recheck, never the underlying subject ID. */
  subject?: import("./client-360").Subject;
};
export function localDay(time: string | Date, zone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(time));
  return ["year", "month", "day"]
    .map((name) => parts.find((p) => p.type === name)!.value)
    .join("-");
}
export function briefingDay(now: string, profileZone: string | null) {
  let zone = profileZone || "Asia/Singapore",
    date: string;
  try {
    date = localDay(now, zone);
  } catch {
    zone = "Asia/Singapore";
    date = localDay(now, zone);
  }
  const previous = new Date(date + "T00:00:00Z");
  do {
    previous.setUTCDate(previous.getUTCDate() - 1);
  } while ([0, 6].includes(previous.getUTCDay()));
  return { date, zone, since: previous.toISOString().slice(0, 10) };
}
export type BriefingDay = ReturnType<typeof briefingDay> & { now: string };
export function rankBriefing(input: Signal[]) {
  const seen = new Set<string>();
  return [...input]
    .sort(
      (a, b) =>
        a.priority - b.priority ||
        (a.due ?? "9999-12-31").localeCompare(b.due ?? "9999-12-31") ||
        Date.parse(a.created) - Date.parse(b.created) ||
        a.key.localeCompare(b.key),
    )
    .filter((row) => {
      if (seen.has(row.key)) return false;
      seen.add(row.key);
      return true;
    });
}

/** Keep the legacy response shape even when a reader supplies action evidence. */
export function serializeBriefingSignal(signal: Signal, reference: string) {
  const {
    key: _key,
    created: _created,
    subject,
    sales_action: _action,
    action_evidence_at: _evidenceAt,
    ...item
  } = signal;
  return { ...item, has_client: !!subject, reference };
}
