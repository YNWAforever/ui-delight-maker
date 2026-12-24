import { z } from "zod";

// An operator grants the existing UAT reviewer access to individual private drafts.
// The caller can select a draft but cannot supply a reviewer.
const assignments = z.array(z.uuid()).max(50);

export function privateQuotationAssignedReviewer(draftId: string | undefined) {
  const reviewer = process.env.CLIENTOPS_QUOTATION_REVIEWER;
  const value = process.env.CLIENTOPS_PRIVATE_QUOTATION_REVIEWER_DRAFTS;
  if (!draftId || !reviewer || !value) return null;
  const parsed = assignments.safeParse(value.split(",").map((id) => id.trim()));
  return parsed.success && parsed.data.includes(draftId) ? reviewer : null;
}
