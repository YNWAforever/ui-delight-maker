import type { JobSheetStatus } from "@/lib/types";

/*
 * Kept apart from `job-sheet-editor.ts` because `/job-sheets` validates its `status` search
 * param against these values, and route search validation runs in the entry chunk every page
 * loads. `job-sheet-editor.ts` re-exports them.
 */

/**
 * Job-sheet status labels.
 *
 * They live here rather than inside `JobSheetStatusBadge` because the queue's status filter
 * needs the same words as the badge, and a second copy in the route file is how a filter
 * option and the badge beside it end up disagreeing. `src/lib/status-labels.ts` owns the
 * seven decided domains and job sheets is not one of them; adding an eighth there would
 * change `KNOWN_STATUS_VALUES`, which a test enumerates.
 */
export const JOB_SHEET_STATUS_LABELS: Record<JobSheetStatus, string> = {
  draft: "Draft",
  accounting_review: "Accounting review",
  accepted: "Accepted",
  change_required: "Change required",
  cancelled: "Cancelled",
};

export const JOB_SHEET_STATUS_VALUES = Object.keys(JOB_SHEET_STATUS_LABELS) as JobSheetStatus[];

export function getJobSheetStatusLabel(status: string | null | undefined): string {
  if (!status) return "Unknown";
  const labels: Record<string, string | undefined> = JOB_SHEET_STATUS_LABELS;
  return labels[status] ?? status.replace(/_/g, " ");
}
