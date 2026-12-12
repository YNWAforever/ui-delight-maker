import { z } from "zod";
export const runnable = ["health", "quality", "approvals"] as const;
export const checkRole = z.enum(runnable);
export type CheckRole = z.infer<typeof checkRole>;
export const nativeRoles = [
  {
    key: "health",
    name: "System Health Monitor",
    team: "System maintenance",
    purpose: "Find paused imports and stalled jobs. Check the last receipt before recovery.",
    owner: "Operations",
    minutes: 15,
  },
  {
    key: "quality",
    name: "Data Quality Manager",
    team: "Business operations",
    purpose: "Identify repeated registrations and conflicting attendance evidence.",
    owner: "Campaign owner",
    minutes: 1440,
  },
  {
    key: "approvals",
    name: "Approval Coordinator",
    team: "Business operations",
    purpose: "Find quotes without a reviewer, overdue reviews and changes requested.",
    owner: "Sales manager",
    minutes: 15,
  },
  {
    key: "lead",
    name: "Lead Intelligence",
    team: "Sales & clients",
    purpose: "Identify missing qualification details and suggest questions.",
    owner: "Sales",
  },
  {
    key: "relationships",
    name: "Client Relationship",
    team: "Sales & clients",
    purpose: "Summarize account history and open commitments before meetings.",
    owner: "Account owner",
  },
  {
    key: "campaign",
    name: "Campaign Manager",
    team: "Sales & clients",
    purpose: "Prepare email and WhatsApp drafts and separate webinar audiences.",
    owner: "Marketing",
  },
  {
    key: "followup",
    name: "Sales Follow-up",
    team: "Sales & clients",
    purpose: "Prioritize enquiries and retrieve approved replies for copying.",
    owner: "Sales",
  },
  {
    key: "quote",
    name: "Proposal & Quotation",
    team: "Sales & clients",
    purpose: "Map deliverables to rates and identify budget gaps.",
    owner: "Sales",
  },
  {
    key: "renewal",
    name: "Revenue & Renewal",
    team: "Sales & clients",
    purpose: "Identify renewal dates, changes in engagement and stalled deals.",
    owner: "Account owner",
  },
  {
    key: "handoff",
    name: "Job Sheet Assistant",
    team: "Business operations",
    purpose: "Check acceptance, PO details, billing portions and dates.",
    owner: "Accounting",
  },
  {
    key: "audit",
    name: "AI Quality Auditor",
    team: "System maintenance",
    purpose: "Check evidence, corrections and usage across model runs.",
    owner: "AI Ops",
  },
  {
    key: "maintenance",
    name: "Technical Maintenance",
    team: "System maintenance",
    purpose: "Prepare redacted incident reports for developer investigation.",
    owner: "Engineering",
  },
] as const;
export const rules = {
  renewal_90: {
    title: "Renewal within 90 days",
    next: "Confirm the renewal owner and arrange a scope review.",
    area: "clients",
  },
  renewal_60: {
    title: "Renewal within 60 days",
    next: "Review scope and confirm the client’s decision timeline.",
    area: "clients",
  },
  renewal_30: {
    title: "Renewal within 30 days",
    next: "Check the renewal proposal and outstanding decisions.",
    area: "clients",
  },
  renewal_overdue: {
    title: "Renewal date passed",
    next: "Confirm the current contract status before follow-up.",
    area: "clients",
  },
  inactive_touch: {
    title: "No contact for 30 days",
    next: "Review the last touchpoint and plan a follow-up.",
    area: "clients",
  },
  paused_import: {
    title: "Import paused",
    next: "Review the import receipt before continuing.",
    area: "campaigns",
  },
  stalled: {
    title: "Legacy run needs investigation",
    next: "Inspect the last attempt. Do not replay it.",
    area: "agents",
  },
  report_issue: {
    title: "Unresolved report conflict",
    next: "Review the source file and corrected attendance evidence.",
    area: "campaigns",
  },
  repeated_join: {
    title: "Repeated participant",
    next: "Check the skipped join in the session import.",
    area: "campaigns",
  },
  shared_address: {
    title: "Possible duplicate registration",
    next: "Verify whether the shared address is expected.",
    area: "campaigns",
  },
  no_manager: {
    title: "No eligible manager assigned",
    next: "Ask an administrator to check the reporting line before submission.",
    area: "quotes",
  },
  overdue: {
    title: "Approval overdue",
    next: "Open the review. The four-hour window has passed.",
    area: "approvals",
  },
  changes: {
    title: "Changes requested",
    next: "Review the feedback before preparing a revision.",
    area: "approvals",
  },
  missing_owner: {
    title: "Owner assignment needed",
    next: "Check the routing for unassigned work.",
    area: "settings",
  },
} as const;
export type Rule = keyof typeof rules;
export function nativeOpsEnabled(env: Record<string, string | undefined>) {
  return (
    env.CLIENTOPS_NATIVE_OPS === "true" &&
    env.APP_BASE_URL === "https://clientops-uat-20260930.vercel.app"
  );
}
export const cadence = (role: CheckRole) => (role === "quality" ? 1440 : 15);
