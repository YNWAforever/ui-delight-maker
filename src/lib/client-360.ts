import { z } from "zod";

const reference = z.string().regex(/^[0-9a-f]{24}$/);
export const client360Input = z.strictObject({
  query: z
    .string()
    .trim()
    .min(2)
    .max(120)
    .optional()
    .describe("Visible company or lead name. Ask which record when more than one matches."),
  reference: reference.optional().describe("Selection returned by get_client_360."),
  briefing_reference: reference
    .optional()
    .describe("Reference from a fresh personal daily briefing. Rechecks the item."),
  quote_number: z
    .string()
    .trim()
    .min(2)
    .max(90)
    .optional()
    .describe("An exact quote number instead of a company name."),
  page: z.int().min(1).max(10000).default(1),
});
export type ClientSelection = z.input<typeof client360Input>;
export type Kind = "account" | "client" | "lead";
export type Subject = {
  lead_id?: string | null;
  client_id?: string | null;
  account_id?: string | null;
};
export type ClientChoice = {
  name: string;
  scope: "account" | "client" | "lead_only";
  reference: string;
  date: string;
};
export type ClientFact = { source: string; date: string; detail: string };
export type ClientBrief = {
  status: "brief";
  read_only: true;
  as_of: string;
  timezone: string;
  stage: string;
  interactions: ClientFact[];
  commitments: ClientFact[];
  opportunities: (ClientFact & { stage: string })[];
  quotes: ClientFact[];
  campaigns: ClientFact[];
  job_sheets: ClientFact[];
  renewals: ClientFact[];
  suggested_question: string;
  guidance: string;
} & ClientChoice;
export type ClientResult =
  | ClientBrief
  | {
      status: "choose";
      read_only: true;
      choices: ClientChoice[];
      page: number;
      more: boolean;
      next_action: string;
    }
  | { status: "unavailable"; read_only: true; next_action: string };
