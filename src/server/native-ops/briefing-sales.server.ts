import { briefingQuotes, dealFollowUp, quoteLink, readyDrafts } from "./briefing-deals.server";
import { SLA_HOURS } from "@/lib/approval-sla";
import { AdminError } from "@/lib/admin/errors";
import { localDay, type BriefingDay, type Signal } from "@/lib/sales-briefing";
import { query, type Queryable } from "@/server/db/neon.server";
import {
  loadProfileAuthorizations,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { approvalViewAllowed } from "@/server/commands/guided-quote-approval.server";
import { salesEnabled } from "@/server/commands/sales-brief.server";
import { guidedDecisionBrowserConfig } from "@/server/mcp/guided-quote-request.server";
import {
  guidedManagerLinks,
  guidedManagerReviewUrl,
  guidedQuoteDecisionEnabled,
} from "@/server/commands/guided-quote-decision.server";
import { revisionEnabled } from "@/server/commands/guided-quotation-revision.server";
import { missingReviewerSql } from "./checks.server";
import { can, permitted } from "./access.server";
import {
  guidedApprovalEnabledFor,
  guidedApprovalReviewsAvailable,
  briefingApprovalLoader,
  pendingApprovalReviewFields,
  approvalEvidenceById,
} from "./guided-approval-signals.server";
import { quotationAction } from "./sales-action-catalog.server";
import { handoffPlan } from "./handoff.server";
import { renewalFindings } from "./renewal.server";
import {
  subjectFor,
  allowedLead,
  visible,
  displayRef,
  eligibleLeadIds,
  stamp,
  leadColumns,
  leadScope,
  ownedLeadLinks,
  type Reader,
  type LeadLinks,
} from "./briefing-access.server";

export const renewals: Reader = (ctx, day, db) => renewalSignals(ctx, day, db, false);
export const actionRenewals: Reader = (ctx, day, db) => renewalSignals(ctx, day, db, true);

async function renewalSignals(
  ctx: RequestAuthorization,
  day: BriefingDay,
  db: Queryable,
  detailed: boolean,
) {
  if (!can(ctx, "engagements.view") || !can(ctx, "accounts.view")) return [];
  const rows = await renewalFindings(ctx, db, day.date);
  const promised = new Set(
    detailed
      ? (
          await query<{ target_id: string }>(
            `select call.target_id::text target_id
             from sales_call_logs call join tasks t on t.id=call.task_id
             where call.actor_id=$1 and call.target_kind='engagement'
               and t.assigned_to=$1 and t.status<>'done' and t.due_date is not null
             union
             select receipt.result->>'engagementId' target_id
             from command_receipts receipt
             join tasks t on t.id::text=receipt.result->>'taskId'
             where receipt.scope='sales.call' and receipt.actor_id=$1
               and receipt.result->>'engagementId' is not null
               and t.assigned_to=$1 and t.status<>'done' and t.due_date is not null`,
            [ctx.actor.profileId],
            db,
          )
        ).map((row) => row.target_id)
      : [],
  );
  const dated = new Set(
    rows
      .filter((row) => row.rule !== "inactive_touch" && row.rule !== "renewal_90")
      .map((row) => row.subjectId),
  );
  return rows
    .filter(
      (finding) =>
        !detailed ||
        (!promised.has(finding.subjectId) &&
          finding.rule !== "renewal_90" &&
          (finding.rule !== "inactive_touch" || !dated.has(finding.subjectId))),
    )
    .filter((f) => visible(ctx, "engagement", f.subjectId) && visible(ctx, "client", f.targetId))
    .map<Signal>((f) => {
      const inactive = f.rule === "inactive_touch",
        overdue = f.rule === "renewal_overdue";
      return {
        key: "engagement:" + f.evidence,
        subject: subjectFor({ client_id: f.targetId }),
        sales_action: {
          stage: inactive ? "account_inactive" : "renewal_review",
          work: { source: "engagement", id: f.subjectId },
        },
        kind: inactive ? "inactivity" : "renewal",
        group: "my_actions",
        priority: overdue ? 1 : 4,
        created: stamp(f.observed),
        due: inactive ? null : f.renewalDate,
        ...(detailed && f.lastContactAt
          ? { last_contact_at: localDay(f.lastContactAt, day.zone) }
          : {}),
        label: displayRef(ctx, "Engagement", f.subjectId),
        reason: inactive
          ? "No recorded contact for 30 days"
          : overdue
            ? "Renewal overdue"
            : "Renewal within " + f.rule.split("_")[1] + " days",
        next: inactive
          ? "Check recent contact and agree on a follow-up."
          : "Confirm renewal intent and next steps with the account owner.",
        owner: "You",
      };
    });
}

type Approval = {
  id: string;
  status: string;
  created: string;
  reviewer: string | null;
  role: string | null;
  quote: string | null;
  lead: string | null;
  run: string | null;
  kind: string;
  requester: string | null;
};
const quoteLabel = (value: string | null, fallback: string) =>
  value && /^Q[0-9]{5,16}(?:-[0-9a-z]{1,12})?$/i.test(value) ? value : fallback;
const roleName = (role: string | null) =>
  ({
    sales: "Sales",
    manager: "Manager",
    accounting: "Accounting",
    admin: "Administrator",
    super_admin: "Administrator",
  })[role ?? ""] ?? "Reviewer";

async function commercialReader(
  ctx: Parameters<Reader>[0],
  day: Parameters<Reader>[1],
  db: Parameters<Reader>[2],
  loadApprovals?: ReturnType<typeof briefingApprovalLoader>,
  snapshot = briefingQuotes(ctx, db),
): Promise<Signal[]> {
  const id = ctx.actor.profileId;
  const candidates = salesEnabled() && can(ctx, "quotes.view") ? await snapshot.owned() : [];
  const allowedLinks = await eligibleLeadIds(
    ctx,
    db,
    candidates.flatMap((q) => (q.lead_id ? [q.lead_id] : [])),
  );
  const quotes = candidates.filter((q) => !q.lead_id || allowedLinks.has(q.lead_id));
  const quoteMap = new Map(quotes.map((q) => [q.id, q]));
  const revisions =
    revisionEnabled() && quotes.some((q) => q.issued_quote_id) ? await snapshot.revisions() : null;
  const approvalTable = loadApprovals ? await guidedApprovalReviewsAvailable(db) : false;
  const approvalEnabled = loadApprovals && approvalTable && guidedApprovalEnabledFor(id);
  const approvals = can(ctx, "approvals.view")
    ? await query<Approval & LeadLinks>(
        `
 select a.id,a.status,a.created_at created,a.assigned_to reviewer,p.role,a.approval_type kind,
 coalesce(a.requested_by_profile_id,proposal.requested_by_profile_id,r.created_by,a.requested_by) requester,
 case when a.approval_type='quote_send' then a.context_data->>'quote_id' when r.subject_type='quote' then r.subject_id::text end quote,
 l.id lead,r.id run,${leadColumns}
 from human_approvals a left join profiles p on a.assigned_to=p.id and p.status='active'
 left join agent_runs r on r.id=a.agent_run_id
 left join governed_reply_dispatches gd on gd.agent_run_id=r.id left join human_approvals proposal on proposal.id=gd.proposal_id
 left join leads l on (r.subject_type='lead' and r.subject_id=l.id) or
 (r.id is null and a.approval_type='agent_action' and a.context_data->>'lead_id'=l.id::text)
 ${ownedLeadLinks}
 where a.status in ('pending','escalated') and a.superseded_by is null
 and (a.assigned_to=$1 or coalesce(a.requested_by_profile_id,a.requested_by)=$1 or l.assigned_to=$1 or r.created_by=$1 or a.context_data->>'quote_id'=any($2::text[]))
 and (l.id is null or (l.assigned_to=$1 and ${leadScope}))
 order by a.created_at desc,a.id`,
        [id, [...quoteMap.keys()]],
        db,
      )
    : [];
  const noManager = new Set(
    can(ctx, "approvals.view") &&
      quotes.some((q) => q.guided && (q.status === "draft" || q.status === "revised"))
      ? (await query<{ id: string }>(missingReviewerSql(), [id], db)).map((q) => q.id)
      : [],
  );
  const ready =
    dealFollowUp() && can(ctx, "approvals.view")
      ? await readyDrafts(ctx, quotes, db)
      : new Map<string, boolean>();
  const approvalReviews = approvalEnabled
    ? await loadApprovals(
        db,
        [
          ...new Set(
            quotes
              .filter(
                (q) =>
                  q.guided &&
                  (["approved", "rejected", "pending_approval"].includes(q.status) ||
                    ((q.status === "draft" || q.status === "revised") &&
                      !q.issued_version_id &&
                      !q.accepted_quote_id &&
                      !noManager.has(q.id) &&
                      ready.get(q.id) === true)),
              )
              .map((q) => q.id),
          ),
        ],
        revisionEnabled() &&
          quotes.some((q) => q.issued_quote_id && (q.status === "draft" || q.status === "revised")),
      )
    : null;
  const deniedApprovals = new Set(approvalReviews?.deniedApprovals);
  // A legacy approval or a flag-off read has no guided view to establish
  // Sales visibility. Recheck these together in this same snapshot.
  const fallback = approvals.filter(
    (a) =>
      a.kind === "quote_send" &&
      a.quote &&
      quoteMap.get(a.quote)?.guided &&
      !deniedApprovals.has(a.id) &&
      approvalReviews?.reviews.get(a.quote)?.receipt?.approvalId !== a.id,
  );
  if (fallback.length) {
    const fresh = (await loadProfileAuthorizations(db, [id])).get(id);
    for (const a of fallback) {
      if (!fresh || !approvalViewAllowed(fresh, { id: a.id, assigned_to: a.reviewer }))
        deniedApprovals.add(a.id);
    }
  }
  const visibleApprovals = approvals.filter((a) => !deniedApprovals.has(a.id));
  const evidence = approvalTable
    ? await approvalEvidenceById(
        db,
        id,
        visibleApprovals
          .filter((a) => a.kind === "quote_send" && a.quote && quoteMap.get(a.quote)?.guided)
          .map((a) => a.id),
        approvalReviews?.reviews,
      )
    : null;
  const managerLinks = guidedQuoteDecisionEnabled()
    ? await guidedManagerLinks(
        db,
        id,
        visibleApprovals.flatMap((a) =>
          a.quote &&
          quoteMap.has(a.quote) &&
          approvalReviews?.reviews.get(a.quote)?.receipt?.approvalId !== a.id
            ? [{ quote: a.quote, id: a.id }]
            : [],
        ),
      )
    : null;
  const managerBrowser = guidedDecisionBrowserConfig();
  const results: Signal[] = [];
  const families = new Set<string>();
  for (const a of visibleApprovals) {
    const q = a.quote ? quoteMap.get(a.quote) : null;
    if (!q && (!a.lead || !allowedLead(ctx, a, a.lead))) continue;
    if (a.quote && !q) continue;
    if (
      a.reviewer !== id &&
      a.requester !== id &&
      !(q && a.kind === "quote_send" && q.status === "pending_approval")
    )
      continue;
    if (a.status === "escalated" && a.requester !== id && !q) continue;
    if (a.run && !visible(ctx, "agent_run", a.run)) continue;
    if (!permitted(ctx, "human_approval", a.id, a.reviewer ?? id)) continue;
    if (
      q &&
      ((q.accepted_quote_id && q.accepted_quote_id !== q.id) ||
        q.status === "accepted" ||
        q.status === "expired" ||
        q.status === "rejected")
    )
      continue;
    const family = q?.brief_id ?? q?.id;
    if (family && families.has(family)) continue;
    if (family) families.add(family);
    const valueSource =
      q && (!q.brief_id || visible(ctx, "sales_brief", q.brief_id)) ? q : undefined;
    const verifiedEvidence = evidence?.get(a.id);
    const verified = q ? approvalReviews?.reviews.get(q.id) : undefined;
    const pilotReview =
      verified?.receipt?.approvalId === a.id
        ? { pilot: true, ready: !!verified.current.managerUrl }
        : managerLinks?.get(a.id);
    if (pilotReview?.pilot) {
      const revision = q?.brief_id ? revisions?.get(q.brief_id) : null;
      if (revision?.status === "change_order_required") continue;
      const rawDelta = revision?.savedReceipt?.result.delta as
        | {
            currency: string;
            baseline_total: number;
            proposed_total: number;
            change: number;
            percent_change: number | null;
          }
        | undefined;
      const replacement = revision?.replacement as {
        number?: string | null;
        status?: string;
      } | null;
      const ready = pilotReview.ready && a.status === "pending" && q!.status === "pending_approval";
      const canOpenManagerReview =
        ready && managerBrowser?.c.owner === id && managerBrowser.reviewer === a.reviewer;
      const deadline = Date.parse(a.created) + SLA_HOURS * 3600000;
      results.push({
        key: family ? "quote:" + family + ":review" : "review:" + a.id,
        kind: "review",
        sales_action: quotationAction(
          ready ? "manager_waiting" : "blocked_review",
          family!,
          ready ? valueSource : undefined,
          { source: "quote", id: q!.id },
        ),
        subject: subjectFor(q!),
        label: quoteLabel(q!.number, displayRef(ctx, "Review", a.id)),
        group: ready ? "waiting_on_others" : "my_actions",
        reason: ready
          ? "Pending review"
          : a.status === "escalated"
            ? "Review needs reconciliation"
            : "Reviewer needs attention",
        priority: 2,
        created: stamp(a.created),
        due: ready ? localDay(new Date(deadline), day.zone) : null,
        owner: ready ? roleName(a.role) : "You",
        next: ready
          ? canOpenManagerReview
            ? "Share the Manager review link with the assigned manager. They sign in separately to decide."
            : "Wait for the assigned manager to review the quotation."
          : "Ask an administrator to check the reviewer assignment before a decision.",
        ...(dealFollowUp() ? { action_url: quoteLink(q!.id) } : {}),
        ...(canOpenManagerReview ? { manager_url: guidedManagerReviewUrl(a.id) } : {}),
        ...(revision?.status === "pending_review"
          ? {
              revision_url: revision.revisionUrl,
              revision_receipt: revision.savedReceipt?.id,
              approval_request_receipt: revision.requestReceipt?.id,
              replacement_reference: replacement?.number ?? undefined,
              replacement_status: "pending_review" as const,
              ...(rawDelta
                ? {
                    revision_delta: {
                      currency: rawDelta.currency,
                      baseline_total: rawDelta.baseline_total,
                      proposed_total: rawDelta.proposed_total,
                      change: rawDelta.change,
                      percent_change: rawDelta.percent_change,
                    },
                  }
                : {}),
            }
          : {}),
        ...(verifiedEvidence ?? {}),
      });
      continue;
    }
    const requested = a.status === "escalated",
      mine = requested || a.reviewer === id;
    const deadline = Date.parse(a.created) + SLA_HOURS * 3600000;
    const late = !requested && Date.parse(day.now) >= deadline;
    const owner = mine ? "You" : a.reviewer ? roleName(a.role) : "Reviewer assignment";
    results.push({
      key: family ? "quote:" + family + ":review" : "review:" + a.id,
      kind: "review",
      sales_action: family
        ? quotationAction(
            !mine && a.role === "manager" ? "manager_waiting" : "blocked_review",
            family,
            valueSource,
            q ? { source: "quote", id: q.id } : undefined,
          )
        : { stage: !mine && a.role === "manager" ? "manager_waiting" : "blocked_review" },
      subject: subjectFor(q ?? { lead_id: a.lead }),
      label: quoteLabel(q?.number ?? null, displayRef(ctx, "Review", a.id)),
      group: mine ? "my_actions" : "waiting_on_others",
      reason: requested ? "Changes requested" : late ? "Review overdue" : "Pending review",
      priority: late ? 1 : 2,
      created: stamp(a.created),
      due: requested ? null : localDay(new Date(deadline), day.zone),
      owner,
      next: requested
        ? "Review the feedback before preparing a revision."
        : mine
          ? "Review the request in the authorized approval queue."
          : late
            ? "Follow up with the reviewer. No decision has been recorded."
            : "Wait for the reviewer’s decision.",
      ...(dealFollowUp() && q ? { action_url: quoteLink(q.id) } : {}),
      ...(verifiedEvidence ?? {}),
    });
  }
  const acceptedPlans =
    snapshot.lifecycle && can(ctx, "job_sheets.view")
      ? await snapshot.lifecycle.accepted(
          quotes.filter(
            (quote) =>
              quote.status === "accepted" &&
              !families.has(quote.brief_id ?? quote.id) &&
              (!quote.accepted_quote_id || quote.accepted_quote_id === quote.id) &&
              (!quote.guided || !quote.issued_version_id || quote.issued_quote_id === quote.id),
          ),
        )
      : null;
  for (const q of quotes) {
    const family = q.brief_id ?? q.id;
    if (families.has(family) || q.status === "expired" || q.status === "rejected") continue;
    if (q.accepted_quote_id && q.accepted_quote_id !== q.id) continue;
    if (q.guided && q.issued_version_id && q.issued_quote_id !== q.id) continue;
    const common = {
      subject: subjectFor(q),
      priority: 2 as const,
      group: "my_actions" as const,
      owner: "You",
      created: stamp(q.updated_at),
      due: null,
      label: quoteLabel(q.number, displayRef(ctx, "Quote", q.id)),
    };
    if (q.guided && (q.status === "draft" || q.status === "revised")) {
      if (q.issued_version_id || q.accepted_quote_id || (!noManager.has(q.id) && !ready.has(q.id)))
        continue;
      if (q.issued_quote_id && revisionEnabled() && dealFollowUp() && can(ctx, "approvals.view")) {
        const revision = revisions?.get(family);
        if (
          revision?.status === "editable_draft" &&
          (revision.replacement as { quoteId?: string } | null)?.quoteId === q.id
        ) {
          families.add(family);
          continue;
        }
      }
      if (approvalReviews?.deniedRequests.has(q.id)) continue;
      const scopeChanged = !ready.get(q.id);
      const pendingFields =
        approvalEnabled && !noManager.has(q.id) && !scopeChanged
          ? pendingApprovalReviewFields(approvalReviews?.reviews.get(q.id))
          : {};
      const prepared = !!pendingFields.approval_review_url;
      results.push({
        ...common,
        key: "quote:" + family + ":routing",
        sales_action: quotationAction(
          prepared
            ? "submission_review"
            : noManager.has(q.id) || scopeChanged
              ? "blocked_review"
              : "draft_review",
          family,
          !scopeChanged && (!q.brief_id || visible(ctx, "sales_brief", q.brief_id)) ? q : undefined,
          { source: "quote", id: q.id },
        ),
        kind: "quote",
        reason: noManager.has(q.id)
          ? "No eligible manager assigned"
          : scopeChanged
            ? "Draft needs review"
            : "Draft ready for manager review",
        next: noManager.has(q.id)
          ? "Ask an administrator to check the reporting line before submission."
          : scopeChanged
            ? "Check the scope, quote details and validity date before requesting approval."
            : approvalEnabled
              ? prepared
                ? "Open the exact approval_review_url as Review and submit for approval after checking the total, validity, reviewer and any pricing exception reason. Only the signed-in salesperson can submit it in their browser."
                : "Ask Sasha to prepare the approval review, then open the exact returned approval_review_url as Review and submit for approval. Only the signed-in salesperson can submit it in their browser."
              : "Open the quote and check the scope, total and manager. Choose Submit for approval and confirm in your browser.",
        ...(dealFollowUp() ? { action_url: quoteLink(q.id) } : {}),
        ...pendingFields,
      });
      families.add(family);
    } else if (q.status === "accepted" && can(ctx, "job_sheets.view")) {
      try {
        const plan = acceptedPlans ? acceptedPlans.get(q.id) : await handoffPlan(ctx, q.id, db);
        if (!plan) continue;
        if (
          plan.accountingStage === "accounting_accepted" ||
          plan.accountingStage === "ready_for_accounting" ||
          plan.sheetStatus === "cancelled"
        )
          continue;
        results.push({
          ...common,
          key: "quote:" + family + ":handoff",
          kind: "handoff",
          sales_action: quotationAction("blocked_review", family, undefined, {
            source: "quote",
            id: q.id,
          }),
          reason: plan.title,
          next: "Check the handoff with Accounting before proceeding.",
        });
        families.add(family);
      } catch (error) {
        if (!(error instanceof AdminError && ["FORBIDDEN", "OUTSIDE_SCOPE"].includes(error.code)))
          throw error;
      }
    }
  }
  return results;
}

export const commercial: Reader = (ctx, day, db, snapshot) =>
  commercialReader(ctx, day, db, undefined, snapshot);
export const commercialWithGuidedApproval =
  (load: ReturnType<typeof briefingApprovalLoader>): Reader =>
  (ctx, day, db, snapshot) =>
    commercialReader(ctx, day, db, load, snapshot);
