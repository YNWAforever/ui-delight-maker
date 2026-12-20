import {
  loadClientSessionCatalog,
  matchClientSessionCatalog,
  type ClientSessionCatalog,
  type ClientSessionDirectoryNode as Node,
} from "./client-session-directory.server";
import type { ClientSessionStep, ClientSessionWork } from "@/lib/client-sessions";
import type { BriefingDay } from "@/lib/sales-briefing";
import type { HandoffPlan } from "@/lib/native-workforce";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { query, queryOne, type Queryable } from "@/server/db/neon.server";
import {
  pendingComparisons,
  proposalAccess,
  proposalAlternativesEnabled,
  proposalOptionSet,
  readProposalOpportunities,
  requireProposalCapabilities,
} from "@/server/commands/proposal-alternatives.server";
import { readSavedPromotion } from "@/server/commands/proposal-option-promotion.server";
import { getSalesWorkspace, salesEnabled } from "@/server/commands/sales-brief.server";
import {
  readRenewalDrafts,
  renewalDraftEnabled,
  renewalInvitation,
} from "@/server/commands/renewal-draft.server";
import { readGuidedApprovalStatusEvidence } from "@/server/commands/guided-quote-approval.server";
import { verifiedGuidedPdf } from "@/server/commands/guided-quotation-pdf.server";
import { visibleGuidedIssue } from "@/server/commands/guided-quotation-issue.server";
import {
  followthroughStatus,
  OUTCOME_SCOPE,
  SEND_SCOPE,
} from "@/server/commands/guided-quotation-followthrough.server";
import {
  optionalRevisionState,
  revisionEnabled,
} from "@/server/commands/guided-quotation-revision.server";
import {
  acceptancePath,
  acceptedSheet,
  handoffEnabled,
  issuedRecord,
} from "@/server/commands/quotation-handoff.server";
import { leadConfig } from "@/server/mcp/lead-draft-access.server";
import { can } from "./access.server";
import { refFor, visible } from "./briefing-access.server";
import { canUseSalesActionCentre, readRankedSalesActions } from "./briefing.server";
import { clientDirectory, displayName, section } from "./client-360-access.server";
import { readPrivateSalesEvidence } from "./client-session-private.server";
import {
  readOperationsSalesEvidence,
  sessionItem,
  checked,
  deniedAccess,
  ownsCatalog,
  indexWinners,
  key,
  type Winner,
  type Offer,
} from "./client-session-operations.server";
import { buildRenewalPlan, renewalPlannerEnabled } from "./renewal-planning.server";
import type {
  ClientSessionCheck,
  ClientSessionEvidence,
  ClientSessionExpectation,
} from "./client-session-evidence.types";

export type ClientSessionRankedEvidence = {
  evidence: ClientSessionEvidence[];
  rankedActionReferences: readonly string[];
  unavailable: readonly string[];
};

/** Apply only the direct winners to a fresh Task 2 catalog. A project's
 * rolled-up task or quotation is searchable by its own reference exactly once. */
export function withClientSessionActions(
  catalog: ClientSessionCatalog,
  result: ClientSessionRankedEvidence,
): ClientSessionCatalog {
  if (!catalog.complete || result.unavailable.length)
    return {
      complete: false,
      unavailable: [...catalog.unavailable, ...result.unavailable],
      nodes: new Map(),
    };
  const nodes = new Map(catalog.nodes);
  const matches = new Map<string, Node[]>();
  for (const { work, locator, actionReferences } of result.evidence) {
    const node = nodes.get(work.reference);
    if (!node || key(locator) !== key(node.locator)) continue;
    for (const ref of actionReferences) {
      const entries = matches.get(ref) ?? [];
      entries.push(node);
      matches.set(ref, entries);
    }
  }
  for (const ref of result.rankedActionReferences) {
    const candidates = matches.get(ref) ?? [];
    const direct = candidates.filter(
      (n) =>
        !candidates.some(
          (other) =>
            other.parentReference === n.reference ||
            (n.locator.source === "engagement" &&
              !!n.locator.dealId &&
              other.locator.source === "quote" &&
              other.locator.dealId === n.locator.dealId),
        ),
    );
    if (direct.length !== 1) continue;
    const node = nodes.get(direct[0].reference)!;
    nodes.set(node.reference, { ...node, aliases: [...node.aliases, ref] });
  }
  return { ...catalog, nodes };
}

/** Task 2 treats company aliases as names. Resolve an exact action to its
 * stable work reference before applying the usual scope and hint checks. */
export function matchRankedClientSessionCatalog(
  catalog: ClientSessionCatalog,
  result: ClientSessionRankedEvidence,
  selector: string,
  options?: Parameters<typeof matchClientSessionCatalog>[2],
): ReturnType<typeof matchClientSessionCatalog> {
  if (!catalog.complete || result.unavailable.length) return { matches: [] };
  const ref = selector.normalize("NFKC").trim().toLowerCase();
  if (!result.rankedActionReferences.includes(ref))
    return matchClientSessionCatalog(catalog, selector, options);
  const focused = [...withClientSessionActions(catalog, result).nodes.values()].filter((node) =>
    node.aliases.includes(ref),
  );
  return focused.length === 1
    ? matchClientSessionCatalog(catalog, focused[0].reference, options)
    : { matches: [] };
}

const note = (label: string, reason: string, owner = "You", due: string | null = null): Offer => ({
  action: owner === "You" ? "read_only" : "waiting",
  owner,
  due,
  label,
  reason,
});

function rankedOffer({ row, signal }: Winner): Offer {
  const { owner, due, amount, reason, link } = row;
  const base = { owner, due, reason, ...(amount && { amount }) };
  const stage = signal.sales_action!.stage;
  const review = link && new URL(link.url).searchParams.get("id");
  const button = (expires_at?: string) =>
    link ? { link: { ...link, ...(expires_at && { expires_at }) } } : {};
  const version = signal.issued_version;
  switch (stage) {
    case "proposal_choice_review":
      return link && review
        ? {
            ...base,
            action: "proposal_promotion",
            label: "Confirm the chosen option in your browser.",
            expectation: { review_id: review },
            ...button(signal.proposal_promotion_expires_at),
          }
        : {
            ...base,
            action: "proposal_comparison",
            label: "Review the saved comparison and choose an option.",
          };
    case "submission_review":
      if (link && review)
        return {
          ...base,
          action: "quotation_submission",
          label: "Review and submit for manager approval.",
          expectation: { review_id: review },
          ...button(signal.approval_review_expires_at),
        };
      break;
    case "manager_waiting":
      return {
        ...base,
        action: "quotation_decision",
        owner: "Manager",
        label: "Wait for the assigned manager’s decision.",
        ...(signal.approval_id && { expectation: { review_id: signal.approval_id } }),
        ...button(),
      };
    case "pdf_review":
      if (link && signal.decision_receipt)
        return {
          ...base,
          action: "quotation_pdf",
          label: "Review the approved quotation and create its unissued PDF.",
          expectation: { review_id: signal.decision_receipt },
          ...button(),
        };
      break;
    case "issuance_review":
      if (link && signal.pdf_receipt)
        return {
          ...base,
          action: "quotation_issue",
          label: "Review and issue the current version.",
          expectation: { review_id: signal.pdf_receipt },
          ...button(),
        };
      break;
    // A direct browser route has no separate review row. Pin its verified
    // input receipt and version, never the receipt it is meant to produce.
    case "manual_send":
      if (link && version && signal.issue_receipt)
        return {
          ...base,
          action: "manual_send",
          label: "Record a manual send only after sending it.",
          expectation: { version, review_id: signal.issue_receipt },
          ...button(),
        };
      break;
    case "outcome_review":
      if (link && version && signal.send_receipt)
        return {
          ...base,
          action: "client_outcome",
          label: "Record the client’s response.",
          expectation: { version, review_id: signal.client_outcome_receipt ?? signal.send_receipt },
          ...button(),
        };
      break;
    case "revision_review": {
      const prior =
        signal.revision_receipt ?? signal.client_outcome_receipt ?? signal.decision_receipt;
      if (link && prior)
        return {
          ...base,
          action: "quotation_revision",
          label: "Review the requested changes.",
          expectation: { review_id: prior },
          ...button(),
        };
      break;
    }
    case "accounting_waiting":
      return {
        ...base,
        action: "accounting_handoff",
        owner: "Accounting",
        label: "Wait for Accounting to verify acceptance.",
        ...(version && { expectation: { version } }),
        ...button(),
      };
    case "reply_review":
      return note("Review the approved reply. Copy it only on request.", reason);
    case "blocked_review":
      return note("Check the current evidence with the responsible person.", reason, owner, due);
    case "draft_review":
      return {
        ...base,
        action: "read_only",
        label: "Review the current scope, pricing and approval requirements.",
      };
  }
  return { ...base, action: owner === "You" ? "read_only" : "waiting", label: row.next };
}

function handoff(plan: HandoffPlan): Offer {
  const missing = plan.checks.filter((check) => !check.ok).map((check) => check.label);
  return note(plan.next, [plan.title, ...missing].join(" · "), "Accounting");
}

async function workspaceFacts(
  ctx: RequestAuthorization,
  db: Queryable,
  day: BriefingDay,
  nodes: Node[],
) {
  const facts = new Map<string, Offer>();
  const owner = ctx.actor.profileId;
  if (!salesEnabled()) return facts;
  const accounts = new Map((await clientDirectory(ctx, db, day.zone)).map((t) => [t.id, t]));
  const leads = await query<{ id: string; next: string }>(
    `select id,qualification_data->>'next_action' as next from leads where assigned_to=$1 and qualification_data->>'next_action' in ('Schedule discovery call','Send intro deck','Request more info','Disqualify')`,
    [owner],
    db,
  );
  const recorded = new Map(leads.map((l) => [l.id, l.next]));
  const subjects = await query<{ id: string; subject: string }>(
    `select id,coalesce(lead_id,client_id) subject from sales_briefs where created_by=$1`,
    [owner],
    db,
  );
  const projects = new Set(subjects.map((p) => p.subject));
  const authorized = new Set(
    subjects.filter((p) => visible(ctx, "sales_brief", p.id)).map((p) => p.id),
  );
  for (const n of nodes) {
    const loc = n.locator;
    if (loc.source !== "client" && loc.source !== "lead") continue;
    const target = accounts.get(loc.accountId ?? loc.id);
    if (!target || !section(ctx, target, "commercial")) continue;
    const next = loc.source === "lead" ? recorded.get(loc.id) : null;
    if (next) facts.set(n.reference, note("Check the recorded next step.", next));
    if (!projects.has(loc.id)) continue;
    const workspace = await getSalesWorkspace(
      ctx,
      loc.source === "client" ? { clientId: loc.id } : { leadId: loc.id },
      db,
    );
    const allowed = workspace.projects.filter((p) => authorized.has(p.id));
    if (!allowed.length) continue;
    const titles = allowed
      .slice(0, 3)
      .map((p) =>
        displayName(
          p.title?.replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi, ""),
          "Sales project",
        ),
      );
    facts.set(
      n.reference,
      note(
        allowed.length > 1 ? "Choose a project." : "Review the recorded project scope.",
        [...titles, ...(next ? ["Recorded next step · " + next] : [])].join(" · "),
      ),
    );
  }
  return facts;
}

async function proposalTargets(ctx: RequestAuthorization, db: Queryable, nodes: Node[]) {
  const offers = new Map<string, Offer>();
  if (!proposalAlternativesEnabled() || leadConfig()?.owner !== ctx.actor.profileId) return offers;
  const ids = nodes.flatMap((n) =>
    n.locator.source === "deal" && !n.locator.engagementId ? [n.locator.id] : [],
  );
  if (!ids.length) return offers;
  try {
    requireProposalCapabilities(ctx);
    const targets = await readProposalOpportunities(db, ctx, ids);
    const owner = ctx.actor.profileId;
    const access = await proposalAccess(owner, db, false);
    const pending = await pendingComparisons(db, access, targets);
    for (const deal of targets) {
      const review = pending.get(deal.id);
      if (review)
        offers.set(deal.id, {
          action: "proposal_comparison",
          owner: "You",
          due: null,
          label: "Review the proposed alternatives.",
          reason: "Comparison awaiting confirmation",
          expectation: { review_id: review.id },
          link: {
            label: "Review proposal options",
            audience: "you",
            url: review.url,
            expires_at: review.expires_at,
          },
        });
      else if (!pending.has(deal.id) && !deal.quote_id)
        offers.set(deal.id, {
          action: "prepare_proposal_alternatives",
          owner: "You",
          due: null,
          label: "Confirm the options and scope to compare.",
          reason: "Open opportunity",
          call: {
            name: "prepare_proposal_alternatives",
            arguments: { opportunity_reference: refFor(owner, "proposal-opportunity:" + deal.id) },
          },
        });
    }
    return offers;
  } catch (error) {
    if (deniedAccess(error)) return offers;
    throw error;
  }
}

async function renewalEvidence(
  ctx: RequestAuthorization,
  db: Queryable,
  day: BriefingDay,
  nodes: Node[],
) {
  const owner = ctx.actor.profileId;
  const result = new Map<string, { stage: string; offer: Offer; quote?: string }>();
  const ids = nodes.flatMap((n) => (n.locator.source === "engagement" ? [n.locator.id] : []));
  if (!ids.length || !renewalDraftEnabled() || leadConfig()?.owner !== owner) return result;
  const saved = await readRenewalDrafts(db, owner, { engagements: ids });
  for (const n of nodes) {
    const loc = n.locator;
    if (loc.source !== "engagement") continue;
    if (loc.dealId) {
      const current = saved.filter(
        ({ summary: s }) =>
          s.engagement_id === loc.id &&
          s.client_id === loc.clientId &&
          s.opportunity.deal_id === loc.dealId,
      );
      if (current.length !== 1) continue;
      const s = current[0].summary;
      const progress = s.progress;
      const responsible = progress?.next_owner;
      const next =
        responsible === "Assigned manager"
          ? "Manager"
          : responsible === "Sales"
            ? "You"
            : responsible;
      result.set(loc.id, {
        stage: progress?.stage ?? s.quotation.status,
        quote: s.quotation.quote_id,
        offer: note(
          "Review the current renewal quotation.",
          progress?.label ?? "Saved renewal draft",
          next,
        ),
      });
    } else if (renewalPlannerEnabled()) {
      const invitation = await renewalInvitation(db, owner, loc.id);
      if (
        !invitation ||
        invitation.source.client_id !== loc.clientId ||
        invitation.source.quote_id !== loc.baselineQuoteId
      )
        continue;
      const review = "review" in invitation ? invitation.review : null;
      if (review) {
        result.set(loc.id, {
          stage: "awaiting_browser",
          offer: {
            owner: "You",
            due: n.date,
            action: "renewal_draft",
            label: "Confirm the private renewal draft.",
            reason: "Renewal review ready",
            expectation: { review_id: review.id },
            link: {
              label: "Review renewal draft",
              url: review.url,
              audience: "you",
              expires_at: review.expires_at,
            },
          },
        });
        continue;
      }
      const plan = await buildRenewalPlan(
        db,
        ctx,
        { engagement_id: loc.id, baseline_quote_id: loc.baselineQuoteId ?? undefined },
        new Date(day.now),
        true,
      );
      const baseline = plan.baseline as { status: string; quote_id?: string } | undefined;
      if (
        plan.status !== "preview" ||
        !baseline ||
        (loc.baselineQuoteId && baseline.quote_id !== loc.baselineQuoteId) ||
        !["verified", "unavailable"].includes(baseline.status)
      )
        continue;
      result.set(loc.id, {
        stage: n.stage,
        offer: {
          owner: "You",
          due: n.date,
          action: "prepare_renewal_draft",
          label: "Confirm the renewal goal, scope and rates.",
          reason: baseline.quote_id
            ? "Accepted baseline verified."
            : "No verified baseline. Confirm current rates.",
          call: {
            name: "prepare_renewal_draft",
            arguments: {
              engagement_id: loc.id,
              ...(baseline.quote_id && { baseline_quote_id: baseline.quote_id }),
            },
          },
        },
      });
    }
  }
  return result;
}

// Task 7 may supply the other two projections from the same snapshot. Return
// one merged set so the current winner is applied once, including private work.
export async function readCommercialSalesEvidence(
  ctx: RequestAuthorization,
  db: Queryable,
  day: BriefingDay,
  catalog: ClientSessionCatalog,
  privateRows?: ClientSessionEvidence[],
  operationsRows?: ClientSessionEvidence[],
): Promise<ClientSessionRankedEvidence> {
  const empty = (unavailable: readonly string[]) => ({
    evidence: [],
    rankedActionReferences: [],
    unavailable,
  });
  if (!catalog.complete) return empty(catalog.unavailable);
  if (!canUseSalesActionCentre(ctx)) return empty([]);
  const owner = ctx.actor.profileId;
  if (!ownsCatalog(owner, catalog)) return empty([]);
  const ranking = await readRankedSalesActions(ctx, day, db);
  if (ranking.unavailable.length) return empty(ranking.unavailable);
  const index = indexWinners(ranking, catalog);
  const rankedActionReferences = ranking.ranked.map((row) => row.reference);
  const records = new Map<string, ClientSessionEvidence>();
  for (const entry of [
    ...(privateRows ?? (await readPrivateSalesEvidence(ctx, db, day, catalog))),
    ...(operationsRows ?? (await readOperationsSalesEvidence(ctx, db, day, catalog, index))),
  ]) {
    const node = catalog.nodes.get(entry.work.reference);
    if (!node || key(node.locator) !== key(entry.locator)) continue;
    records.set(node.reference, {
      ...entry,
      actionReferences: (index.get(node.reference) ?? []).map((w) => w.row.reference),
    });
  }
  const nodes = [...catalog.nodes.values()];
  const facts = await workspaceFacts(ctx, db, day, nodes);
  const proposals = await proposalTargets(ctx, db, nodes);
  const renewals = await renewalEvidence(ctx, db, day, nodes);
  const quotes = await ranking.snapshot.owned();
  const accepted = can(ctx, "job_sheets.view")
    ? await ranking.snapshot.lifecycle!.accepted(quotes.filter((q) => q.status === "accepted"))
    : new Map<string, HandoffPlan>();
  const byQuote = new Map(quotes.map((q) => [q.id, q]));
  for (const node of nodes) {
    const loc = node.locator;
    const direct = index.get(node.reference) ?? [];
    const refs = direct.map((w) => w.row.reference);
    const winner = direct[0];
    let stage = node.stage;
    let offer: Offer | null = null;
    switch (loc.source) {
      case "account":
      case "client":
      case "lead":
        offer = winner ? rankedOffer(winner) : (facts.get(node.reference) ?? null);
        break;
      case "quote": {
        const quote = byQuote.get(loc.id);
        if (!quote) continue;
        if (loc.privateQuoteId) {
          if (!records.has(node.reference)) continue;
          if (quote.status !== "accepted") {
            if (!handoffEnabled() || !["sent", "viewed"].includes(quote.status)) continue;
            const issued = await issuedRecord(db, loc.id);
            if (!issued?.matches || !issued.valid) continue;
            stage = "acceptance_required";
            offer = {
              owner: "Accounting",
              due: null,
              label: "Wait for Accounting to verify client evidence.",
              reason: "Current issued version",
              action: "accounting_handoff",
              expectation: { version: issued.version_number },
              link: {
                label: "Accounting review",
                audience: "accounting",
                url: leadConfig()!.origin + acceptancePath(loc.id, issued.id),
              },
            };
            break;
          }
        }
        const plan = accepted.get(loc.id);
        if (plan) {
          stage = plan.title;
          offer = handoff(plan);
        } else if (winner) {
          offer = rankedOffer(winner);
          stage = winner.row.reason;
        } else if (quote.status === "pending_approval" && quote.number) {
          const status = await readGuidedApprovalStatusEvidence(db, owner, quote.number);
          const review = status?.review;
          if (
            !status?.expired &&
            review?.receipt?.quoteId === loc.id &&
            review.current.approvalStatus === "pending"
          ) {
            stage = "pending_manager";
            offer = {
              ...note("Wait for the assigned manager’s decision.", "Approval pending", "Manager"),
              action: "quotation_decision",
              expectation: { review_id: review.receipt.approvalId },
            };
          }
        } else if (quote.issue_stage === "issued" && quote.issued_quote_id === quote.id) {
          // A draft replacement can win the queue while the issued original
          // remains valid. Never transfer the replacement's link to it.
          const follow = await followthroughStatus(db, owner, quote.id);
          const issued = follow?.quote ?? (await visibleGuidedIssue(db, owner, quote.id));
          if (issued?.status === "issued" && issued.current) {
            stage = follow?.stage ?? "issued";
            if (stage === "declined")
              offer = note("No further follow-up is due.", "Client declined.");
            else if (stage === "acceptance_pending")
              offer = note(
                "Wait for Accounting to verify acceptance.",
                "Client indicated acceptance.",
                "Accounting",
              );
            else if (stage === "awaiting_response")
              offer = note(
                "Wait for the client’s response.",
                "Send recorded by Sales.",
                "Client",
                follow?.followup?.due_date,
              );
            else if (stage === "changes_requested")
              offer = note(
                "Check the current replacement before continuing.",
                "The issued original remains eligible while valid.",
              );
          }
        }
        break;
      }
      case "job": {
        const plan = accepted.get(loc.quoteId);
        if (!plan || byQuote.get(loc.quoteId)?.accepted_version_id !== loc.acceptedVersionId)
          continue;
        stage = plan.title;
        offer = handoff(plan);
        break;
      }
      case "deal":
        if (winner) offer = rankedOffer(winner);
        else offer = proposals.get(loc.id) ?? null;
        break;
      case "engagement": {
        const renewal = renewals.get(loc.id);
        if (renewal) {
          stage = renewal.stage;
          offer = renewal.offer;
        } else if (winner) offer = rankedOffer(winner);
        break;
      }
      default:
        continue;
    }
    records.set(node.reference, sessionItem(owner, node, stage, offer, refs));
  }

  // Roll up only directory-proven relationships. Keep the complete order
  // across siblings and never fall through to a different project or client.
  for (const node of nodes) {
    const loc = node.locator;
    if (loc.source !== "engagement" && loc.source !== "deal") continue;
    const current = records.get(node.reference);
    if (!current) continue;
    const renewal = loc.source === "engagement" ? renewals.get(loc.id) : undefined;
    const children =
      loc.source === "engagement"
        ? [...records.values()].filter(
            (e) =>
              e.locator.source === "quote" &&
              e.locator.id === renewal?.quote &&
              e.locator.dealId === loc.dealId,
          )
        : node.children.flatMap((r) => (records.has(r) ? [records.get(r)!] : []));
    const targets = [current, ...children];
    const ordered = rankedActionReferences.filter((ref) =>
      targets.some((e) => e.actionReferences.includes(ref)),
    );
    const selected = targets.find((e) => e.actionReferences.includes(ordered[0]));
    const fallback = children.find(
      (e) =>
        e.locator.source === "quote" &&
        e.step &&
        e.locator.id === (loc.source === "deal" ? loc.quoteId : renewal?.quote),
    );
    const focused = selected ?? fallback ?? current;
    const step = focused.step;
    records.set(node.reference, sessionItem(owner, node, current.work.stage, step, ordered));
  }
  return { evidence: [...records.values()], rankedActionReferences, unavailable: [] };
}

const no = { outcome: "unverified" } as const;
const lost = { outcome: "unavailable" } as const;

async function verifyFollowthrough(
  db: Queryable,
  owner: string,
  id: string,
  action: "manual_send" | "client_outcome",
  pin: ClientSessionExpectation,
  receipt?: string,
): Promise<ClientSessionCheck> {
  if (!receipt || !pin.version || !pin.review_id) return no;
  const state = await followthroughStatus(db, owner, id);
  if (!state?.send || state.quote.version !== pin.version) return no;
  const { quote, send, latest, followup } = state;
  const sent = await queryOne(
    `select 1 from guided_quotation_sends s
    join command_receipts c on c.id=s.receipt_id and c.actor_id=s.owner_id and c.scope=$5
     and c.result->>'status'='recorded' and c.result->>'receiptId'=c.id::text and c.result->>'sendId'=s.id::text
    join guided_quotation_followups f on f.send_id=s.id and f.version_id=s.version_id and f.quote_id=s.quote_id and f.owner_id=s.owner_id
     and f.task_id::text=c.result->>'followUpTaskId'
    join tasks t on t.id=f.task_id and t.assigned_to=s.owner_id
    where s.owner_id=$1 and s.quote_id=$2 and s.version_id=$3 and s.id=$4 and s.superseded_at is null
    and c.result->>'channel'=s.channel and (c.result->>'reportedSentAt')::timestamptz=s.reported_sent_at
    and (f.state<>'active' or (t.status<>'done' and t.due_date=f.due_date))
    and (f.last_outcome_id is not null or (f.state='active' and c.result->>'followUpDate'=f.due_date::text))`,
    [owner, id, quote.versionId, send.id, SEND_SCOPE],
    db,
  );
  if (!sent) return no;
  if (action === "manual_send") {
    if (pin.review_id !== quote.receipt || latest || !followup) return no;
    return checked("Manual send recorded by Sales", send.receipt_id, state.stage, receipt);
  }
  if (!latest || latest.receipt_id !== receipt) return no;
  const outcome = await queryOne(
    `select 1 from guided_quotation_outcomes o
    join command_receipts c on c.id=o.receipt_id and c.actor_id=o.owner_id and c.scope=$6
     and c.result->>'status'='recorded' and c.result->>'receiptId'=c.id::text and c.result->>'outcomeId'=o.id::text
     and c.result->>'kind'=o.kind and (c.result->>'nextFollowUpDate') is not distinct from o.next_follow_up_date::text
    left join guided_quotation_outcomes prior on prior.id=o.previous_outcome_id and prior.send_id=o.send_id and prior.owner_id=o.owner_id
    where o.owner_id=$1 and o.quote_id=$2 and o.version_id=$3 and o.send_id=$4 and o.id=$5
    and o.superseded_at is null and (case when o.previous_outcome_id is null then $7::uuid else prior.receipt_id end)=$8
    and (c.result->>'followUpTaskId') is not distinct from $9::text`,
    [
      owner,
      id,
      quote.versionId,
      send.id,
      latest.id,
      OUTCOME_SCOPE,
      send.receipt_id,
      pin.review_id,
      followup?.task_id ?? null,
    ],
    db,
  );
  if (
    !outcome ||
    (followup &&
      (followup.last_outcome_id !== latest.id || followup.due_date !== latest.next_follow_up_date))
  )
    return no;
  return checked("Client response recorded", latest.receipt_id, state.stage, receipt);
}

async function verifyAccounting(
  ctx: RequestAuthorization,
  db: Queryable,
  catalog: ClientSessionCatalog,
  id: string,
  version: number,
  receipt?: string,
): Promise<ClientSessionCheck> {
  const job = [...catalog.nodes.values()].find(
    (n) => n.locator.source === "job" && n.locator.quoteId === id,
  );
  if (job?.locator.source !== "job" || !receipt) return no;
  const q = await queryOne<{ issued_version_id: string }>(
    `select q.issued_version_id from quotes q
    join quote_versions v on v.quote_id=q.id and v.id=q.issued_version_id and v.reason='issued'
    where q.created_by=$1 and q.id=$2 and v.version_number=$3 and q.status='accepted' and q.accepted_version_id=$4`,
    [ctx.actor.profileId, id, version, job.locator.acceptedVersionId],
    db,
  );
  if (!q) return no;
  const renewal = await queryOne<{ receipt_id: string }>(
    `select a.receipt_id from guided_quotation_acceptances a
    join command_receipts c on c.id=a.receipt_id and c.actor_id=a.accounting_actor_id and c.scope='sales.renewal.acceptance'
    and c.result->>'status'='accepted' and c.result->>'quoteId'=a.quote_id::text
    and c.result->>'issuedVersionId'=a.issued_version_id::text and c.result->>'acceptedVersionId'=a.accepted_version_id::text
    and c.result->>'jobSheetId'=a.job_sheet_id::text and c.result->>'receiptId'=c.id::text
    where a.quote_id=$1 and a.sales_owner_id=$2 and a.issued_version_id=$3 and a.accepted_version_id=$4 and a.job_sheet_id=$5`,
    [id, ctx.actor.profileId, q.issued_version_id, job.locator.acceptedVersionId, job.locator.id],
    db,
  );
  const actual = renewal?.receipt_id ?? (await acceptedSheet(db, id, q.issued_version_id))?.receipt;
  return checked(
    "Client acceptance verified by Accounting",
    actual,
    "acceptance_verified",
    receipt,
  );
}

export async function verifyCommercialSalesStep(
  ctx: RequestAuthorization,
  db: Queryable,
  day: BriefingDay,
  work: ClientSessionWork,
  previousStep: ClientSessionStep,
  expected: ClientSessionExpectation,
  receipt?: string,
): Promise<ClientSessionCheck> {
  if (!canUseSalesActionCentre(ctx)) return lost;
  const owner = ctx.actor.profileId;
  const { action, expectation: pin } = previousStep;
  if (
    !expected ||
    (!expected.review_id && !expected.version) ||
    (expected.review_id && pin?.review_id && expected.review_id !== pin.review_id) ||
    (action !== "quotation_issue" &&
      expected.version !== undefined &&
      expected.version !== pin?.version)
  )
    return no;
  const catalog = await loadClientSessionCatalog(ctx, db, day);
  if (!catalog.complete) throw Error("Client session sources incomplete");
  const node = catalog.nodes.get(work.reference);
  if (!node || node.kind !== work.kind) return lost;
  const loc = node.locator;
  const review = expected.review_id;
  try {
    if (
      loc.source === "deal" &&
      review &&
      (action === "prepare_proposal_alternatives" ||
        action === "proposal_comparison" ||
        action === "proposal_promotion" ||
        action === "prepare_proposal_option_promotion")
    ) {
      if (!proposalAlternativesEnabled()) return lost;
      const access = await proposalAccess(owner, db, false);
      const reference = refFor(owner, "proposal-opportunity:" + loc.id);
      if (action === "prepare_proposal_alternatives" || action === "proposal_comparison") {
        if (action === "proposal_comparison" && !pin?.review_id) return no;
        if (previousStep.call && previousStep.call.arguments.opportunity_reference !== reference)
          return no;
        const set = await proposalOptionSet(db, access, review, "review", false);
        if (
          !set ||
          set.opportunity_id !== loc.id ||
          set.snapshot.opportunity_reference !== reference
        )
          return no;
        return checked("Proposal comparison saved", set.receipt_id, "comparison_saved", receipt);
      }
      if (!pin?.review_id) return no;
      const promotion = await readSavedPromotion(db, access, review);
      if (
        promotion.status !== "saved" ||
        promotion.opportunity_reference !== reference ||
        promotion.quote_id !== loc.quoteId
      )
        return no;
      const quote = [...catalog.nodes.values()].find(
        (n) =>
          n.locator.source === "quote" &&
          n.locator.id === promotion.quote_id &&
          n.locator.briefId === promotion.brief_id,
      );
      if (!quote) return lost;
      return checked(
        "Chosen proposal saved as a quotation",
        promotion.receipt,
        quote.stage,
        receipt,
      );
    }
    if (
      loc.source === "engagement" &&
      (action === "prepare_renewal_draft" || action === "renewal_draft")
    ) {
      if (!review || !loc.dealId || !renewalDraftEnabled()) return no;
      if (previousStep.call && previousStep.call.arguments.engagement_id !== loc.id) return no;
      const saved = await readRenewalDrafts(db, owner, { engagements: [loc.id] });
      const current = saved.filter(
        (row) =>
          row.reviewId === review &&
          row.summary.engagement_id === loc.id &&
          row.summary.client_id === loc.clientId &&
          row.summary.opportunity.deal_id === loc.dealId,
      );
      if (current.length !== 1) return no;
      const { summary } = current[0];
      const quote = [...catalog.nodes.values()].find(
        (n) =>
          n.locator.source === "quote" &&
          n.locator.id === summary.quotation.quote_id &&
          n.locator.dealId === loc.dealId,
      );
      return quote
        ? checked("Renewal opportunity and quotation saved", summary.receipt, quote.stage, receipt)
        : lost;
    }
    if (!pin) return no;
    // A project can hand off to a child. Bind only to its recorded quote, or
    // the exact authorized child identified by the pinned review/receipt.
    const possible = [...catalog.nodes.values()].filter(
      (n) =>
        n.locator.source === "quote" &&
        (loc.source === "quote"
          ? n.reference === node.reference
          : (loc.source === "deal" && n.locator.dealId === loc.id) ||
            (loc.source === "engagement" && !!loc.dealId && n.locator.dealId === loc.dealId)),
    );
    if (!possible.length) return lost;
    // A direct browser link can narrow already-authorized records. It cannot
    // establish ownership or turn a sibling's receipt into proof of this save.
    const target =
      previousStep.link &&
      [
        "quotation_pdf",
        "quotation_issue",
        "manual_send",
        "client_outcome",
        "accounting_handoff",
      ].includes(action)
        ? new URL(previousStep.link.url).searchParams.get("id")
        : null;
    if (action === "accounting_handoff" && !target && possible.length !== 1) return no;
    const matches: ClientSessionCheck[] = [];
    for (const q of possible) {
      const id = q.locator.id;
      if (target && target !== id) continue;
      const before = pin.review_id;
      if (action === "accounting_handoff" && pin.version) {
        const result = await verifyAccounting(ctx, db, catalog, id, pin.version, receipt);
        if (result.outcome === "verified") matches.push(result);
        continue;
      }
      if (!before) continue;
      if (action === "quotation_submission" || action === "quotation_decision") {
        const quote = await queryOne<{ number: string }>(
          "select number from quotes where created_by=$1 and id=$2",
          [owner, id],
          db,
        );
        if (!quote?.number) continue;
        const current = (await readGuidedApprovalStatusEvidence(db, owner, quote.number))?.review;
        const submitted = current?.receipt;
        if (
          !submitted ||
          submitted.quoteId !== id ||
          submitted.ownerId !== owner ||
          current?.state !== "confirmed"
        )
          continue;
        if (action === "quotation_submission" && submitted.reviewId === before && review === before)
          matches.push(
            checked(
              "Submitted for manager review",
              submitted.receiptId,
              current.current.approvalStatus === "pending"
                ? "pending_manager"
                : current.current.quoteStatus,
              receipt,
            ),
          );
        if (
          action === "quotation_decision" &&
          submitted.approvalId === before &&
          review === before &&
          ["approved", "rejected"].includes(current.current.approvalStatus)
        )
          matches.push(
            checked(
              "Manager decision recorded",
              current.current.decisionReceiptId,
              current.current.approvalStatus === "approved"
                ? "approved_internally"
                : "changes_requested",
              receipt,
            ),
          );
      } else if (action === "quotation_pdf" && review === before) {
        const pdf = await verifiedGuidedPdf(db, owner, id, false);
        if (pdf.source.decisionReceipt === before)
          matches.push(
            checked("Official PDF created", pdf.stored.receipt, "unissued_pdf_ready", receipt),
          );
      } else if (
        action === "quotation_issue" &&
        (review === before || expected.version !== undefined)
      ) {
        const issue = await visibleGuidedIssue(db, owner, id);
        if (
          issue?.status === "issued" &&
          issue.current &&
          issue.internal === before &&
          (expected.version === undefined || expected.version === issue.version)
        )
          matches.push(checked("Current quotation issued", issue.receipt, "issued", receipt));
      } else if (action === "manual_send" || action === "client_outcome") {
        const proof = await verifyFollowthrough(db, owner, id, action, pin, receipt);
        if (proof.outcome === "verified") matches.push(proof);
      } else if (
        action === "quotation_revision" &&
        revisionEnabled() &&
        receipt &&
        receipt !== before
      ) {
        const state = await optionalRevisionState(db, owner, id, ctx);
        const saved = state?.savedReceipt;
        if (
          !saved ||
          state.status === "change_order_required" ||
          saved.result.status !== "saved" ||
          saved.result.sourceQuoteId !== state.original?.quoteId ||
          saved.result.quoteId !== state.replacement?.quoteId
        )
          continue;
        if (
          id !==
          (state.originalOutcome?.receiptId === before
            ? saved.result.sourceQuoteId
            : saved.result.quoteId)
        )
          continue;
        if (
          state.originalOutcome?.receiptId !== before &&
          !(await queryOne(
            `select 1 from command_receipts where actor_id=$1 and id=$2 and result->>'quoteId'=$3 and created_at<$4`,
            [owner, before, id, saved.createdAt],
            db,
          ))
        )
          continue;
        matches.push(checked("Replacement quotation saved", saved.id, state.status, receipt));
      }
    }
    return matches.length === 1 ? matches[0] : no;
  } catch (error) {
    if (deniedAccess(error)) return lost;
    throw error;
  }
}
