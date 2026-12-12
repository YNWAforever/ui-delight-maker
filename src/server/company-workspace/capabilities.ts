import type { Capability } from "@/lib/admin/types";
import type { CompanyWorkspaceSection } from "./types";
// The company workspace and Client 360 share these section-level permissions.
export const companySectionCapabilities = {
  commercial: ["accounts.view", "leads.view", "quotes.view", "engagements.view"],
  delivery_finance: ["accounts.view", "tasks.view", "job_sheets.view"],
  activity: ["accounts.view", "engagements.view"],
  intelligence: ["accounts.view"],
} as const satisfies Record<CompanyWorkspaceSection, readonly Capability[]>;
