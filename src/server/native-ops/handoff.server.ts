import { canAcceptJobSheet } from "@/lib/quote-to-cash";
import type { HandoffPlan, Check } from "@/lib/native-workforce";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { query, queryOne, type Queryable } from "@/server/db/neon.server";
import { denied } from "@/server/commands/sales-brief.server";
import { eligibleReviewer } from "@/server/commands/sales-guard.server";
import { permitted, canPreview } from "./access.server";

type Candidate = {
  id: string;
  number: string | null;
  status: string;
  lead_id: string | null;
  client_id: string | null;
  account_id: string | null;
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
    `select q.id,q.number,q.status,q.lead_id,q.client_id,q.account_id,q.total_value,q.currency,
 q.issued_version_id,q.accepted_version_id,b.issued_quote_id,b.accepted_quote_id,q.sales_brief_id is not null guided
 from quotes q join profiles p on p.id=q.created_by and p.status='active'
 left join sales_briefs b on b.id=q.sales_brief_id
 left join leads l on l.id=q.lead_id left join clients c on c.id=q.client_id left join accounts a on a.id=q.account_id
 where q.created_by=$1 and ($2::uuid is null or q.id=$2)
 and (q.lead_id is null or l.assigned_to=$1) and (q.client_id is null or c.account_owner=$1)
 and (q.account_id is null or a.account_owner=$1)
 and (q.sales_brief_id is null or (b.created_by=$1 and
 ((b.lead_id is not null and b.lead_id=q.lead_id) or (b.client_id is not null and b.client_id=q.client_id))))
 order by q.updated_at desc,q.id`,
    [owner, id ?? null],
    db,
  );
  return rows.filter(
    (q) =>
      canPreview(ctx, "quote", q.id) &&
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
  const active = portions.filter((p) => p.status !== "cancelled");
  const allocation = canAcceptJobSheet({
    totalAmount: Number(sheet.total_amount),
    currency: sheet.currency,
    portions: active,
    requirePoNumber: false,
  });
  const valid =
    active.length > 0 &&
    active.every(
      (p) =>
        p.currency === sheet.currency && Number.isFinite(Number(p.amount)) && Number(p.amount) > 0,
    );
  const complete = active.length > 0 && active.every((p) => p.target_invoice_date);
  const po = !!(sheet.po_number?.trim() || sheet.no_po_reason?.trim());
  return [
    {
      label: "PO or exception",
      ok: po,
      detail: po ? "Recorded" : "Add a purchase order number or document an exception.",
    },
    {
      label: "Accounting owner",
      ok: sheet.owner_active,
      detail: sheet.owner_active ? "Active owner" : "Assign an active accounting owner.",
    },
    {
      label: "Billing instructions",
      ok: sheet.instructions,
      detail: sheet.instructions ? "Recorded" : "Confirm the billing instructions.",
    },
    {
      label: "Billing allocation",
      ok: valid && allocation.ok,
      detail: !valid
        ? "Check amounts, currency and active portions."
        : allocation.ok
          ? active.length + " active portions reconcile"
          : allocation.reasons.join(" "),
    },
    {
      label: "Invoice dates",
      ok: complete,
      detail: complete ? "All active portions have dates." : "Confirm each target invoice date.",
    },
  ];
}
export async function handoffPlan(
  ctx: RequestAuthorization,
  quoteId: string,
  db: Queryable,
): Promise<HandoffPlan> {
  const q = (await ownedQuotes(ctx, quoteId, db))[0];
  if (!q) return denied();
  requireResolvedCapability(ctx, "agents.run", {
    resourceType: "quote",
    resourceId: q.id,
    ownerProfileId: ctx.actor.profileId,
  });
  const checks: Check[] = [];
  const result = (title: string, next: string, sheet?: Sheet): HandoffPlan => ({
    kind: "handoff",
    number: q.number || "Quote " + q.id.slice(0, 8),
    title,
    next,
    checks,
    href: sheet ? "/job-sheets/" + sheet.id : "/quotes/" + q.id,
    sheet: sheet?.number ?? null,
  });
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
  const evidence = await queryOne<{ issued: boolean; accepted: boolean }>(
    `select
 exists(select 1 from quote_versions i where i.quote_id=q.id and i.id=q.issued_version_id and i.reason='issued' and i.snapshot->>'id'=q.id::text) issued,
 exists(select 1 from quote_versions a where a.id=q.accepted_version_id and a.quote_id=q.id and a.reason='accepted'
 and a.snapshot->>'id'=q.id::text and a.snapshot->>'issued_version_id'=q.issued_version_id::text
 and nullif(btrim(a.snapshot#>>'{acceptance_evidence,reference}'),'') is not null
 and q.accepted_at is not null and q.accepted_by is not null and a.snapshot->>'currency'=q.currency
 and a.snapshot->'total_value'=to_jsonb(q.total_value)) accepted from quotes q where q.id=$1`,
    [q.id],
    db,
  );
  checks.push({
    label: "Issued version",
    ok: !!evidence?.issued,
    detail: evidence?.issued ? "Bound to this quote" : "Verify the issued document.",
  });
  if (!evidence?.issued)
    return result("Version review needed", "Ask the quote owner to reconcile the issued document.");
  if (q.status === "sent" || q.status === "viewed")
    return result(
      "Client acceptance needed",
      "Record the client’s acceptance reference against this issued version. Only that action creates a job sheet.",
    );
  const accepted =
    q.status === "accepted" && evidence.accepted && (!q.guided || q.accepted_quote_id === q.id);
  checks.push({
    label: "Acceptance evidence",
    ok: accepted,
    detail: accepted
      ? "Linked to the issued version"
      : "Verify the signed version, amount and acceptance reference.",
  });
  if (!accepted)
    return result(
      "Acceptance review needed",
      "Ask the authorized owner to reconcile the accepted quote.",
    );
  const sheets = await query<Sheet>(
    `select j.id,coalesce(j.job_number,j.number) as number,j.status,j.accepted_quote_version_id,j.currency,j.total_amount,j.po_number,j.no_po_reason,
 nullif(btrim(j.special_billing_instructions),'') is not null instructions,
 exists(select 1 from profiles p where p.id=j.accounting_owner and p.status='active' and p.role in ('accounting','admin','super_admin')) owner_active
 from job_sheets j where j.quote_id=$1 and j.sales_owner=$2`,
    [q.id, ctx.actor.profileId],
    db,
  );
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
  if (
    sheet.accepted_quote_version_id !== q.accepted_version_id ||
    q.currency !== sheet.currency ||
    Number(q.total_value) !== Number(sheet.total_amount)
  )
    return result(
      "Job sheet mismatch",
      "Reconcile the accepted version, currency and amount with Accounting.",
    );
  if (sheet.status === "cancelled")
    return result(
      "Job sheet cancelled",
      "Check the cancellation with Accounting before continuing.",
      sheet,
    );
  const portions = await query<Portion>(
    "select amount,currency,target_invoice_date,status from job_sheet_portions where job_sheet_id=$1",
    [sheet.id],
    db,
  );
  checks.push(...billingChecks(sheet, portions));
  if (sheet.status === "accepted")
    return result(
      "Accounting accepted",
      "The sheet is locked. Refer any changes to Accounting.",
      sheet,
    );
  if (sheet.status === "change_required")
    return result("Changes requested", "Review the requested changes with Accounting.", sheet);
  const first = checks.find((c) => !c.ok);
  if (first) return result("Complete the handoff", first.detail, sheet);
  return result(
    "Ready for Accounting review",
    "An authorized reviewer must verify and accept the job sheet.",
    sheet,
  );
}
