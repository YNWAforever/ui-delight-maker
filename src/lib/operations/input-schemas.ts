import { z } from "zod";
import { QUOTATION_TERMS_MAX_LENGTH } from "@/lib/quote-business-units";
import { REPLY_DRAFT_MAX_LENGTH } from "@/lib/reply-draft-review";

export const UuidSchema = z.uuid();

// profiles.id is text; seeded and migrated identities need not be UUIDs.
const ProfileIdSchema = z.string().trim().min(1).max(255);

export const DateOnlySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD")
  .refine((value) => {
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    );
  }, "Invalid calendar date");

const optionalId = UuidSchema.nullable().optional();
const optionalText = z.string().max(10_000).nullable().optional();

export const CommercialReferenceSchema = z
  .string()
  .trim()
  .max(100)
  .transform((value) => value || null)
  .nullable();

export const TaskCreateSchema = z.strictObject({
  title: z.string().trim().min(1).max(255),
  description: optionalText,
  assigned_to: ProfileIdSchema.nullable().optional(),
  lead_id: optionalId,
  client_id: optionalId,
  contact_id: optionalId,
  account_id: optionalId,
  deal_id: optionalId,
  project_id: optionalId,
  due_date: DateOnlySchema.nullable().optional(),
  priority: z.enum(["low", "medium", "high"]).optional(),
});

export const TaskMutationSchema = z.strictObject({
  id: UuidSchema,
  updates: TaskCreateSchema.partial()
    .extend({ status: z.enum(["open", "in_progress", "done"]).optional() })
    .refine((updates) => Object.keys(updates).length > 0, "At least one update is required"),
});

export const TaskQueuePageSchema = z.strictObject({
  status: z.enum(["open", "in_progress", "done"]).optional(),
  priority: z.enum(["low", "medium", "high"]).optional(),
  assigned_to: z.string().trim().min(1).max(255).optional(),
  search: z.string().trim().max(200).optional(),
  cursor: z.string().max(2048).optional(),
  limit: z.coerce.number().int().positive().max(1000).optional(),
});

export const ApprovalQueuePageSchema = z.strictObject({
  group: z.enum(["pending", "history"]),
  type: z
    .enum([
      "quote_send",
      "message_send",
      "discount",
      "qualification_review",
      "campaign_send",
      "forecast_review",
      "cs_risk_review",
      "agent_action",
      "reply_draft_review",
    ])
    .optional(),
  cursor: z.string().max(2048).optional(),
  limit: z.coerce.number().int().positive().max(1000).optional(),
});

export type TaskCreateInput = z.infer<typeof TaskCreateSchema>;
export type TaskMutationInput = z.infer<typeof TaskMutationSchema>;

// NUMERIC(12,2) is the widest ClientOps money column. Keep JavaScript numbers at the
// boundary for current callers; later read models can return decimal strings for aggregates.
export const MoneySchema = z
  .number()
  .finite()
  .min(0)
  .max(9_999_999_999.99)
  .refine(
    (value) => Math.abs(value * 100 - Math.round(value * 100)) < 0.000001,
    "Use at most two decimal places",
  );

export const CurrencySchema = z.string().regex(/^[A-Z]{3}$/, "Expected a three-letter currency");
export const NotesSchema = z.string().max(10_000);
export const SearchSchema = z.string().trim().max(200);

export const CommandMetaSchema = z.strictObject({
  idempotencyKey: UuidSchema,
  expectedVersion: z.number().int().min(0),
});

export const BulkIdsSchema = z
  .array(UuidSchema)
  .min(1)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length, "Duplicate IDs are not allowed");

export const QuotationTermsSchema = z
  .string()
  .trim()
  .max(QUOTATION_TERMS_MAX_LENGTH)
  .transform((value) => value || null)
  .nullable();

const quoteCommercialFields = {
  quote_template_id: UuidSchema.nullable(),
  document_sections: z.json(),
  cover_text: optionalText,
  assumptions: optionalText,
  payment_terms: optionalText,
  terms_and_conditions: QuotationTermsSchema.optional(),
  parent_quote_id: UuidSchema.nullable(),
  change_order_reason: optionalText,
  total_value: MoneySchema.nullable(),
  valid_until: DateOnlySchema.nullable(),
  line_items: z
    .array(
      z.strictObject({
        // The editor uses a stable client key (li-...) until line items are persisted.
        id: z.string().trim().min(1).max(255),
        service: z.string().trim().min(1).max(255),
        description: z.string().max(10_000),
        qty: MoneySchema.refine((value) => value > 0, "Quantity must be positive"),
        unit_price: MoneySchema,
      }),
    )
    .max(500),
  contact_id: UuidSchema.nullable(),
  account_id: UuidSchema.nullable(),
  deal_id: UuidSchema.nullable(),
};
export const QuoteCreateSchema = z.strictObject({
  duplicate_source_id: UuidSchema.optional(),
  lead_id: UuidSchema.nullable(),
  currency: CurrencySchema,
  client_id: optionalId,
  contact_id: optionalId,
  account_id: optionalId,
  deal_id: optionalId,
  quote_template_id: optionalId,
  idempotencyKey: UuidSchema.optional(),
  terms_and_conditions: QuotationTermsSchema.optional(),
  line_items: quoteCommercialFields.line_items.optional(),
  total_value: MoneySchema.nullable().optional(),
  valid_until: DateOnlySchema.nullable().optional(),
  document_sections: z.json().optional(),
  cover_text: optionalText,
  assumptions: optionalText,
  payment_terms: optionalText,
});

export const QuoteCommercialPatchSchema = z
  .strictObject(quoteCommercialFields)
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, "At least one update is required");

export const QuoteMutationSchema = z.strictObject({
  id: UuidSchema,
  updates: QuoteCommercialPatchSchema,
});

export const QuoteRevisionSchema = z.strictObject({
  id: UuidSchema,
  baseVersionId: UuidSchema,
  reason: z.enum(["revised", "change_order"]),
  notes: z.string().trim().max(500).optional(),
  patch: z
    .strictObject({
      currency: CurrencySchema.optional(),
      line_items: quoteCommercialFields.line_items.optional(),
      total_value: MoneySchema.nullable().optional(),
      valid_until: DateOnlySchema.nullable().optional(),
      document_sections: z.json().optional(),
      cover_text: optionalText,
      assumptions: optionalText,
      payment_terms: optionalText,
      terms_and_conditions: QuotationTermsSchema.optional(),
    })
    .optional(),
  idempotencyKey: UuidSchema,
});
export type QuoteRevisionInput = z.infer<typeof QuoteRevisionSchema>;

export const ApprovalDecisionSchema = z.strictObject({
  id: UuidSchema,
  decision: z.enum(["approved", "rejected", "escalated"]),
  notes: NotesSchema.optional(),
  /**
   * The reviewer's edited reply draft. Only an approved `reply_draft_review` accepts it; the
   * decision command rejects it for every other approval type and for a rejection.
   */
  finalDraftMessage: z.string().trim().min(1).max(REPLY_DRAFT_MAX_LENGTH).optional(),
  expectedVersion: z.number().int().nonnegative().optional(),
  idempotencyKey: UuidSchema.optional(),
});

export const ApprovalAssignmentSchema = z.strictObject({
  id: UuidSchema,
  assignedTo: ProfileIdSchema.nullable(),
  expectedVersion: z.number().int().nonnegative().optional(),
});
export const ApprovalClaimSchema = z.strictObject({
  id: UuidSchema,
  expectedVersion: z.number().int().nonnegative().optional(),
  idempotencyKey: UuidSchema.optional(),
});
export const AgentRecoverySchema = z.strictObject({
  runId: UuidSchema,
  action: z.enum(["expire", "cancel", "retry"]),
  reason: z.string().trim().min(10).max(1000),
  idempotencyKey: UuidSchema.optional(),
});
export const ManualMessageHandoffSchema = z.strictObject({
  approvalId: UuidSchema,
  reference: z.string().trim().min(3).max(255),
  idempotencyKey: UuidSchema.optional(),
});

const JobSheetPortionSchema = z.strictObject({
  id: UuidSchema.optional(),
  name: z.string().trim().min(1).max(255),
  source_quote_line_item_ids: z.array(UuidSchema).max(500),
  description: z.string().max(10_000),
  amount: MoneySchema,
  currency: CurrencySchema,
  target_invoice_date: DateOnlySchema.nullable().optional(),
  billing_type: z.enum(["deposit", "progress", "milestone", "monthly", "final", "other"]),
  status: z.enum(["planned", "entered_in_xero", "cancelled"]),
  sort_order: z.number().int().min(0),
});

export const JobSheetVersionSchema = z.strictObject({
  id: UuidSchema,
  expectedVersion: z.number().int().nonnegative(),
});

export const JobSheetMutationSchema = JobSheetVersionSchema.extend({
  portions: z.array(JobSheetPortionSchema).max(500),
});

export const XeroNotesSchema = z.strictObject({
  portionId: UuidSchema,
  notes: NotesSchema.nullable(),
  expectedVersion: z.number().int().nonnegative(),
  idempotencyKey: UuidSchema,
});

export const XeroConfirmSchema = z.strictObject({
  portionId: UuidSchema,
  invoiceNumber: z.string().trim().max(255).nullable().optional(),
  reference: z.string().trim().max(255).nullable().optional(),
  invoiceDate: DateOnlySchema,
  expectedVersion: z.number().int().nonnegative(),
  idempotencyKey: UuidSchema,
});

export const XeroCorrectSchema = z.strictObject({
  portionId: UuidSchema,
  expectedVersion: z.number().int().nonnegative(),
  idempotencyKey: UuidSchema,
  reason: z.string().trim().min(1).max(1000),
  patch: z.strictObject({
    status: z.enum(["planned", "entered_in_xero"]),
    invoiceNumber: z.string().trim().max(255).nullable().optional(),
    reference: z.string().trim().max(255).nullable().optional(),
    invoiceDate: DateOnlySchema.nullable().optional(),
  }),
});

export type QuoteCommercialPatchInput = z.infer<typeof QuoteCommercialPatchSchema>;
export type ApprovalDecisionInput = z.infer<typeof ApprovalDecisionSchema>;
export type JobSheetMutationInput = z.infer<typeof JobSheetMutationSchema>;

const CsvImportRowSchema = z.record(z.string().max(255), z.string().max(10_000));
export const ImportRowsSchema = z.strictObject({
  rows: z.array(CsvImportRowSchema).max(5_000),
});

const EventImportRowSchema = z.strictObject({
  company_name: z.string().max(10_000),
  contact_name: z.string().max(10_000),
  email: z.string().max(10_000),
  phone: z.string().max(10_000),
  attendee_status: z.string().max(10_000),
  interests: z.array(z.string().max(10_000)).max(100),
  notes: NotesSchema,
});
export const EventImportRowsSchema = z.strictObject({
  rows: z.array(EventImportRowSchema).max(5_000),
});
export const EventImportCommitSchema = EventImportRowsSchema.extend({
  campaignId: UuidSchema,
});
export const IdSchema = z.strictObject({ id: UuidSchema });
export const LeadIdSchema = z.strictObject({ leadId: UuidSchema });
export const RequestQuoteApprovalSchema = IdSchema.extend({
  expectedDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  assignedTo: ProfileIdSchema.nullable().optional(),
});
export const ApproveQuoteSchema = IdSchema.extend({
  approvalId: UuidSchema.optional(),
  notes: NotesSchema.optional(),
  expectedVersion: z.number().int().nonnegative().optional(),
  idempotencyKey: UuidSchema.optional(),
});
export const RejectQuoteSchema = ApproveQuoteSchema;
export const IssueQuoteVersionSchema = IdSchema.extend({
  pdfTemplateId: optionalId,
  idempotencyKey: UuidSchema.optional(),
});
export const ApproveAndIssueQuoteSchema = IssueQuoteVersionSchema.extend({
  approvalId: UuidSchema,
  notes: NotesSchema.optional(),
});
export const AcceptQuoteSchema = IdSchema.extend({
  issuedVersionId: UuidSchema.optional(),
  acceptanceEvidence: z.strictObject({
    reference: z.string().trim().min(1).max(255),
    note: NotesSchema.optional(),
  }),
  idempotencyKey: UuidSchema.optional(),
});

const LEAD_STATUSES = ["new", "qualified", "replied", "quoted", "approved", "won", "lost"] as const;
const LEAD_SOURCES = [
  "website",
  "whatsapp",
  "email",
  "linkedin",
  "csv",
  "event",
  "manual",
] as const;

/** Blank optional text from a form is stored as null, not as an empty string. */
const optionalLeadText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((value) => (value ? value : null));

export const CreateLeadSchema = z.strictObject({
  intakeKey: UuidSchema.optional(),
  company_name: z.string().trim().min(1).max(255),
  source: z.enum(LEAD_SOURCES).nullish(),
  enquiry_text: optionalLeadText(10_000),
  contact_name: optionalLeadText(255),
  contact_email: optionalLeadText(320).refine(
    (value) => value === null || z.email().safeParse(value).success,
    "Enter a valid email address",
  ),
  contact_phone: optionalLeadText(64),
  assigned_to: ProfileIdSchema.nullish(),
  contact_id: optionalId,
  account_id: optionalId,
  source_campaign_id: optionalId,
  campaign_member_id: optionalId,
});

/**
 * Field edits only. Status changes go through MoveLeadStageSchema so every transition writes its
 * activity log; agent qualification data is written by workflow writebacks, never by a browser.
 */
export const UpdateLeadSchema = z.strictObject({
  id: UuidSchema,
  updates: z
    .strictObject({
      assigned_to: ProfileIdSchema.nullable(),
      lead_score: z.number().int().min(0).max(100),
      contact_id: UuidSchema.nullable(),
      account_id: UuidSchema.nullable(),
      source_campaign_id: UuidSchema.nullable(),
      campaign_member_id: UuidSchema.nullable(),
    })
    .partial()
    .refine((updates) => Object.keys(updates).length > 0, "No lead fields to update"),
});

export const MoveLeadStageSchema = z.strictObject({
  id: UuidSchema,
  status: z.enum(LEAD_STATUSES),
  reason: z.string().trim().max(2_000).optional(),
});
