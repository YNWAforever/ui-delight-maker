import { z } from "zod";

const reference = z.string().regex(/^[a-f0-9]{24}$/);
export const callbackInput = z.strictObject({
  campaign_name: z
    .string()
    .trim()
    .min(2)
    .max(160)
    .optional()
    .describe("Part of a visible webinar campaign name. Omit to list your requests."),
  briefing_reference: reference
    .optional()
    .describe("Current consultation group from get_daily_sales_briefing."),
  client_reference: reference.optional().describe("Verified brief reference from get_client_360."),
  reference: reference
    .optional()
    .describe("One request selected from choices. Always use the latest returned reference."),
  due_date: z.iso
    .date()
    .optional()
    .describe("Only with reference. Date chosen by the salesperson in YYYY-MM-DD format."),
  page: z.int().min(1).max(10000).default(1),
});
export type CallbackInput = z.input<typeof callbackInput>;
export type CallbackChoice = {
  reference: string;
  code: string;
  campaign: string;
  session: string;
  session_date: string;
};
type Summary = {
  read_only: true;
  saved: false;
  sent: false;
  scheduled: false;
  as_of: string;
  local_date: string;
  timezone: string;
  next_action: string;
};
export type CallbackResult = Summary &
  (
    | { status: "unavailable" }
    | { status: "choose"; choices: CallbackChoice[]; page: number; more: boolean }
    | { status: "needs_date"; request: CallbackChoice; owner: "You" }
    | {
        status: "preview";
        request: CallbackChoice;
        owner: "You";
        due_date: string;
        title: string;
        priority: "medium";
      }
  );
