import { reviewGuardFields } from "@/server/commands/review-guard.server";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { renewalDraftInput } from "@/lib/renewal-draft";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import { guidedApprovalSubmissionEnabled } from "@/server/commands/guided-quote-approval.server";
import {
  listRenewalDrafts,
  prepareRenewalDraft,
  renewalDraftEnabled,
} from "@/server/commands/renewal-draft.server";
import { leadReader } from "./lead-draft-access.server";

const prepare = "prepare_renewal_draft";
const list = "list_my_renewal_drafts";
const listDescription =
  "Read up to five saved renewal drafts owned by the signed-in salesperson, optionally filtered by company. Each item verifies its receipt, opportunity, sales brief and quotation, and reports read-only progress from draft through manager approval, official PDF, issuance, manual send, follow-up and client outcome. After verified Accounting acceptance it reports the new job status and won opportunity. Report the current stage, next owner/action and any proposed pricing_exceptions_count and net total. Keep exact reasons private to the owner and assigned manager. Never put internal reasons in client copy. A separate assigned manager decides approval and a separate active Accounting user verifies client acceptance. Never infer delivery, acceptance or Accounting sign-off.";
const listApprovalDescription =
  " For an eligible saved draft, progress includes approval_review_url after an explicit prepare_quotation_draft call with approval_quote_number as the only business field. In a client session also pass the exact returned review_guard and recheck the matching pending review before showing the link. Show the exact approval_review_url as Review and submit for approval, repeat the exact total, validity, reviewer and any pricing exception reason from approval_summary, and explain that only the signed-in salesperson can submit it in their browser. " +
  "After a browser submission or a claimed manager decision, use get_quotation_approval_status with the exact owned quotation number. " +
  "Report Pending manager approval only for pending_manager with matching persisted approval_id and approval_request_receipt, the assigned reviewer_name, and the returned manager_url. " +
  "For later verified stages (approved_internally, changes_requested, issued, accepted), report the original approval_request_receipt when returned and report the current lifecycle separately. " +
  "For a verified manager decision, report its separate decision_receipt and share saved reviewer_notes privately for changes_requested. " +
  "An error or timeout leaves the outcome unverified. Recheck the exact quotation before reporting a save outcome. " +
  "Use renewal progress for the PDF or revise action. Keep approval separate from issuance and sending. Never open the links, submit or decide approval.";

export const isRenewalDraftTool = (name: unknown) => name === prepare || name === list;

async function result(work: () => Promise<unknown>) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await work()) }] };
  } catch {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: "No renewal draft verified. Check the engagement, its account, baseline, current active rates and planning details, then ask for a fresh preview. Do not retry automatically if an opportunity may already exist.",
        },
      ],
    };
  }
}

export function registerRenewalDraftTools(server: McpServer, ctx: McpToolContext) {
  if (!leadReader(ctx) || !renewalDraftEnabled()) return;
  const owner = ctx.authorization.actor.profileId;
  const approvalEnabled = guidedApprovalSubmissionEnabled();
  server.registerTool(
    prepare,
    {
      title: "Prepare a private renewal draft for browser confirmation",
      description:
        "Use one exact engagement_id from plan_renewal. Base the brief on that preview and current ClientOps evidence. Supply the goal, title, objective, audience, KPI, timeline, exclusions, dependencies, usage rights, payment terms, validity days and planning budget in one currency. Select only current active rates from plan_renewal.available_rates with positive integer quantities and a clear description per line. Each explicit line defaults to pricing mode standard. Only when the salesperson explicitly requests and confirms a proposal, use either pricing mode custom_unit_price with a positive unit_price and reason, or pricing mode discount with a percentage above zero and below 100 plus reason. Never invent an exception or reason. The reason is internal review evidence. For renew with lines omitted, the server uses verified standard baseline rates; historical custom or discounted rates never roll forward automatically. Returns the exact review_url as Review renewal draft together with pricing exceptions, totals and budget position. Only the signed-in salesperson can confirm it in their browser. This call writes a private expiring review only. After confirmation, use list_my_renewal_drafts to verify the saved renewal draft, opportunity and quotation draft; manager approval and later controls remain separate.",
      inputSchema: renewalDraftInput.safeExtend(reviewGuardFields),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => result(() => prepareRenewalDraft(owner, args, ctx)),
  );
  server.registerTool(
    list,
    {
      title: "Track my saved renewal drafts, opportunities and quotation drafts",
      description: listDescription + (approvalEnabled ? listApprovalDescription : ""),
      inputSchema: z.strictObject({
        company: z.string().trim().min(1).max(255).optional(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: true,
      },
    },
    async (args) => result(() => listRenewalDrafts(owner, args.company)),
  );
}
