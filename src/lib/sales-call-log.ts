import { z } from "zod";
import { nativeCutover } from "./native-cutover";
import { DateOnlySchema } from "./operations/input-schemas";

export const SALES_CALL_OUTCOMES = [
  "connected",
  "no_answer",
  "voicemail",
  "follow_up",
  "not_interested",
] as const;

export const SALES_CALL_OUTCOME_LABELS: Record<(typeof SALES_CALL_OUTCOMES)[number], string> = {
  connected: "Connected",
  no_answer: "No answer",
  voicemail: "Voicemail",
  follow_up: "Follow-up requested",
  not_interested: "Not interested",
};

export const salesCallFacts = z.strictObject({
  outcome: z.enum(SALES_CALL_OUTCOMES),
  summary: z.string().trim().min(1).max(1200),
  occurred_at: z.iso.datetime({ offset: true }),
  next_task_title: z.string().trim().min(1).max(255),
  next_due_date: DateOnlySchema,
});

export const salesCallInput = salesCallFacts.extend({
  action_reference: z
    .string()
    .regex(/^[a-f0-9]{24}$/)
    .optional()
    .describe(
      "Opaque reference of an eligible stale-lead, expiring-quote or renewal action. Omit for an explicit general note.",
    ),
});

export type SalesCallInput = z.infer<typeof salesCallInput>;
export type SalesCallTargetKind = "lead" | "engagement" | "quote" | "general";

export function salesCallLogEnabled(env: Record<string, string | undefined> = process.env) {
  return (
    nativeCutover(env) &&
    env.CLIENTOPS_SALES_ACTIONS === "true" &&
    env.CLIENTOPS_SALES_CALL_LOG === "true"
  );
}

export function salesStaleDays(env: Record<string, string | undefined> = process.env) {
  const raw = env.CLIENTOPS_SALES_STALE_DAYS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return 7;
  const days = Number(raw);
  return days >= 1 && days <= 90 ? days : 7;
}

export function salesCalendarDayDifference(from: string, to: string) {
  return Math.round((Date.parse(from + "T00:00:00Z") - Date.parse(to + "T00:00:00Z")) / 86_400_000);
}

export function salesCalendarDateAfter(day: string, days: number) {
  const date = new Date(day + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
