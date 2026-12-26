import { AdminError } from "@/lib/admin/errors";
import { visible } from "./briefing-access.server";
import { readQuotePdfSnapshot } from "@/lib/quote-pdf-source";
import type { JsonValue } from "@/lib/types";
import { isDeepStrictEqual } from "node:util";
import { evaluateAuthorization } from "@/lib/admin/policy";
import { evaluateBillingPlan, hasPoOrException } from "@/lib/quote-to-cash";
import type { HandoffPlan, Check } from "@/lib/native-workforce";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { query, type Queryable } from "@/server/db/neon.server";
import { denied } from "@/server/commands/sales-brief.server";
import { eligibleReviewer } from "@/server/commands/sales-guard.server";
import { permitted, canPreview } from "./access.server";
import { issueStageSql, issuedLabel } from "@/server/commands/guided-issuance-status.server";
import { followthroughStatus } from "@/server/commands/guided-quotation-followthrough.server";
import { visibleGuidedIssue } from "@/server/commands/guided-quotation-issue.server";
import {
  optionalRevisionState,
  revisionEnabled,
} from "@/server/commands/guided-quotation-revision.server";

type Candidate = {
  issue_stage: "issued" | "expired" | "reconcile" | null;
  deal_id: string | null;
  deal_account: string | null;
  linked_account: string | null;
  client_account: string | null;
  updated_at: string;
  valid_until: string | null;
  parent_quote_id: string | null;
  brief_id: string | null;
  id: string;
  number: string | null;
  status: string;
  lead_id: string | null;
  client_id: string | null;
  account_id: string | null;
  contact_id: string | null;
  contact_account: string | null;
  line_items: JsonValue;
  issued_version_id: string | null;
  accepted_version_id: string | null;
  issued_quote_id: string | null;
  accepted_quote_id: string | null;
  guided: boolean;
  total_value: number;
  currency: string;
};
export async function ownedQuotes(ctx: RequestAuthorization, id?: string, db?: Queryable) {
  const owner = ctx.actor.profileId;
  const rows = await query<Candidate>(
    `select q.id,q.deal_id,d.account_id deal_account,l.account_id linked_account,c.account_id client_account,q.updated_at,q.valid_until::text,q.parent_quote_id,q.sales_brief_id as brief_id,q.number,q.status,q.lead_id,q.client_id,q.account_id,q.contact_id,ac.account_id contact_account,case when $2::uuid is not null then q.line_items end as line_items,q.total_value,q.currency,
 q.issued_version_id,q.accepted_version_id,b.issued_quote_id,b.accepted_quote_id,q.sales_brief_id is not null guided,
 ${issueStageSql()} issue_stage
 from quotes q join profiles p on p.id=q.created_by and p.status='active'
 left join sales_briefs b on b.id=q.sales_brief_id
 left join account_contacts ac on ac.id=q.contact_id left join accounts ca on ca.id=ac.account_id
 left join leads l on l.id=q.lead_id left join clients c on c.id=q.client_id left join accounts a on a.id=q.account_id
 left join deals d on d.id=q.deal_id
 where (q.deal_id is null or (d.owner=$1
   and (d.lead_id is null or d.lead_id=q.lead_id)
   and (d.account_id=coalesce(q.account_id,l.account_id,c.account_id)
     or (d.account_id is null and coalesce(q.account_id,l.account_id,c.account_id) is null
         and d.lead_id=q.lead_id))))
 and q.created_by=$1 and ($2::uuid is null or q.id=$2)
 and (q.lead_id is null or l.assigned_to=$1) and (q.client_id is null or c.account_owner=$1)
 and (q.account_id is null or a.account_owner=$1)
 and (q.contact_id is null or (ca.account_owner=$1 and (q.account_id is null or q.account_id=ca.id)))
 and (q.sales_brief_id is null or (b.created_by=$1 and
 ((b.lead_id is not null and b.lead_id=q.lead_id) or (b.client_id is not null and b.client_id=q.client_id))))
 order by q.updated_at desc,q.id`,
    [owner, id ?? null],
    db,
  );
  return rows.filter(
    (q) =>
      canPreview(ctx, "quote", q.id) &&
      (!q.deal_id || visible(ctx, "deal", q.deal_id)) &&
      new Set(
        [
          q.account_id,
          q.deal_account,
          q.linked_account,
          q.contact_account,
          q.client_account,
        ].filter(Boolean),
      ).size <= 1 &&
      (!q.contact_account || permitted(ctx, "account", q.contact_account, owner)) &&
      (!q.contact_id ||
        evaluateAuthorization({
          actor: ctx.actor,
          overrides: ctx.overrides,
          now: ctx.now,
          capability: "contacts.view",
          target: {
            resourceType: "account_contact",
            resourceId: q.contact_id,
            ownerProfileId: owner,
          },
        }).allowed) &&
      (!q.lead_id || permitted(ctx, "lead", q.lead_id, owner)) &&
      (!q.client_id || permitted(ctx, "client", q.client_id, owner)) &&
      (!q.account_id || permitted(ctx, "account", q.account_id, owner)),
  );
}

type Sheet = {
  id: string;
  number: string;
  status: string;
  accepted_quote_version_id: string;
  currency: string;
  total_amount: number;
  po_number: string | null;
  no_po_reason: string | null;
  owner_active: boolean;
  instructions: boolean;
};
type Portion = {
  amount: number;
  currency: string;
  target_invoice_date: string | null;
  status: string;
};
export function billingChecks(sheet: Sheet, portions: Portion[]): Check[] {
  const { activeCount, blockers } = evaluateBillingPlan({
    totalAmount: Number(sheet.total_amount),
    currency: sheet.currency,
    portions,
  });
  const allocation = blockers.filter((blocker) => blocker.code !== "invoice_date");
  const date = blockers.find((blocker) => blocker.code === "invoice_date");
  const po = hasPoOrException(sheet.po_number, sheet.no_po_reason);
  return [
    {
      code: "po",
      label: "PO or exception",
      ok: po,
      detail: po ? "Recorded" : "Add a purchase order number or document an exception.",
    },
    {
      code: "accounting_owner",
      label: "Accounting owner",
      ok: sheet.owner_active,
      detail: sheet.owner_active ? "Active owner" : "Assign an active accounting owner.",
    },
    {
      code: "instructions",
      label: "Billing instructions",
      ok: sheet.instructions,
      detail: sheet.instructions ? "Recorded" : "Confirm the billing instructions.",
    },
    {
      code: "allocation",
      label: "Billing allocation",
      ok: allocation.length === 0,
      detail: allocation.length
        ? allocation.map((blocker) => blocker.reason).join(" ")
        : activeCount + " active portions reconcile",
    },
    {
      code: "invoice_dates",
      label: "Invoice dates",
      ok: !date,
      detail: date?.reason ?? "All active portions have dates.",
    },
  ];
}
export function passedCheck(plan: HandoffPlan, code: Check["code"]) {
  return plan.checks.some((check) => check.code === code && check.ok);
}
export function matchesCommercialSnapshot(q: Candidate, raw: JsonValue | null) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !readQuotePdfSnapshot(raw))
    return false;
  return (
    raw.id === q.id &&
    raw.number === q.number &&
    raw.currency === q.currency &&
    raw.total_value === Number(q.total_value) &&
    raw.client_id === q.client_id &&
    raw.lead_id === q.lead_id &&
    raw.account_id === q.account_id &&
    raw.contact_id === q.contact_id &&
    isDeepStrictEqual(raw.line_items, q.line_items)
  );
}
type LinkedSheet = Pick<
  Sheet,
  "status" | "accepted_quote_version_id" | "total_amount" | "currency"
> & {
  locked_at: string | null;
  accepted_at: string | null;
  account_id: string | null;
  contact_id: string | null;
  client_id: string | null;
};
export function sheetStage(q: Candidate, sheet: LinkedSheet) {
  if (
    sheet.accepted_quote_version_id !== q.accepted_version_id ||
    q.currency !== sheet.currency ||
    Number(q.total_value) !== Number(sheet.total_amount) ||
    sheet.client_id !== q.client_id ||
    sheet.account_id !== q.account_id ||
    sheet.contact_id !== q.contact_id
  )
    return "mismatch";
  if (sheet.status === "draft") return "draft";
  if (sheet.status === "cancelled") return "cancelled";
  if (sheet.status === "accepted")
    return sheet.locked_at && sheet.accepted_at ? "accounting_accepted" : "unverified";
  if (sheet.locked_at) return "locked";
  if (sheet.status === "change_required") return "change_required";
  return sheet.status === "accounting_review" ? "accounting_review" : "unverified";
}
type HandoffVersions = {
  id: string;
  line_items: JsonValue;
  issued: JsonValue | null;
  accepted: JsonValue | null;
  proof: boolean;
};
async function handoffVersions(db: Queryable, ids: readonly string[]) {
  return query<HandoffVersions>(
    `
  select q.id,q.line_items,i.snapshot issued,a.snapshot accepted,coalesce(
   a.snapshot->>'issued_version_id'=q.issued_version_id::text
   and jsonb_typeof(a.snapshot#>'{acceptance_evidence,reference}')='string'
   and nullif(btrim(a.snapshot#>>'{acceptance_evidence,reference}'),'') is not null
   and q.accepted_at is not null and q.accepted_by is not null and a.snapshot->>'accepted_by'=q.accepted_by,false) proof
  from quotes q left join quote_versions i on i.id=q.issued_version_id and i.quote_id=q.id and i.reason='issued'
  left join quote_versions a on a.id=q.accepted_version_id and a.quote_id=q.id and a.reason='accepted'
  where q.id=any($1::uuid[])`,
    [ids],
    db,
  );
}

type HandoffSheet = Sheet & LinkedSheet & { quote_id: string };
async function handoffSheets(db: Queryable, owner: string, ids: readonly string[]) {
  return query<HandoffSheet>(
    `select j.id,j.quote_id,j.account_id,j.contact_id,j.client_id,j.locked_at,j.accepted_at,coalesce(j.job_number,j.number) as number,j.status,j.accepted_quote_version_id,j.currency,j.total_amount,j.po_number,j.no_po_reason,
 nullif(btrim(j.special_billing_instructions),'') is not null instructions,
 exists(select 1 from profiles p where p.id=j.accounting_owner and p.status='active' and p.role in ('accounting','admin','super_admin')) owner_active
 from job_sheets j where j.quote_id=any($1::uuid[]) and j.sales_owner=$2 and (select count(*) from job_sheets where quote_id=j.quote_id)=1`,
    [ids, owner],
    db,
  );
}

type HandoffPortion = Portion & { id: string; job_sheet_id: string };
async function handoffPortions(db: Queryable, ids: readonly string[]) {
  return query<HandoffPortion>(
    "select id,job_sheet_id,amount,currency,target_invoice_date::text as target_invoice_date,status from job_sheet_portions where job_sheet_id=any($1::uuid[])",
    [ids],
    db,
  );
}

type HandoffRevision = Awaited<ReturnType<typeof optionalRevisionState>>;
type AcceptedEvidence = {
  quote: Candidate;
  revision: HandoffRevision;
  versions: HandoffVersions | undefined;
  sheets: HandoffSheet[];
  portions: HandoffPortion[];
};

export async function acceptedHandoffPlans(
  db: Queryable,
  ctx: RequestAuthorization,
  candidates: readonly Candidate[],
  revisions: ReadonlyMap<string, NonNullable<HandoffRevision>> | null,
) {
  const plans = new Map<string, HandoffPlan>();
  const accepted = candidates.filter((quote) => quote.status === "accepted");
  if (!accepted.length) return plans;
  const ids = accepted.map(({ id }) => id);
  const versionsByQuote = new Map((await handoffVersions(db, ids)).map((row) => [row.id, row]));
  const sheets = await handoffSheets(db, ctx.actor.profileId, ids);
  const sheetsByQuote = new Map(sheets.map((sheet) => [sheet.quote_id, sheet]));
  const portionsBySheet = new Map<string, HandoffPortion[]>();
  if (sheets.length) {
    for (const portion of await handoffPortions(
      db,
      sheets.map(({ id }) => id),
    )) {
      const existing = portionsBySheet.get(portion.job_sheet_id) ?? [];
      existing.push(portion);
      portionsBySheet.set(portion.job_sheet_id, existing);
    }
  }
  for (const quote of accepted) {
    const versions = versionsByQuote.get(quote.id);
    const sheet = sheetsByQuote.get(quote.id);
    try {
      plans.set(
        quote.id,
        await projectHandoffPlan(ctx, quote.id, db, {
          quote: { ...quote, line_items: versions?.line_items ?? null },
          revision: quote.brief_id ? (revisions?.get(quote.brief_id) ?? null) : null,
          versions,
          sheets: sheet ? [sheet] : [],
          portions: sheet ? (portionsBySheet.get(sheet.id) ?? []) : [],
        }),
      );
    } catch (error) {
      if (!(error instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(error.code)))
        throw error;
    }
  }
  return plans;
}

export function handoffPlan(ctx: RequestAuthorization, quoteId: string, db: Queryable) {
  return projectHandoffPlan(ctx, quoteId, db);
}

async function projectHandoffPlan(
  ctx: RequestAuthorization,
  quoteId: string,
  db: Queryable,
  accepted?: AcceptedEvidence,
): Promise<HandoffPlan> {
  const q = accepted ? accepted.quote : (await ownedQuotes(ctx, quoteId, db))[0];
  if (!q) return denied();
  requireResolvedCapability(ctx, "agents.run", {
    resourceType: "quote",
    resourceId: q.id,
    ownerProfileId: ctx.actor.profileId,
  });
  const checks: Check[] = [];
  const result = (
    title: string,
    next: string,
    sheet?: Sheet,
    extra: Partial<HandoffPlan> = {},
  ): HandoffPlan => ({
    kind: "handoff",
    quoteStatus: q.issue_stage ?? q.status,
    sheetStatus: sheet?.status ?? null,
    sheetStage: "unverified",
    number: q.number || "Quote " + q.id.slice(0, 8),
    title,
    next,
    checks,
    href: sheet ? "/job-sheets/" + sheet.id : "/quotes/" + q.id,
    sheet: sheet?.number ?? null,
    ...extra,
  });
  const revision = accepted
    ? accepted.revision
    : q.guided && revisionEnabled()
      ? await optionalRevisionState(db, ctx.actor.profileId, q.id)
      : null;
  if (
    revision &&
    [
      "editable_new",
      "editable_draft",
      "rejected",
      "pending_review",
      "approved_unissued",
      "change_order_required",
    ].includes(revision.status)
  ) {
    const replacement = revision.replacement as {
      number?: string | null;
      status?: string;
    } | null;
    const raw = revision.savedReceipt?.result.delta as
      | {
          currency: string;
          baseline_total: number;
          proposed_total: number;
          change: number;
          percent_change: number | null;
        }
      | undefined;
    const extra: Partial<HandoffPlan> = {
      revision_url: revision.revisionUrl,
      revision_receipt: revision.savedReceipt?.id,
      approval_request_receipt: revision.requestReceipt?.id,
      replacement_reference: replacement?.number ?? undefined,
      replacement_status:
        revision.status === "editable_new" || revision.status === "change_order_required"
          ? undefined
          : revision.status === "editable_draft"
            ? "draft"
            : revision.status,
      ...(raw
        ? {
            revision_delta: {
              currency: raw.currency,
              baseline_total: raw.baseline_total,
              proposed_total: raw.proposed_total,
              change: raw.change,
              percent_change: raw.percent_change,
            },
          }
        : {}),
    };
    if (revision.status === "editable_new")
      return result(
        "Client requested changes",
        "Review the client's factual note and prepare a replacement through the signed revision workspace. The original remains eligible for acceptance while valid.",
        undefined,
        extra,
      );
    if (revision.status === "editable_draft")
      return result(
        "Replacement draft saved by Sales",
        "Review the saved changes or request manager approval in your signed browser. This is not approved or issued, and the original remains eligible for acceptance while valid.",
        undefined,
        extra,
      );
    if (revision.status === "rejected")
      return result(
        "Changes requested",
        "Review the manager’s feedback and prepare the next replacement in the signed revision workspace.",
        undefined,
        extra,
      );
    if (revision.status === "pending_review")
      return result(
        "Replacement awaiting manager review",
        "Share the Manager review link with the assigned manager. The original remains eligible for acceptance while valid.",
        undefined,
        extra,
      );
    if (revision.status === "approved_unissued")
      return result(
        "Replacement approved internally",
        "Prepare the official PDF and issue the approved replacement through the signed Sales browser. The original remains eligible for acceptance while valid.",
        undefined,
        extra,
      );
    return result(
      "Change-order review required",
      "The original was accepted or has a job sheet. Keep the accepted quotation and job intact and ask an authorized person to review the proposed change order.",
      undefined,
      extra,
    );
  }
  if (q.accepted_quote_id && q.accepted_quote_id !== q.id)
    return result(
      "Change order review",
      "Another version was accepted. Refer the change to the quote owner.",
    );
  if (q.guided && q.issued_version_id && q.issued_quote_id !== q.id)
    return result("Superseded quote", "Check the current issued version before proceeding.");
  if (q.status === "rejected" || q.status === "expired")
    return result(
      "Quote " + q.status,
      "Review the original decision and prepare a revision if needed.",
    );
  if (q.status === "pending_approval")
    return result(
      "Awaiting manager review",
      "Wait for the current decision before issuing the quote.",
    );
  if (q.status === "draft" || q.status === "revised") {
    const manager = !q.guided || !!(await eligibleReviewer(db, ctx.actor.profileId, q.id));
    if (q.guided)
      checks.push({
        code: "reviewer",
        label: "Eligible reviewer",
        ok: manager,
        detail: manager ? "Assigned" : "No eligible manager is assigned.",
      });
    return result(
      "Manager approval needed",
      manager
        ? "Confirm the scope and pricing before requesting approval."
        : "Ask an administrator to check the reporting line before requesting approval.",
    );
  }
  if (q.status === "approved")
    return result(
      "Authorized issuance needed",
      "An authorized person must issue the approved quote before acceptance.",
    );
  const versions = accepted ? accepted.versions : (await handoffVersions(db, [q.id]))[0];
  const evidence = {
    issued: !!versions && matchesCommercialSnapshot(q, versions.issued),
    accepted: !!versions?.proof && matchesCommercialSnapshot(q, versions.accepted),
  };
  checks.push({
    code: "issued_version",
    label: "Issued version",
    ok: !!evidence?.issued,
    detail: evidence?.issued ? "Bound to this quote" : "Verify the issued document.",
  });
  if (!evidence?.issued)
    return result("Version review needed", "Ask the quote owner to reconcile the issued document.");
  if (q.issue_stage === "issued") {
    const followed = await followthroughStatus(db, ctx.actor.profileId, q.id);
    const verifiedIssue =
      followed?.quote ?? (await visibleGuidedIssue(db, ctx.actor.profileId, q.id));
    const extra = {
      send_url: followed?.sendUrl,
      outcome_url: followed?.outcomeUrl,
      accounting_url: followed?.accountingUrl,
      send_receipt: followed?.send?.receipt_id,
      follow_up_task: followed?.followup?.task_id,
      follow_up_due: followed?.followup?.due_date,
      client_outcome: followed?.latest?.kind,
      client_outcome_receipt: followed?.latest?.receipt_id,
      issued_pdf_url: verifiedIssue?.status === "issued" ? verifiedIssue.url : undefined,
    };
    if (!followed || followed.stage === "send_required")
      return result(
        issuedLabel,
        "Download the issued PDF and copy the email or WhatsApp text. Record the manual send after it is sent.",
        undefined,
        extra,
      );
    if (followed.stage === "awaiting_response")
      return result(
        "Sent recorded by Sales · awaiting client response",
        `Follow up on ${followed.followup?.due_date ?? "the agreed date"}.`,
        undefined,
        extra,
      );
    if (followed.stage === "follow_up_due")
      return result("Quotation follow-up due", "Record the client outcome.", undefined, extra);
    if (followed.stage === "changes_requested")
      return result(
        "Client requested changes",
        "Prepare a replacement through the existing revision flow.",
        undefined,
        extra,
      );
    if (followed.stage === "acceptance_pending")
      return result(
        "Client indicated acceptance · Accounting verification required",
        "An authorized Accounting user must verify the client evidence.",
        undefined,
        extra,
      );
    if (followed.stage === "declined")
      return result(
        "Client declined",
        "No further follow-up is suggested for this issued version.",
        undefined,
        extra,
      );
    if (followed.stage === "wrong_contact")
      return result(
        "Contact needs review",
        "Check the recipient and evidence before restarting follow-up.",
        undefined,
        extra,
      );
    return result(
      "Quotation send needs reconciliation",
      "Check the recorded send, task and receipt with the quotation owner.",
      undefined,
      extra,
    );
  }
  if (q.issue_stage === "expired") return result("Quote expired", "Ask Sales for a fresh review.");
  if (q.issue_stage === "reconcile")
    return result("Version review needed", "Verify the issue receipt with the quote owner.");
  if (q.status === "sent" || q.status === "viewed")
    return result(
      "Client acceptance needed",
      "Record the client’s acceptance reference against this issued version. Only that action creates a job sheet.",
    );
  const hasAcceptance =
    q.status === "accepted" && evidence.accepted && (!q.guided || q.accepted_quote_id === q.id);
  checks.push({
    code: "acceptance_evidence",
    label: "Acceptance evidence",
    ok: hasAcceptance,
    detail: hasAcceptance
      ? "Linked to the issued version"
      : "Verify the signed version, amount and acceptance reference.",
  });
  if (!hasAcceptance)
    return result(
      "Acceptance review needed",
      "Ask the authorized owner to reconcile the accepted quote.",
    );
  const sheets = accepted ? accepted.sheets : await handoffSheets(db, ctx.actor.profileId, [q.id]);
  if (sheets.length !== 1)
    return result(
      "Job sheet unavailable",
      "Ask Accounting to verify the existing job sheet link. Do not create a duplicate.",
    );
  const sheet = sheets[0];
  requireResolvedCapability(ctx, "job_sheets.view", {
    resourceType: "job_sheet",
    resourceId: sheet.id,
    ownerProfileId: ctx.actor.profileId,
  });
  const stage = sheetStage(q, sheet);
  if (stage === "mismatch")
    return result(
      "Job sheet mismatch",
      "Reconcile the customer, version, currency and amount with Accounting.",
    );
  if (stage === "cancelled")
    return result(
      "Job sheet cancelled",
      "Check the cancellation with Accounting before continuing.",
      sheet,
      {
        sheetStage: "cancelled",
      },
    );
  const portions = accepted ? accepted.portions : await handoffPortions(db, [sheet.id]);
  for (const p of portions)
    requireResolvedCapability(ctx, "job_sheets.view", {
      resourceType: "job_sheet_portion",
      resourceId: p.id,
      ownerProfileId: ctx.actor.profileId,
    });
  checks.push(...billingChecks(sheet, portions));
  const first = checks.find((c) => !c.ok);
  if (stage === "accounting_accepted" && first)
    return result(
      "Accounting accepted · reconciliation needed",
      "The locked sheet needs Accounting review. " + first.detail,
      sheet,
      { sheetStage: "reconciliation_required" },
    );
  if (stage === "accounting_accepted")
    return result(
      "Accounting accepted",
      "The sheet is locked. Refer any changes to Accounting.",
      sheet,
      { sheetStage: "accounting_accepted" },
    );
  if (stage === "change_required")
    return result("Changes requested", "Review the requested changes with Accounting.", sheet);
  if (stage !== "accounting_review") {
    const titles = {
      draft: "Draft job sheet",
      locked: "Job sheet locked",
      unverified: "Verify Accounting status",
    };
    return result(
      titles[stage],
      "Ask Accounting to confirm the handoff status before continuing.",
      sheet,
    );
  }
  if (first)
    return result("Complete the handoff", first.detail, sheet, { sheetStage: "accounting_review" });
  return result(
    "Ready for Accounting review",
    "An authorized reviewer must verify and accept the job sheet.",
    sheet,
    { sheetStage: "ready_for_accounting" },
  );
}
