import { z } from "zod";

export const outcomeInput = z
  .strictObject({
    outcome: z.enum([
      "no_answer",
      "call_later",
      "interested",
      "not_interested",
      "wrong_contact",
      "stop_contact",
    ]),
    summary: z.string().trim().min(1).max(1200),
    need: z.string().trim().min(1).max(500).optional(),
    budget: z
      .string()
      .regex(/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/)
      .optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    next_step: z.string().trim().min(1).max(300).optional(),
    next_date: z.iso.date().optional(),
    channel: z.enum(["email", "whatsapp"]).optional(),
  })
  .refine(
    ({ outcome, next_date, budget, currency, channel }) =>
      Boolean(budget) === Boolean(currency) &&
      (!channel || outcome === "stop_contact") &&
      (outcome === "no_answer" || outcome === "call_later"
        ? Boolean(next_date)
        : outcome === "interested" || !next_date),
    "Check the outcome, date, contact channel and budget",
  );

export type OutcomeInput = z.infer<typeof outcomeInput>;

export function outcomeEffect(input: OutcomeInput, today: string) {
  if (input.next_date) {
    if (input.next_date < today) throw new Error("Choose today or a future callback date");
    return { status: "in_progress", member: "in_progress", due: input.next_date } as const;
  }
  return {
    status: "done",
    member: input.outcome === "interested" ? "completed" : "dismissed",
    due: null,
  } as const;
}
