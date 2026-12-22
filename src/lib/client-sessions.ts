import { z } from "zod";
import type { JsonValue } from "@/lib/types";

export const clientSessionMoves = [
  "find",
  "select",
  "more",
  "back",
  "skip",
  "refresh",
  "recheck",
  "verify",
] as const;
export type ClientSessionMove = (typeof clientSessionMoves)[number];
export type ClientSessionKind =
  | "account"
  | "client"
  | "lead"
  | "lead_draft"
  | "brief"
  | "campaign"
  | "callback"
  | "opportunity"
  | "quotation"
  | "renewal"
  | "task"
  | "job";
const hints = [
  "lead",
  "brief",
  "campaign",
  "callback",
  "opportunity",
  "quotation",
  "renewal",
  "job",
] as const;
export type ClientSessionHint = (typeof hints)[number];
export const clientSessionTokenLimit = 16_384;

const name = z.string().trim().min(2).max(160);
const requestFields = {
  selector: name.optional(),
  named_client: name.optional(),
  hint: z.enum(hints).optional(),
  continuation: z.string().min(1).max(clientSessionTokenLimit).optional(),
  position: z.int().min(1).max(3).optional(),
  expected_review_id: z.uuid().optional(),
  expected_version: z.int().positive().optional(),
  receipt: z.uuid().optional(),
};

export const clientSessionInput = z
  .strictObject({
    move: z.enum(clientSessionMoves).default("find"),
    ...requestFields,
  })
  .superRefine((input, ctx) => {
    const { move } = input;
    const required = move === "find" ? ["selector"] : ["continuation"];
    const allowed = new Set(required);
    if (move === "find") {
      allowed.add("named_client");
      allowed.add("hint");
    } else if (move === "select") {
      required.push("position");
      allowed.add("position");
    } else if (move === "verify") {
      allowed.add("expected_review_id");
      allowed.add("expected_version");
      allowed.add("receipt");
      if (!input.expected_review_id && !input.expected_version) {
        ctx.addIssue({
          code: "custom",
          message: "Verification requires an expected review or version.",
        });
      }
    }
    for (const field of Object.keys(requestFields) as (keyof typeof requestFields)[]) {
      if (required.includes(field) && input[field] === undefined) {
        ctx.addIssue({ code: "custom", path: [field], message: "Required for this move." });
      } else if (!allowed.has(field) && Object.hasOwn(input, field)) {
        ctx.addIssue({ code: "custom", path: [field], message: "Unexpected for this move." });
      }
    }
  });

export type ClientSessionToolName =
  | "prepare_lead_draft"
  | "prepare_campaign_brief"
  | "prepare_campaign_messages"
  | "preview_consultation_callback"
  | "prepare_callback_outcome"
  | "prepare_consultation_conversion"
  | "prepare_consultation_scope"
  | "prepare_consultation_scope_revision"
  | "prepare_consultation_quote"
  | "prepare_proposal_alternatives"
  | "prepare_proposal_option_promotion"
  | "prepare_renewal_draft"
  | "prepare_quotation_draft";

export type ClientSessionRequest = z.input<typeof clientSessionInput>;
export type ClientSessionWork = {
  reference: string;
  kind: ClientSessionKind;
  title: string;
  stage: string;
  next_owner: string;
  date: string | null;
};
export type ClientSessionChoice = Omit<ClientSessionWork, "next_owner">;
export type ClientSessionAction =
  | ClientSessionToolName
  | "quotation_submission"
  | "quotation_decision"
  | "quotation_pdf"
  | "quotation_issue"
  | "manual_send"
  | "client_outcome"
  | "quotation_revision"
  | "accounting_handoff"
  | "callback_task"
  | "consultation_conversion"
  | "consultation_scope"
  | "consultation_quote"
  | "proposal_comparison"
  | "proposal_promotion"
  | "renewal_draft"
  | "lead_draft"
  | "campaign_brief"
  | "campaign_message"
  | "callback_outcome"
  | "read_only"
  | "waiting";
export type ClientSessionStep = {
  key: string;
  action: ClientSessionAction;
  label: string;
  reason: string;
  owner: string;
  due: string | null;
  amount?: { currency: string; value: number };
  expectation?: { review_id?: string; version?: number };
} & (
  | {
      link?: {
        label: string;
        url: string;
        audience: "you" | "manager" | "accounting";
        expires_at?: string;
      };
      call?: never;
    }
  | { call?: { name: ClientSessionToolName; arguments: Record<string, JsonValue> }; link?: never }
);
export type ClientSessionResult = {
  read_only: true;
  as_of: string;
  local_date: string;
  timezone: string;
  status:
    | "choose"
    | "focused"
    | "verified"
    | "unverified"
    | "incomplete"
    | "restart"
    | "unavailable";
  continuation: string | null;
  moves: (ClientSessionMove | "retry")[];
  choices: ClientSessionChoice[];
  focus: ClientSessionWork | null;
  step: ClientSessionStep | null;
  notice?: string;
  unavailable_sources?: string[];
  evidence?: { label: string; receipt: string | null; resulting_stage: string };
};
