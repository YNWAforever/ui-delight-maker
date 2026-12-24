import { isGuidedSalesOwner } from "@/server/mcp/guided-sales-owner.server";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { callbackNotHeld } from "@/server/commands/callback-holds.server";
import { conversionEnabled } from "@/server/commands/consultation-conversion.server";
import { outcomesEnabled } from "@/server/commands/callback-outcomes.server";
import { AdminError } from "@/lib/admin/errors";
import { evaluateAuthorization } from "@/lib/admin/policy";
import { missingScope, scopeSchema } from "@/lib/sales-scope";
import {
  quotationEnabled,
  privateReviewer,
  privateReviewers,
  saved,
} from "@/server/commands/quotation-draft.server";
import { leadConfig, leadConsent, leadPermission } from "@/server/mcp/lead-draft-access.server";

import { salesDigestSql } from "@/server/commands/sales-guard.server";
import { savedLeadBindings } from "@/server/commands/lead-draft.server";
import { verifiedBriefSql } from "@/server/commands/campaign-brief.server";
import { consultationQuotesEnabled } from "@/server/commands/consultation-quote.server";
import { salesEnabled } from "@/server/commands/sales-brief.server";
import {
  GUIDED_DECISION_SCOPE,
  guidedQuoteDecisionEnabled,
} from "@/server/commands/guided-quote-decision.server";
import {
  guidedQuotationPdfEnabled,
  readyPdfConversions,
} from "@/server/commands/guided-quotation-pdf.server";
import {
  guidedIssueEnabled,
  visibleGuidedIssue,
  visibleGuidedIssues,
} from "@/server/commands/guided-quotation-issue.server";
import { quoteRequestAllowed } from "@/server/commands/guided-quote-approval.server";
import { renewalDraftEnabled } from "@/server/commands/renewal-pricing.server";
import { renewalFollowthroughEnabled } from "@/server/commands/guided-quote-subject.server";
import {
  followthroughStatus,
  followthroughStatuses,
} from "@/server/commands/guided-quotation-followthrough.server";
import {
  briefingRevisionStates,
  revisionEnabled,
} from "@/server/commands/guided-quotation-revision.server";
import { issuedLabel } from "@/server/commands/guided-issuance-status.server";
import { receiptFields } from "./issued-quotation.server";
import type { Signal } from "@/lib/sales-briefing";
import { query, type Queryable } from "@/server/db/neon.server";
import { can } from "./access.server";
import { displayName } from "./client-360-access.server";
import { type Reader, visible, eligibleLeadIds, stamp, displayRef } from "./briefing-access.server";
import { quotationAction } from "./sales-action-catalog.server";
import { acceptedHandoffPlans, ownedQuotes } from "./handoff.server";
const uat = "https://clientops-uat-20260930.vercel.app";
export const dealFollowUp = () => salesEnabled() && process.env.CLIENTOPS_DEAL_FOLLOW_UP === "true";
export const quoteLink = (id: string) => uat + "/quotes/" + id;

export async function readyDrafts(
  ctx: Parameters<Reader>[0],
  quotes: Awaited<ReturnType<typeof ownedQuotes>>,
  db: Queryable,
) {
  const ids = quotes
    .filter(
      (q) =>
        q.guided &&
        (q.status === "draft" || q.status === "revised") &&
        evaluateAuthorization({
          actor: ctx.actor,
          overrides: ctx.overrides,
          now: ctx.now,
          capability: "quotes.request_approval",
          target: { resourceType: "quote", resourceId: q.id, ownerProfileId: ctx.actor.profileId },
        }).allowed,
    )
    .map((q) => q.id);
  if (!ids.length) return new Map<string, boolean>();
  const rows = await query<{ id: string; ready: boolean }>(
    `select q.id, coalesce(b.version=r.brief_version and r.replaces_id is not distinct from b.issued_quote_id
      and coalesce(l.company_name,c.company_name)=v.scope->>'customer_name' and q.currency=v.scope->>'currency'
      and exists(select 1 from quote_templates t where t.id=q.quote_template_id and t.active and t.business_unit=q.business_unit)
      and q.valid_until>=current_date and r.digest=${salesDigestSql},false) ready
     from quotes q join sales_briefs b on b.id=q.sales_brief_id
     left join sales_quote_reviews r on r.quote_id=q.id and r.brief_id=b.id
     left join sales_brief_versions v on v.brief_id=b.id and v.version=r.brief_version
     left join leads l on l.id=b.lead_id left join clients c on c.id=b.client_id
     where q.id=any($1::uuid[]) and not exists(select 1 from human_approvals a
       where a.approval_type='quote_send' and a.context_data->>'quote_id'=q.id::text
       and a.status in ('pending','escalated') and a.superseded_by is null)`,
    [ids],
    db,
  );
  return new Map(rows.map((row) => [row.id, row.ready]));
}
export const draftSignals: Reader = async (ctx, _day, db, snapshot) => {
  if (!dealFollowUp() || !can(ctx, "quotes.view")) return [];
  const owner = ctx.actor.profileId;
  const config = leadConfig();
  if (config?.owner !== owner) return [];
  let binding: string;
  try {
    leadPermission(ctx);
    binding = await leadConsent(owner, db, false);
  } catch (error) {
    if (error instanceof AdminError && error.code === "FORBIDDEN") return [];
    throw error;
  }
  const scopes =
    consultationQuotesEnabled() && conversionEnabled() && outcomesEnabled()
      ? await query<{
          id: string;
          lead_id: string;
          created: string;
          scope: unknown;
          task_id: string;
          campaign_id: string;
          session_id: string;
          member_id: string;
        }>(
          `select b.id,b.lead_id,t.task_id,t.campaign_id,t.session_id,t.member_id,v.created_at created,v.scope-'customer_name' as scope
     from consultation_scope_reviews r join sales_briefs b on b.id=r.brief_id and b.lead_id=r.lead_id
     join sales_brief_versions v on v.brief_id=b.id and v.version=b.version
     join command_receipts cr on cr.id=r.receipt_id and cr.actor_id=r.owner_id
       and cr.idempotency_key=r.id::text and cr.scope='sales.brief' and cr.result->>'id'=b.id::text
     join leads l on l.id=b.lead_id and l.company_name=v.scope->>'customer_name'
     join consultation_conversion_reviews x on x.receipt_id=r.conversion_receipt_id and x.owner_id=r.owner_id
       and x.state='saved' and x.consent_digest=r.consent_digest
     join command_receipts conversion on conversion.id=x.receipt_id and conversion.actor_id=r.owner_id
       and conversion.scope='campaign.consultation.conversion' and conversion.idempotency_key=x.id::text
       and conversion.result->>'lead_id'=b.lead_id::text
     join callback_task_links t on t.task_id=x.task_id and t.actor_id=r.owner_id
     join tasks task on task.id=t.task_id and task.assigned_to=r.owner_id
     join sales_consultation_leads sl on sl.member_id=t.member_id and sl.session_id=t.session_id and sl.lead_id=b.lead_id
     join campaign_members m on m.id=t.member_id and m.campaign_id=t.campaign_id and m.follow_up_owner=r.owner_id
     join campaigns c on c.id=t.campaign_id and c.owner=r.owner_id
     join campaign_participation p on p.member_id=t.member_id and p.session_id=t.session_id
     join campaign_pilot_access pilot on pilot.profile_id=r.owner_id and pilot.can_reconcile and pilot.expires_at>now()
     left join campaign_private_people person on person.member_id=m.id
     join callback_outcome_reviews ar on ar.receipt_id=x.outcome_receipt_id and ar.actor_id=r.owner_id
       and ar.task_id=t.task_id and ar.state='saved' and ar.consent_digest=r.consent_digest
     join callback_outcomes o on o.review_id=ar.id and o.task_id=ar.task_id and o.actor_id=r.owner_id and o.outcome='interested'
     where l.status not in ('lost','won') and p.consultation and not p.unresolved and p.registration<>'cancelled'
       and not exists(select 1 from campaign_report_issues i where i.session_id=t.session_id and i.resolved_at is null)
       and not exists(select 1 from callback_outcomes later where later.task_id=t.task_id and later.version>o.version)
       and ${callbackNotHeld("m.id", "person.email", "m.raw_phone")}
       and r.consent_digest=$2 and r.owner_id=$1 and r.state='saved' and b.created_by=$1 and not exists(
       select 1 from quotes q where q.sales_brief_id=b.id or q.lead_id=b.lead_id)`,
          [owner, binding],
          db,
        )
      : [];
  const leads = await eligibleLeadIds(
    ctx,
    db,
    scopes.map((row) => row.lead_id),
  );
  const items: Signal[] = scopes
    .filter(
      (row) =>
        leads.has(row.lead_id) &&
        visible(ctx, "campaign", row.campaign_id) &&
        visible(ctx, "campaign_session", row.session_id) &&
        visible(ctx, "campaign_member", row.member_id) &&
        visible(ctx, "task", row.task_id),
    )
    .flatMap((row) => {
      const scope = scopeSchema.safeParse(row.scope);
      if (!scope.success) return [];
      const blockers = missingScope(scope.data).map((item) => (item === "Kpi" ? "KPI" : item));
      return [
        {
          key: "quote:" + row.id + ":scope",
          sales_action: quotationAction(
            blockers.length ? "blocked_review" : "draft_review",
            row.id,
            undefined,
            { source: "lead", id: row.lead_id },
          ),
          kind: "quote",
          group: "my_actions",
          priority: 2,
          created: stamp(row.created),
          due: null,
          owner: "You",
          label: displayRef(ctx, "Campaign scope", row.id),
          reason: blockers.length ? "Campaign scope incomplete" : "Scope ready for quotation",
          next: blockers.length
            ? "Confirm " + blockers.join(", ") + " before pricing."
            : "Check catalogue rates and prepare one unissued draft.",
          action_url: uat + "/leads/" + row.lead_id,
        },
      ];
    });
  if (!quotationEnabled(ctx) || !can(ctx, "approvals.view")) return items;
  const privateDrafts = await query<{
    id: string;
    review_id: string;
    draft_id: string;
    brief_id: string;
    status: string;
    created: string;
    reviewer_id: string;
    offer_reviewer_id: string | null;
    submission_receipt: string | null;
    company: string;
    total_value: number | null;
    currency: string | null;
  }>(
    `with briefs as (${verifiedBriefSql}), drafts as (${saved})
     select q.id,q.review_id,b.draft_id,q.brief_id,q.status,coalesce(q.decision_at,q.submitted_at) created,q.reviewer_id,
        q.offer->>'reviewer_id' offer_reviewer_id,q.submission_receipt,b.company_name company,
        q.offer->'total' total_value,q.offer->>'currency' currency
     from drafts q join briefs b on b.id=q.brief_id and b.receipt_id::text=q.offer->>'campaign_receipt'
     and b.hash=q.offer->>'source_hash' and b.company_name=q.offer->>'company'
     where q.offer->>'brief_id'=q.brief_id::text
     and ((q.offer->>'reviewer_id') is not distinct from q.reviewer_id
       or (q.offer->>'reviewer_id' is null and q.submission_receipt is not null and q.status<>'draft'))
     and (q.status='pending_manager' or (q.status='rejected' and exists(
       select 1 from command_receipts c where c.id=q.decision_receipt and c.actor_id=q.reviewer_id
       and c.scope=$4 and c.idempotency_key=q.id::text and c.result->>'digest'=q.digest and c.result->>'status'=q.status)))
     and not exists(select 1 from sales_quotation_drafts newer where newer.owner_id=q.owner_id
       and newer.brief_id=q.brief_id and (newer.created_at,newer.id)>(q.created_at,q.id))`,
    [owner, config.client, binding, "sales.quotation.decision", savedLeadBindings(binding)],
    db,
  );
  const visibleDrafts = privateDrafts.filter((row) => privateDraftPermissions(ctx, row));
  const reviewers = snapshot?.lifecycle
    ? await snapshot.lifecycle.privateReviewers(
        visibleDrafts
          .filter((row) => row.status === "pending_manager")
          .map((row) => ({
            id: row.id,
            brief_id: row.brief_id,
            scoped: !row.offer_reviewer_id && !!row.submission_receipt,
          })),
      )
    : null;
  for (const row of visibleDrafts) {
    const pending = row.status === "pending_manager";
    const reviewer = !pending
      ? undefined
      : reviewers
        ? reviewers.get(row.id)
        : (
            await privateReviewer(
              db,
              owner,
              row.brief_id,
              row.id,
              false,
              !row.offer_reviewer_id && !!row.submission_receipt,
            )
          )?.id;
    const waiting = pending && reviewer === row.reviewer_id;
    items.push({
      key: "private-quote:" + row.brief_id,
      sales_action: quotationAction(
        waiting ? "manager_waiting" : pending ? "blocked_review" : "draft_review",
        row.brief_id,
        row,
        { source: "private_quotation", id: row.id },
        row.brief_id,
      ),
      kind: "review",
      priority: 2,
      due: null,
      created: stamp(row.created),
      label: displayName(row.company, displayRef(ctx, "Private quotation", row.id)),
      group: waiting ? "waiting_on_others" : "my_actions",
      owner: waiting ? "Manager" : "You",
      reason: waiting
        ? "Pending manager decision"
        : pending
          ? "Reviewer needs attention"
          : "Changes requested",
      next: waiting
        ? "Wait for the assigned manager’s decision."
        : pending
          ? "Ask an administrator to check the assigned reviewer."
          : "Review the manager’s feedback before preparing a revision.",
      action_url: uat + "/api/quotation-review?id=" + row.review_id,
    });
  }
  return items;
};

function privateDraftPermissions(
  ctx: Parameters<Reader>[0],
  row: { id: string; draft_id: string; brief_id: string },
) {
  return (
    [
      ["sales_lead_draft", row.draft_id, "leads.view"],
      ["sales_campaign_brief", row.brief_id, "campaigns.view"],
      ["private_quotation", row.id, "approvals.view"],
      ["sales_quotation_draft", row.id, "quotes.view"],
    ] as const
  ).every(([resourceType, resourceId, capability]) =>
    [capability, "agents.run" as const].every(
      (required) =>
        evaluateAuthorization({
          actor: ctx.actor,
          overrides: ctx.overrides,
          now: ctx.now,
          capability: required,
          target: { resourceType, resourceId, ownerProfileId: ctx.actor.profileId },
        }).allowed,
    ),
  );
}

/** Created inside readCurrentSignals, never shared between briefing requests. */
export function briefingQuotes(ctx: RequestAuthorization, db: Queryable, batchLifecycle = false) {
  let quotes: ReturnType<typeof ownedQuotes> | undefined;
  let states: ReturnType<typeof briefingRevisionStates> | undefined;
  const owned = () => (quotes ??= ownedQuotes(ctx, undefined, db));
  const revisions = async () => {
    const rows = await owned();
    return (states ??= briefingRevisionStates(db, ctx, [
      ...new Set(
        rows.flatMap((q) => (q.guided && q.issued_quote_id && q.brief_id ? [q.brief_id] : [])),
      ),
    ]));
  };
  const owner = ctx.actor.profileId;
  const lifecycle = batchLifecycle
    ? {
        privateReviewers: (drafts: Parameters<typeof privateReviewers>[2]) =>
          privateReviewers(db, owner, drafts),
        async issuance(
          consent: string,
          quotes: Parameters<typeof visibleGuidedIssues>[3],
          now: string,
        ) {
          const { auth, issues } = await visibleGuidedIssues(db, owner, consent, quotes);
          return {
            issues,
            followthrough: auth ? await followthroughStatuses(db, auth, issues, now) : null,
          };
        },
        async accepted(quotes: Awaited<ReturnType<typeof ownedQuotes>>) {
          const states =
            revisionEnabled() && quotes.some((quote) => quote.guided && quote.issued_quote_id)
              ? await revisions()
              : null;
          return acceptedHandoffPlans(db, ctx, quotes, states);
        },
      }
    : null;
  return { owned, revisions, lifecycle };
}

export const guidedDecisions: Reader = async (ctx, day, db, snapshot = briefingQuotes(ctx, db)) => {
  if (
    !dealFollowUp() ||
    !guidedQuoteDecisionEnabled() ||
    !can(ctx, "quotes.view") ||
    !can(ctx, "approvals.view")
  )
    return [];
  const owned = await snapshot.owned();
  const issuance = guidedIssueEnabled() && leadConfig()?.owner === ctx.actor.profileId;
  const consent = issuance ? await leadConsent(ctx.actor.profileId, db, false) : null;
  const candidates = owned.filter(
    (q) =>
      q.guided &&
      !q.accepted_quote_id &&
      (((q.status === "approved" || q.status === "rejected") && !q.issued_version_id) ||
        (issuance && q.issue_stage && q.issued_quote_id === q.id)),
  );
  if (!candidates.length) return [];
  const pdfEnabled = guidedQuotationPdfEnabled();
  const rows = await query<{
    id: string;
    brief_id: string;
    number: string | null;
    status: "approved" | "rejected" | "sent" | "viewed";
    reviewer_notes: string | null;
    decided_at: string;
    receipt_id: string;
    superseded_by: string | null;
    followup_task_id: string | null;
    renewal_current: boolean;
    conversion_receipt: string | null;
    approval_id: string;
    lead_id: string | null;
    client_id: string | null;
    parent_quote_id: string | null;
    issued_quote_id: string | null;
  }>(
    `select q.id,q.sales_brief_id brief_id,q.number,q.status,a.id approval_id,a.reviewer_notes,a.decided_at,r.id receipt_id,
       q.lead_id,q.client_id,q.parent_quote_id,b.issued_quote_id,
       a.superseded_by,
       (select f.task_id from guided_quotation_followups f join tasks task on task.id=f.task_id
         where f.version_id=q.issued_version_id and f.quote_id=q.id and f.owner_id=q.created_by
           and f.state='active' and task.assigned_to=q.created_by and task.status<>'done' limit 1) followup_task_id,
       exists(select 1 from sales_renewal_drafts d
         join engagements e on e.id=d.engagement_id and e.owner=d.owner_id and e.client_id=d.client_id
         join deals deal on deal.id=d.deal_id and deal.renewal_engagement_id=d.engagement_id
         where d.brief_id=b.id and d.owner_id=q.created_by and d.client_id=q.client_id
           and q.deal_id=d.deal_id and q.account_id=d.account_id and deal.owner=d.owner_id
           and deal.status='open' and deal.stage='proposal' and deal.account_id=d.account_id
           and deal.quote_id=q.id and deal.currency=q.currency and deal.value=q.total_value) renewal_current
     ${pdfEnabled ? ",pdf.conversion_receipt" : ",null::uuid conversion_receipt"}
     from quotes q
     join sales_briefs b on b.id=q.sales_brief_id
     ${
       issuance
         ? `left join guided_quotation_issues recorded on recorded.quote_id=q.id and recorded.version_id=q.issued_version_id
          left join guided_quotation_issue_grants issue_grant on issue_grant.id=recorded.grant_id and issue_grant.quote_id=q.id
          left join command_receipts issue_decision on issue_decision.id=issue_grant.decision_receipt`
         : ""
     }
     join lateral(select id,assigned_to,reviewer_notes,decided_at,status,superseded_by from human_approvals
       where approval_type='quote_send' and context_data->>'quote_id'=q.id::text
       and status in ('approved','rejected')
       ${issuance ? "and (recorded.quote_id is null or id::text=issue_decision.idempotency_key)" : ""}
       order by decided_at desc,id desc limit 1) a on true
     join lateral(select id from command_receipts
       where scope=$2 and actor_id=a.assigned_to and idempotency_key=a.id::text
       and result is not null and result->>'quoteId'=q.id::text and result->>'approvalId'=a.id::text and result->>'decision'=a.status
       and a.status=case when q.status in ('sent','viewed') then 'approved' else q.status end
       ${issuance ? "and (recorded.quote_id is null or id=issue_decision.id)" : ""}
       order by created_at desc limit 1) r on true
     ${pdfEnabled ? "left join guided_quotation_pdfs pdf on pdf.quote_id=q.id" : ""}
     where q.id=any($1::uuid[]) and not exists(
       select 1 from quotes newer where newer.sales_brief_id=q.sales_brief_id
       and (newer.created_at,newer.id)>(q.created_at,q.id))`,
    [candidates.map((q) => q.id), GUIDED_DECISION_SCOPE],
    db,
  );
  const conversions = await readyPdfConversions(
    db,
    ctx,
    rows
      .filter(
        (row) =>
          row.status === "approved" &&
          !row.superseded_by &&
          !row.conversion_receipt &&
          visible(ctx, "human_approval", row.approval_id) &&
          visible(ctx, "sales_brief", row.brief_id),
      )
      .map((row) => row.id),
  );
  const byId = new Map(candidates.map((q) => [q.id, q]));
  const signals: Signal[] = [];
  const revisions =
    revisionEnabled() && rows.some((row) => row.issued_quote_id)
      ? await snapshot.revisions()
      : null;
  const actionable = rows.filter((row) => {
    const revision = revisions?.get(row.brief_id);
    return (
      !(
        revision &&
        ["editable_new", "editable_draft", "rejected", "change_order_required"].includes(
          revision.status,
        )
      ) &&
      visible(ctx, "human_approval", row.approval_id) &&
      visible(ctx, "sales_brief", row.brief_id)
    );
  });
  const lifecycle =
    consent !== null && snapshot.lifecycle
      ? await snapshot.lifecycle.issuance(
          consent,
          actionable.flatMap((row) => {
            const quote = byId.get(row.id);
            return quote && row.conversion_receipt && row.status !== "rejected" ? [quote] : [];
          }),
          day.now,
        )
      : null;
  for (const row of actionable) {
    const revision = revisions?.get(row.brief_id);
    const action = (stage: NonNullable<Signal["sales_action"]>["stage"]) =>
      quotationAction(stage, row.brief_id, byId.get(row.id));
    const base = {
      key: "quote:" + row.brief_id + ":decision",
      kind: "quote",
      priority: 2,
      created: stamp(row.decided_at),
      due: null,
      group: "my_actions",
      owner: "You",
      label:
        row.number && /^Q[0-9]{5,16}(?:-[0-9a-z]{1,12})?$/i.test(row.number)
          ? row.number
          : displayRef(ctx, "Quote", row.id),
    } as const;
    if (issuance && row.conversion_receipt && row.status !== "rejected") {
      const verified = lifecycle
        ? lifecycle.issues.get(row.id)
        : await visibleGuidedIssue(db, ctx.actor.profileId, row.id);
      const matchesDecision =
        verified &&
        verified.status !== "reconcile" &&
        verified.approvalId === row.approval_id &&
        verified.decision === row.receipt_id;
      if (matchesDecision && verified.status === "ready") {
        signals.push({
          ...base,
          decision: "approved",
          sales_action: action("issuance_review"),
          decision_receipt: verified.decision,
          pdf_receipt: verified.internal,
          conversion_receipt: verified.internal,
          pdf_url: uat + "/api/guided-quotation-pdf?id=" + row.id,
          reason: "Ready for issuance",
          next: "Review and issue quotation in your signed-in Sales browser. Sending is separate.",
          seeded_approval: verified.seeded,
          issue_url: verified.reviewUrl,
          action_url: verified.reviewUrl,
        });
      } else if (matchesDecision && verified.status === "issued" && verified.current) {
        const followed = lifecycle
          ? lifecycle.followthrough?.get(row.id)
          : await followthroughStatus(db, ctx.actor.profileId, row.id);
        const issued = {
          ...base,
          decision: "approved" as const,
          ...receiptFields(verified),
          created: verified.at,
          action_evidence_at: followed?.latest?.created_at ?? followed?.send?.created_at,
          send_receipt: followed?.send?.receipt_id,
          follow_up_task: followed?.followup?.task_id,
          follow_up_due: followed?.followup?.due_date,
          client_outcome: followed?.latest?.kind,
          client_outcome_receipt: followed?.latest?.receipt_id,
          accounting_url: followed?.accountingUrl,
        };
        if (!followed || followed.stage === "send_required") {
          signals.push({
            ...issued,
            sales_action: action(followed ? "manual_send" : "blocked_review"),
            reason: issuedLabel,
            next: "Download the issued PDF and copy the email or WhatsApp text. Record the manual send after it is sent.",
            send_url: followed?.sendUrl,
            action_url: followed?.sendUrl ?? verified.reviewUrl,
          });
        } else if (followed.stage === "awaiting_response" || followed.stage === "follow_up_due") {
          const due = followed.followup?.due_date;
          const canRecord =
            row.followup_task_id &&
            row.followup_task_id === followed.followup?.task_id &&
            evaluateAuthorization({
              actor: ctx.actor,
              overrides: ctx.overrides,
              now: ctx.now,
              capability: "tasks.update",
              target: {
                resourceType: "task",
                resourceId: row.followup_task_id,
                ownerProfileId: ctx.actor.profileId,
              },
            }).allowed;
          // The detailed briefing follows Singapore time. Only the action
          // projection uses the caller's business day, in either direction.
          const sales_action = action(
            !due || due > day.date
              ? "client_waiting"
              : canRecord
                ? "outcome_review"
                : "blocked_review",
          );
          if (followed.stage === "awaiting_response") {
            signals.push({
              ...issued,
              group: "waiting_on_others",
              sales_action,
              owner: "Client",
              reason: "Sent recorded by Sales · awaiting client response",
              next: `Follow up on ${due ?? "the agreed date"}.`,
              outcome_url: followed.outcomeUrl,
            });
          } else {
            signals.push({
              ...issued,
              sales_action,
              due: due ?? null,
              reason: "Quotation follow-up due",
              next: "Record the client outcome from the follow-up conversation.",
              outcome_url: followed.outcomeUrl,
              action_url: followed.outcomeUrl,
            });
          }
        } else if (followed.stage === "changes_requested") {
          signals.push({
            ...issued,
            sales_action: action("revision_review"),
            reason: "Client requested changes",
            next: "Review the client's factual note and prepare a replacement through the existing revision flow.",
            action_url: quoteLink(row.id),
          });
        } else if (followed.stage === "acceptance_pending") {
          signals.push({
            ...issued,
            group: "waiting_on_others",
            sales_action: action(
              verified.renewal &&
                row.renewal_current &&
                renewalDraftEnabled() &&
                renewalFollowthroughEnabled()
                ? "accounting_waiting"
                : "blocked_review",
            ),
            owner: "Accounting",
            reason: "Client indicated acceptance · Accounting verification required",
            next: "Share the authorized Accounting review with the person who verifies signed evidence.",
            outcome_url: followed.outcomeUrl,
            accounting_url: followed.accountingUrl,
          });
        } else if (followed.stage === "declined") {
          continue;
        } else if (followed.stage === "wrong_contact") {
          signals.push({
            ...issued,
            sales_action: action("outcome_review"),
            reason: "Contact needs review",
            next: "Check the recipient and evidence. A fresh outcome review can restart follow-up after correction.",
            outcome_url: followed.outcomeUrl,
            action_url: followed.outcomeUrl,
          });
        } else {
          signals.push({
            ...issued,
            sales_action: action("blocked_review"),
            reason: "Quotation send needs reconciliation",
            next: "Check the recorded send, task and receipt with the quotation owner.",
          });
        }
      } else {
        signals.push({
          ...base,
          // Historical versions remain visible only in the detailed reader.
          ...(matchesDecision && verified.status === "issued"
            ? {}
            : {
                sales_action: quotationAction("blocked_review", row.brief_id, undefined, {
                  source: "quote",
                  id: row.id,
                }),
              }),
          reason:
            matchesDecision && verified.status === "issued"
              ? "Historical quotation"
              : "Issuance needs review",
          next: "Check the current quotation, validity and issuer permission before proceeding.",
        });
      }
      continue;
    }
    if (row.status === "sent" || row.status === "viewed") continue;
    const pdfReady = row.status === "approved" && pdfEnabled && !!row.conversion_receipt;
    const conversionReady = row.status === "approved" && pdfEnabled && !pdfReady;
    const workspaceUrl = row.lead_id
        ? uat + "/leads/" + row.lead_id + "?tab=quotes"
        : row.client_id
          ? uat + "/clients/" + row.client_id + "?tab=quotes"
          : quoteLink(row.id),
      isReplacement =
        !!row.parent_quote_id || (!!row.issued_quote_id && row.issued_quote_id !== row.id),
      rejectedActionUrl =
        isReplacement && revision?.revisionUrl ? revision.revisionUrl : workspaceUrl;
    signals.push({
      ...base,
      reason:
        row.status === "rejected"
          ? "Changes requested"
          : pdfReady
            ? "Official quotation PDF ready"
            : "Approved internally",
      next:
        row.status === "rejected"
          ? "Review the manager’s feedback, revise the quotation and request a new browser-confirmed review."
          : pdfReady
            ? "The official PDF is ready for internal review and remains unissued. Open the returned PDF link in the signed-in Sales browser."
            : conversionReady
              ? "Open the Review official quotation link and confirm creation of one unissued PDF in your signed-in Sales browser."
              : "Prepare the official quotation for internal review. No client delivery yet.",
      sales_action:
        row.status === "rejected"
          ? action("revision_review")
          : conversionReady && conversions.get(row.id) === row.receipt_id
            ? action("pdf_review")
            : pdfReady
              ? action("issuance_review")
              : quotationAction("blocked_review", row.brief_id, undefined, {
                  source: "quote",
                  id: row.id,
                }),
      action_url: row.status === "rejected" ? rejectedActionUrl : quoteLink(row.id),
      decision: row.status,
      decision_receipt: row.receipt_id,
      reviewer_notes: row.reviewer_notes ?? "",
      ...(conversionReady
        ? { conversion_url: uat + "/api/guided-quotation-conversion?id=" + row.id }
        : {}),
      ...(pdfReady
        ? {
            pdf_url: uat + "/api/guided-quotation-pdf?id=" + row.id,
            pdf_receipt: row.conversion_receipt!,
            conversion_receipt: row.conversion_receipt!,
          }
        : {}),
    });
  }
  return signals;
};

export const guidedRevisions: Reader = async (
  ctx,
  _day,
  db,
  snapshot = briefingQuotes(ctx, db),
) => {
  if (
    !dealFollowUp() ||
    !revisionEnabled() ||
    !can(ctx, "quotes.view") ||
    !can(ctx, "approvals.view")
  )
    return [];
  const signals: Signal[] = [];
  const pilotOwner = leadConfig()?.owner;
  const canOpenWorkspace =
    pilotOwner === ctx.actor.profileId && isGuidedSalesOwner(ctx.session, pilotOwner);
  const states = await snapshot.revisions();
  const families = new Map<string, Awaited<ReturnType<typeof ownedQuotes>>[number]>();
  const owned = await snapshot.owned();
  const byId = new Map(owned.map((q) => [q.id, q]));
  for (const quote of owned)
    if (quote.guided && quote.issued_quote_id && quote.brief_id && !families.has(quote.brief_id))
      families.set(quote.brief_id, quote);
  for (const [briefId, quote] of families) {
    const state = states.get(briefId);
    if (!state) continue;
    if (
      state.status !== "editable_new" &&
      state.status !== "editable_draft" &&
      state.status !== "rejected" &&
      state.status !== "change_order_required"
    )
      continue;
    const original = state.original;
    if (!original) continue;
    const replacement = state.replacement as {
      number?: string | null;
      quoteId?: string;
      status?: string;
    } | null;
    const rawDelta = state.savedReceipt?.result.delta as
      | {
          currency: string;
          baseline_total: number;
          proposed_total: number;
          change: number;
          percent_change: number | null;
        }
      | undefined;
    const revisionDelta = rawDelta
      ? {
          currency: rawDelta.currency,
          baseline_total: rawDelta.baseline_total,
          proposed_total: rawDelta.proposed_total,
          change: rawDelta.change,
          percent_change: rawDelta.percent_change,
        }
      : undefined;
    const created =
      state.savedReceipt?.createdAt ??
      state.originalOutcome?.createdAt ??
      new Date(0).toISOString();
    const label =
      state.status === "editable_new" || state.status === "change_order_required"
        ? original.number
        : replacement?.number;
    const current = byId.get(replacement?.quoteId ?? original.quoteId);
    const familyVisible = current?.brief_id === briefId && visible(ctx, "sales_brief", briefId);
    const recordedAt =
      state.savedReceipt?.createdAt ??
      (replacement ? current?.updated_at : state.originalOutcome?.createdAt);
    if (state.status === "change_order_required") {
      signals.push({
        ...(familyVisible && {
          sales_action: quotationAction("blocked_review", briefId, undefined, {
            source: "quote",
            id: current.id,
          }),
        }),
        key: "quote:" + briefId + ":revision",
        kind: "quote",
        priority: 2,
        created: stamp(created),
        action_evidence_at: recordedAt && stamp(recordedAt),
        due: null,
        group: "my_actions",
        owner: "Authorized reviewer",
        label:
          label && /^Q[0-9]{5,16}(?:-[0-9a-z]{1,12})?$/i.test(label)
            ? label
            : displayRef(ctx, "Quote", replacement?.quoteId ?? quote.id),
        reason: "Change-order review required",
        next: "Keep the accepted quotation and job intact. Ask an authorized person to review the proposed change order.",
        replacement_reference: replacement?.number ?? undefined,
        client_outcome_receipt: state.originalOutcome?.receiptId,
      });
      continue;
    }
    const draft = state.status === "editable_draft" || state.status === "rejected";
    // Editing targets the issued original. A saved draft can independently
    // qualify for submission against the replacement's own permissions.
    const canSubmitReplacement =
      canOpenWorkspace &&
      state.status === "editable_draft" &&
      state.canRequestApproval &&
      current &&
      current.id === replacement?.quoteId &&
      quoteRequestAllowed(ctx, ctx.actor.profileId, current);
    const canRevise =
      canOpenWorkspace &&
      state.canSave &&
      state.seed &&
      byId.has(original.quoteId) &&
      (["quotes.view", "quotes.update", "quotes.create", "quotes.request_approval"] as const).every(
        (capability) =>
          evaluateAuthorization({
            actor: ctx.actor,
            overrides: ctx.overrides,
            now: ctx.now,
            capability,
            target: {
              resourceType: "quote",
              resourceId: original.quoteId,
              ownerProfileId: ctx.actor.profileId,
            },
          }).allowed,
      );
    // Only a verified pending review can turn a submission-only draft into
    // a button. Rejected drafts still require their own decision evidence.
    let stage: NonNullable<Signal["sales_action"]>["stage"] = "blocked_review";
    if (state.status === "editable_draft") {
      if (canSubmitReplacement) stage = canRevise ? "revision_review" : "draft_review";
    } else if (canRevise) {
      stage = state.status === "rejected" ? "draft_review" : "revision_review";
    }
    signals.push({
      ...(familyVisible && { sales_action: quotationAction(stage, briefId, current) }),
      key: "quote:" + briefId + ":revision",
      kind: "quote",
      priority: 2,
      created: stamp(created),
      action_evidence_at: recordedAt && stamp(recordedAt),
      due: null,
      group: "my_actions",
      owner: "You",
      label:
        label && /^Q[0-9]{5,16}(?:-[0-9a-z]{1,12})?$/i.test(label)
          ? label
          : displayRef(ctx, "Quote", quote.id),
      reason:
        state.status === "editable_new"
          ? "Client requested changes"
          : state.status === "editable_draft"
            ? "Replacement draft saved by Sales"
            : "Changes requested",
      next:
        state.status === "editable_new"
          ? "Review the client's factual note and prepare a replacement through the signed revision workspace."
          : state.status === "editable_draft"
            ? "Review the saved changes or request manager approval in your signed browser."
            : "Review the manager’s feedback and prepare the next replacement in the signed revision workspace.",
      action_url: state.revisionUrl,
      revision_url: state.revisionUrl,
      client_outcome: "changes_requested",
      client_outcome_receipt: state.originalOutcome?.receiptId,
      ...(draft
        ? {
            revision_receipt: state.savedReceipt?.id,
            replacement_reference: replacement?.number ?? undefined,
            replacement_status:
              state.status === "rejected" ? ("rejected" as const) : ("draft" as const),
            revision_delta: revisionDelta,
          }
        : {}),
      ...(state.status === "rejected" && state.assignedReviewer?.notes != null
        ? { reviewer_notes: state.assignedReviewer.notes }
        : {}),
    });
  }
  return signals;
};
