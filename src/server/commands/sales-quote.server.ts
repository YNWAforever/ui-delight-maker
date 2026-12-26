import {
  type Scope,
  type SalesDraft,
  type Rate,
  calculateSalesOffer,
  missingScope,
  draftInput,
} from "@/lib/sales-scope";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { transaction, query, queryOne, type Queryable } from "@/server/db/neon.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { resolveSubject, requirePilot, denied, getSalesWorkspace } from "./sales-brief.server";
import {
  eligibleReviewer,
  pilotError,
  quoteReviewerPilotEnabled,
  salesDigest,
} from "./sales-guard.server";
import { lockQuoteAndAuthorize } from "./quote-revision.server";
import { createQuote, updateQuote, updateQuoteLifecycle } from "@/server/repositories/quotes";
import { getBusinessUnitQuoteTemplate } from "@/server/repositories/quote-templates";
import { QuoteCreateSchema } from "@/lib/operations/input-schemas";
import type { Quote, JobSheet, JobSheetPortion } from "@/lib/types";
import { evaluateAuthorization } from "@/lib/admin/policy";
import { getJobSheetOperationsRead } from "@/server/repositories/job-sheets";
import { evaluateBillingPlan, hasPoOrException } from "@/lib/quote-to-cash";
import { isDeepStrictEqual } from "node:util";
import { storedScope } from "@/lib/guided-quotation-revision";
import { checkRenewalEdit } from "./renewal-pricing.server";
import { issueStageSql } from "./guided-issuance-status.server";
export async function salesCatalog(ctx: RequestAuthorization, db?: Queryable) {
  requirePilot();
  requireResolvedCapability(ctx, "quotes.view", {});
  const rates = await query<Rate>(
    "select id,service,unit_price,currency from pricing_templates where active order by service,id",
    [],
    db,
  );
  const templates = await query<{ id: string; name: string; business_unit: string }>(
    "select id,name,business_unit from quote_templates where active and business_unit is not null order by name",
    [],
    db,
  );
  return { rates, templates };
}
type SavedQuote = { id: string; number: string | null; total: number };
export async function saveSalesQuote(
  ctx: RequestAuthorization,
  raw: SalesDraft,
  connection?: Queryable,
  reviewed?: {
    scope: Scope;
    offer: ReturnType<typeof calculateSalesOffer>;
    proposal?: { dealId: string; accountId: string | null };
  },
) {
  const input = draftInput.parse(raw);
  const proposal = reviewed?.proposal;
  const actor = ctx.actor.profileId;
  const save = async (db: Queryable) => {
    const subject = await resolveSubject(ctx, { briefId: input.briefId }, db, true);
    requireResolvedCapability(ctx, "quotes.create", {});
    const ticket = await claimCommandReceipt<SavedQuote>(db, {
      actorId: actor,
      scope: "sales.quote",
      idempotencyKey: input.receiptId,
      payload: proposal ? { input, proposal } : input,
    });
    if (ticket.kind === "replay") {
      const current = await lockQuoteAndAuthorize(db, ctx, ticket.result.id, ["quotes.view"]);
      if (current.created_by !== actor || current.sales_brief_id !== input.briefId) return denied();
      if (input.previousId && input.previousId !== current.id) {
        const source = await lockQuoteAndAuthorize(db, ctx, input.previousId, [
          "quotes.view",
          "quotes.update",
        ]);
        if (source.created_by !== actor || source.sales_brief_id !== input.briefId) return denied();
      }
      return ticket.result;
    }
    const previous = input.previousId
      ? await lockQuoteAndAuthorize(db, ctx, input.previousId, ["quotes.view", "quotes.update"])
      : null;
    const family = await queryOne<{
      version: number;
      scope: Scope;
      accepted_quote_id: string | null;
      issued_quote_id: string | null;
    }>(
      `select b.*,v.scope from sales_briefs b join sales_brief_versions v on v.brief_id=b.id and v.version=b.version where b.id=$1 for update of b`,
      [input.briefId],
      db,
    );
    if (!family || family.version !== input.version) pilotError("Refresh the current brief");
    if (family.accepted_quote_id) pilotError("Refer this change for change order review");
    const latest = await queryOne<{ id: string }>(
      "select id from quotes where sales_brief_id=$1 order by created_at desc,id desc limit 1",
      [input.briefId],
      db,
    );
    if (
      (previous?.id ?? null) !== (latest?.id ?? null) ||
      (previous && previous.created_by !== actor)
    )
      pilotError("Open the latest quote before editing");
    if (
      previous &&
      !["draft", "revised", "rejected", "sent", "viewed", "expired"].includes(previous.status)
    )
      pilotError("Wait for the current review or ask the manager to withdraw the approval");
    if (
      previous &&
      ["draft", "revised"].includes(previous.status) &&
      input.previousDigest !== (await salesDigest(db, previous.id))
    )
      pilotError("This quote changed. Review the latest draft before editing.");
    const { scope } = family;
    if ((scope as Scope & { customer_name: string }).customer_name !== subject.name)
      pilotError("Customer name changed. Save a new brief before pricing.");
    if (missingScope(scope, { requireBudget: !proposal }).length)
      pilotError("Complete the brief first");
    if (previous && subject.clientId) {
      const rateIds = input.prices.flatMap((price) => (price.rateId ? [price.rateId] : []));
      await db.query(
        "select id from pricing_templates where id=any($1::uuid[]) order by id for share",
        [rateIds],
      );
    }
    const { rates } = await salesCatalog(ctx, db);
    const offer = calculateSalesOffer(scope, input.prices, rates);
    const renewal =
      previous && subject.clientId
        ? await checkRenewalEdit(db, input.briefId, actor, previous.id, offer)
        : null;
    if (renewal && proposal) return denied();
    if (renewal && family.issued_quote_id && !reviewed)
      pilotError("Use the signed revision review to replace an issued renewal.");
    if (
      reviewed &&
      (!isDeepStrictEqual(storedScope(scope), reviewed.scope) ||
        !isDeepStrictEqual(offer, reviewed.offer))
    )
      pilotError("The brief or pricing changed. Review the draft again.");
    if (offer.aboveBudget && !input.overBudget)
      pilotError("Acknowledge the budget overrun before saving");
    const template = await getBusinessUnitQuoteTemplate(input.templateId, db);
    if (!template) pilotError("Choose a current business unit template");
    const assumptions = [
      scope.timeline,
      "Dependencies: " + (scope.dependencies || "None specified"),
      "Exclusions: " + (scope.exclusions || "None specified"),
      ...scope.deliverables
        .filter((d) => d.kind !== "priced")
        .map((d) => [d.kind, d.quantity, d.service, d.description, d.rights].join(" · ")),
    ].join("\n");
    const fields = QuoteCreateSchema.parse({
      lead_id: subject.leadId,
      client_id: subject.clientId,
      quote_template_id: template.id,
      currency: scope.currency,
      total_value: offer.total,
      valid_until: input.validUntil,
      line_items: offer.lines.map((l, i) => ({
        id: "item-" + i,
        service: l.service,
        description: [l.description, l.rights].filter(Boolean).join(" · "),
        qty: l.quantity,
        unit_price: l.net,
      })),
      cover_text: scope.title,
      assumptions,
      payment_terms: input.paymentTerms,
      terms_and_conditions: template.default_terms_and_conditions,
    });
    const edit = previous && ["draft", "revised"].includes(previous.status);
    // Bind the reviewed opportunity before calculating the commercial digest.
    const opportunity = proposal
      ? { account_id: proposal.accountId, deal_id: proposal.dealId }
      : renewal
        ? { account_id: renewal.account_id, deal_id: renewal.deal_id }
        : {};
    let quote: Quote;
    if (edit && previous) {
      quote = await updateQuote(
        previous.id,
        {
          ...opportunity,
          quote_template_id: template.id,
          business_unit: template.business_unit,
          currency: fields.currency,
          total_value: offer.total,
          valid_until: input.validUntil,
          line_items: fields.line_items,
          cover_text: scope.title,
          assumptions,
          payment_terms: input.paymentTerms,
          terms_and_conditions: template.default_terms_and_conditions,
        },
        db,
      );
    } else {
      quote = await createQuote(
        {
          ...fields,
          created_by: actor,
          ...opportunity,
        },
        db,
      );
      if (previous) {
        await updateQuote(quote.id, { parent_quote_id: previous.id }, db);
        await updateQuoteLifecycle(quote.id, { status: "revised" }, db);
      }
    }
    await db.query("update quotes set sales_brief_id=$1 where id=$2", [input.briefId, quote.id]);
    if (
      !edit &&
      previous &&
      ["rejected", "sent", "viewed", "expired"].includes(previous.status) &&
      quoteReviewerPilotEnabled()
    )
      await db.query(
        `insert into sales_quote_reviewer_assignments(quote_id,owner_id,reviewer_id,reason)
         select $1,$2,reviewer_id,'Inherited from prior UAT quotation pilot'
         from sales_quote_reviewer_assignments
         where quote_id=$3 and owner_id=$2 and revoked_at is null
         order by assigned_at desc,id desc limit 1`,
        [quote.id, actor, previous.id],
      );
    await db.query(
      `insert into sales_quote_reviews(quote_id,brief_id,brief_version,replaces_id,pricing,over_budget) values($1,$2,$3,$4,$5::jsonb,$6)
 on conflict(quote_id) do update set brief_version=excluded.brief_version,pricing=excluded.pricing,over_budget=excluded.over_budget,replaces_id=excluded.replaces_id`,
      [
        quote.id,
        input.briefId,
        input.version,
        family.issued_quote_id,
        JSON.stringify(offer.lines),
        offer.aboveBudget,
      ],
    );
    if (renewal && edit && previous && !family.issued_quote_id && !previous.parent_quote_id) {
      const updated = await queryOne<{ id: string }>(
        `update deals set value=$1,updated_at=clock_timestamp() where id=$2 and quote_id=$3
         and owner=$4 and status='open' and stage='proposal' and value=$5 and currency=$6 returning id`,
        [offer.total, renewal.deal_id, previous.id, actor, previous.total_value, scope.currency],
        db,
      );
      if (!updated) pilotError("The renewal opportunity changed. Review it before editing.");
    }
    const digest = await salesDigest(db, quote.id);
    await db.query("update sales_quote_reviews set digest=$2 where quote_id=$1", [
      quote.id,
      digest,
    ]);
    const result = { id: quote.id, number: quote.number, total: offer.total };
    await completeCommandReceipt(db, ticket.id, result);
    return result;
  };
  return connection ? save(connection) : transaction(save);
}
export async function getSalesReview(ctx: RequestAuthorization, quoteId: string) {
  requirePilot();
  return transaction(async (db) => {
    const quote = await lockQuoteAndAuthorize(db, ctx, quoteId, ["quotes.view"]);
    const row = await queryOne<{
      owner: string;
      scope: Scope;
      pricing: ReturnType<typeof calculateSalesOffer>["lines"];
      brief_version: number;
      version: number;
      over_budget: boolean;
      issued_quote_id: string | null;
      accepted_quote_id: string | null;
      brief_id: string;
      digest: string;
      issue_stage: string | null;
    }>(
      `select q.created_by as owner,v.scope,r.pricing,r.brief_version,b.version,r.over_budget,b.issued_quote_id,b.accepted_quote_id,r.brief_id,r.digest,${issueStageSql()} issue_stage from sales_quote_reviews r join quotes q on q.id=r.quote_id join sales_briefs b on b.id=r.brief_id join sales_brief_versions v on v.brief_id=b.id and v.version=r.brief_version where q.id=$1`,
      [quoteId],
      db,
    );
    if (!row) return null;
    const reviewer = await eligibleReviewer(db, row.owner, quote.id);
    if (row.owner === ctx.actor.profileId) await resolveSubject(ctx, { briefId: row.brief_id }, db);
    else {
      requireResolvedCapability(ctx, "quotes.approve", {
        resourceType: "quote",
        resourceId: quote.id,
        ownerProfileId: row.owner,
      });
      const approval = await queryOne<{ id: string }>(
        "select id from human_approvals where approval_type='quote_send' and context_data->>'quote_id'=$1 and context_data->>'sales_digest'=$2 and assigned_to=$3 and requested_by=$4 order by created_at desc limit 1",
        [quote.id, row.digest, ctx.actor.profileId, row.owner],
        db,
      );
      if (
        !approval ||
        reviewer?.id !== ctx.actor.profileId ||
        row.digest !== (await salesDigest(db, quoteId))
      )
        return denied();
      requireResolvedCapability(ctx, "approvals.view", {
        resourceType: "human_approval",
        resourceId: approval.id,
        ownerProfileId: ctx.actor.profileId,
      });
    }
    return {
      ...row,
      reviewer,
      stale: row.version !== row.brief_version || row.digest !== (await salesDigest(db, quoteId)),
      status: row.issue_stage ?? quote.status,
    };
  });
}
export async function withdrawSalesQuote(ctx: RequestAuthorization, id: string) {
  requirePilot();
  return transaction(async (db) => {
    const q = await lockQuoteAndAuthorize(db, ctx, id, ["quotes.view", "quotes.approve"]);
    if (
      q.status !== "approved" ||
      q.issued_version_id ||
      q.approved_by !== ctx.actor.profileId ||
      q.created_by === ctx.actor.profileId ||
      !(await queryOne("select quote_id from sales_quote_reviews where quote_id=$1", [id], db))
    )
      return denied();
    await updateQuoteLifecycle(id, { status: "expired" }, db);
    return { id };
  });
}
type SalesRow = {
  id: string;
  number: string;
  status: string;
  currency: string;
  total_value: number;
  created_by: string;
  brief_id: string;
  brief_version: number;
  issued_quote_id: string | null;
  accepted_quote_id: string | null;
  accepted_version_id: string | null;
  issued_version_id: string | null;
  approval_id: string | null;
  reviewer_notes: string | null;
  reviewer: string | null;
  review_status: string | null;
};
export async function salesOverview(
  ctx: RequestAuthorization,
  target: Parameters<typeof getSalesWorkspace>[1],
) {
  const workspace = await getSalesWorkspace(ctx, target);
  const rows = workspace.brief
    ? await query<SalesRow>(
        `select q.id,q.number,coalesce(${issueStageSql()},q.status) as status,q.currency,q.total_value,q.created_by,q.issued_version_id,q.accepted_version_id,r.brief_id,r.brief_version,b.issued_quote_id,b.accepted_quote_id,a.id approval_id,a.reviewer_notes,a.assigned_to reviewer,a.status review_status
 from sales_quote_reviews r join sales_briefs b on b.id=r.brief_id join quotes q on q.id=r.quote_id
 left join lateral(select id,assigned_to,reviewer_notes,status from human_approvals where approval_type='quote_send' and context_data->>'quote_id'=q.id::text and requested_by=$2 order by created_at desc limit 1) a on true
 where r.brief_id=$1 and q.created_by=$2 order by q.created_at desc,q.id desc`,
        [workspace.brief.id, ctx.actor.profileId],
      )
    : [];
  const quotes = rows
    .filter(
      (q) =>
        evaluateAuthorization({
          actor: ctx.actor,
          capability: "quotes.view",
          target: { resourceType: "quote", resourceId: q.id, ownerProfileId: q.created_by },
          overrides: ctx.overrides,
          now: ctx.now,
        }).allowed,
    )
    .map((q) => {
      if (
        q.approval_id &&
        !evaluateAuthorization({
          actor: ctx.actor,
          capability: "approvals.view",
          target: {
            resourceType: "human_approval",
            resourceId: q.approval_id,
            ownerProfileId: q.reviewer ?? undefined,
          },
          overrides: ctx.overrides,
          now: ctx.now,
        }).allowed
      )
        return {
          ...q,
          approval_id: null,
          reviewer_notes: null,
          review_status: null,
          reviewer: null,
        };
      return q;
    });
  return { ...workspace, quotes };
}
export async function getSalesHandoff(ctx: RequestAuthorization, id: string) {
  requirePilot();
  const q = await queryOne<{
    id: string;
    number: string;
    status: string;
    accepted_version_id: string | null;
    sales_brief_id: string;
    issued_quote_id: string | null;
    accepted_quote_id: string | null;
    issued_version_id: string | null;
    currency: string;
    total_value: number;
  }>(
    `select q.id,q.number,coalesce(${issueStageSql()},q.status) as status,q.accepted_version_id,q.issued_version_id,q.sales_brief_id,q.currency,q.total_value,b.issued_quote_id,b.accepted_quote_id from quotes q join sales_briefs b on b.id=q.sales_brief_id where q.id=$1 and q.created_by=$2`,
    [id, ctx.actor.profileId],
  );
  if (!q) return denied();
  requireResolvedCapability(ctx, "quotes.view", {
    resourceType: "quote",
    resourceId: id,
    ownerProfileId: ctx.actor.profileId,
  });
  await resolveSubject(ctx, { briefId: q.sales_brief_id });
  const blockers: string[] = [];
  let sheet: {
    id: string;
    number: string;
    status: string;
    owner: string | null;
    portions: Pick<
      JobSheetPortion,
      "name" | "amount" | "currency" | "target_invoice_date" | "status"
    >[];
  } | null = null;
  if (q.accepted_quote_id && q.accepted_quote_id !== id) blockers.push("Change order review");
  else if (q.issued_version_id && q.issued_quote_id !== id) blockers.push("Superseded quote");
  else if (q.status === "issued")
    blockers.push("Sending unconfirmed", "Client acceptance evidence");
  else if (q.status === "expired") blockers.push("Quotation expired");
  else if (q.status === "reconcile") blockers.push("Verify the issuance receipt");
  else if (q.status !== "accepted")
    blockers.push(
      q.issued_version_id
        ? "Client acceptance evidence"
        : q.status === "approved"
          ? "Authorized issuance"
          : "Manager approval",
    );
  else {
    const job = await queryOne<Pick<JobSheet, "id" | "sales_owner">>(
      "select id,sales_owner from job_sheets where quote_id=$1",
      [id],
    );
    if (
      !job ||
      job.sales_owner !== ctx.actor.profileId ||
      !evaluateAuthorization({
        actor: ctx.actor,
        capability: "job_sheets.view",
        target: { resourceType: "job_sheet", resourceId: job.id, ownerProfileId: job.sales_owner },
        overrides: ctx.overrides,
        now: ctx.now,
      }).allowed
    )
      blockers.push("Job sheet unavailable. Ask Accounting to verify the link.");
    else {
      const {
        jobSheet: j,
        portions,
        accountingOwnerActive,
        acceptedSnapshotMatches,
      } = await getJobSheetOperationsRead(job.id);
      if (j.sales_owner !== ctx.actor.profileId || j.quote_id !== id) return denied();
      for (const part of portions)
        requireResolvedCapability(ctx, "job_sheets.view", {
          resourceType: "job_sheet_portion",
          resourceId: part.id,
          ownerProfileId: j.sales_owner,
        });
      if (
        !acceptedSnapshotMatches ||
        j.accepted_quote_version_id !== q.accepted_version_id ||
        j.currency !== q.currency ||
        Number(j.total_amount) !== Number(q.total_value)
      )
        blockers.push("Accepted version or amount mismatch");
      if (!hasPoOrException(j.po_number, j.no_po_reason)) blockers.push("PO or exception reason");
      if (!j.special_billing_instructions?.trim()) blockers.push("Billing instructions");
      if (!accountingOwnerActive) blockers.push("Accounting owner");
      const plan = evaluateBillingPlan({
        totalAmount: j.total_amount,
        currency: j.currency,
        portions,
      });
      if (plan.blockers.some((part) => part.code === "invoice_date"))
        blockers.push("Invoice dates");
      if (plan.blockers.some((part) => part.code !== "invoice_date"))
        blockers.push("Billing allocation");
      sheet = {
        id: j.id,
        number: j.job_number ?? j.number,
        status: j.status,
        owner: j.accounting_owner,
        portions: portions.map(({ name, amount, currency, target_invoice_date, status }) => ({
          name,
          amount,
          currency,
          target_invoice_date,
          status,
        })),
      };
    }
  }
  return {
    quote: q.number,
    status: q.status,
    issuedVersion: q.issued_version_id,
    jobSheetStage: sheet?.status ?? "pending",
    sheet,
    blockers,
  };
}
