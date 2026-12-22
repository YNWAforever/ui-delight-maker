import {
  loadClientSessionCatalog,
  callbackOnOpportunity,
  reviewRelationships,
  type ClientSessionCatalog,
  type ClientSessionDirectoryNode as Node,
} from "./client-session-directory.server";
import { AdminError } from "@/lib/admin/errors";
import type { ClientSessionStep, ClientSessionWork } from "@/lib/client-sessions";
import type { SalesAction } from "@/lib/sales-actions";
import type { BriefingDay, Signal } from "@/lib/sales-briefing";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { queryOne, type Queryable } from "@/server/db/neon.server";
import {
  callbackNext,
  forecastAccess,
  readCallbackAvailability,
  visibleOutcomeHistory,
  type CallbackAvailability,
} from "@/server/commands/callback-eligibility.server";
import { savedActionOutcome } from "@/server/commands/callback-outcomes.server";
import {
  operationsAccess,
  operationsEnabled,
  readCampaignOperations,
} from "@/server/commands/campaign-operations.server";
import { currentMessageReview, savedMessageReview } from "@/server/commands/message-review.server";
import { refFor } from "./briefing-access.server";
import { visibleTasks } from "./briefing-inbox.server";
import { canUseSalesActionCentre, readRankedSalesActions } from "./briefing.server";
import { clientSessionStepKey } from "./client-session-continuation.server";
import type {
  ClientSessionCheck,
  ClientSessionEvidence,
  ClientSessionExpectation,
} from "./client-session-evidence.types";

export type Winner = { row: SalesAction; signal: Signal };
type Ranking = Awaited<ReturnType<typeof readRankedSalesActions>>;
export const key = (loc: { source: string; id: string }) => loc.source + ":" + loc.id;

export function indexWinners({ ranked, winners }: Ranking, catalog: ClientSessionCatalog) {
  const nodes = new Map([...catalog.nodes.values()].map((n) => [key(n.locator), n]));
  const byWork = new Map<string, Winner[]>();
  for (const row of ranked) {
    const signal = winners.get(row.reference);
    // Proposal keys already identify their exact opportunity, including
    // updates that compete in the quotation's family.
    const source =
      signal?.kind === "proposal" && signal.key.startsWith("proposal-opportunity:")
        ? { source: "deal", id: signal.key.slice("proposal-opportunity:".length) }
        : signal?.sales_action?.work;
    if (!source || !signal) continue;
    const node = nodes.get(key(source));
    if (!node) continue;
    const loc = node.locator;
    // Never locate a quotation by a shared brief, client, number or link.
    if (loc.source === "quote" && (loc.briefId ?? loc.id) !== signal.sales_action?.family) continue;
    if (loc.source === "private_quotation" && loc.briefId !== signal.sales_action?.family) continue;
    const entries = byWork.get(node.reference) ?? [];
    entries.push({ row, signal });
    byWork.set(node.reference, entries);
  }
  return byWork;
}

export type Offer = Omit<ClientSessionStep, "key" | "call" | "link"> &
  (
    | { call?: ClientSessionStep["call"]; link?: never }
    | { link?: ClientSessionStep["link"]; call?: never }
  );

export function sessionItem(
  owner: string,
  node: Node,
  stage: string,
  offer: Offer | null,
  actionReferences: readonly string[] = [],
): ClientSessionEvidence {
  const { reference, kind, title, date, locator, parentReference } = node;
  return {
    work: { reference, kind, title, date, stage, next_owner: offer?.owner ?? "You" },
    locator,
    parentReference,
    actionReferences,
    step: offer ? { ...offer, key: clientSessionStepKey(owner, reference, offer) } : null,
  };
}

export function deniedAccess(error: unknown) {
  return (
    error instanceof AdminError && (error.code === "FORBIDDEN" || error.code === "OUTSIDE_SCOPE")
  );
}

export function checked(
  label: string,
  actual: string | null | undefined,
  resulting_stage: string,
  receipt?: string,
): ClientSessionCheck {
  return actual && (!receipt || receipt === actual)
    ? { outcome: "verified", evidence: { label, receipt: actual, resulting_stage } }
    : { outcome: "unverified" };
}

function callbackOffer(
  owner: string,
  task: string,
  due: string | null,
  state: CallbackAvailability,
  version?: number,
): Offer {
  const base = { owner: "You", due, reason: "Consultation callback", label: callbackNext(state) };
  if (version !== undefined) {
    const expectation = { version: version + 1 };
    if (state.status === "ready")
      return {
        ...base,
        action: "prepare_callback_outcome",
        expectation,
        call: {
          name: "prepare_callback_outcome",
          arguments: {
            action_reference: refFor(owner, "task:" + task),
            reference: state.reference,
          },
        },
      };
    if (state.status === "review")
      return {
        ...base,
        action: "callback_outcome",
        expectation: {
          ...expectation,
          review_id: new URL(state.review_url).searchParams.get("id")!,
        },
        link: {
          label: "Record callback outcome",
          audience: "you",
          url: state.review_url,
          expires_at: state.expires_at,
        },
      };
  }
  return { ...base, action: "read_only" };
}

type Access = Awaited<ReturnType<typeof operationsAccess>>;
const messagesEnabled = () => process.env.CLIENTOPS_CAMPAIGN_MESSAGE_REVIEWS === "true";

async function campaignItem(a: Access, db: Queryable, node: Node) {
  const loc = node.locator;
  const owner = a.c.owner;
  const campaign = loc.source === "session" ? loc.campaignId : loc.id;
  const session = loc.source === "session" ? loc.id : null;
  const info = { owner: "You", due: null };
  if (!session && node.children.length)
    return sessionItem(owner, node, node.stage, {
      ...info,
      action: "read_only",
      label: "Choose a session",
      reason: "Each session has separate participation evidence.",
    });
  try {
    const selector = { campaign_id: campaign, ...(session && { session_id: session }) };
    const ops = await readCampaignOperations(a, db, selector);
    if ("choose" in ops || ops.campaign_id !== campaign || (ops.session_id ?? null) !== session)
      return sessionItem(owner, node, "unavailable", null);
    const p = ops.participation;
    const counts = p
      ? `${p.registered} registered, ${p.cancelled} cancelled, ${p.attendedRegistered} attended, ${p.walkIns} walk-ins${p.noShow === null ? "" : ", " + p.noShow + " no-shows"}.`
      : "Campaign outreach";
    const next = (offer: Offer, stage = ops.stage) => sessionItem(owner, node, stage, offer);
    if (messagesEnabled() && ops.steps.length) {
      const pending = await currentMessageReview(a, db, campaign, session);
      if (pending)
        return next(
          {
            ...info,
            action: "campaign_message",
            label: "Review " + pending.purpose + " copy",
            reason: counts,
            expectation: { review_id: pending.id },
            link: {
              label: "Review campaign messages",
              audience: "you",
              url: pending.url,
              expires_at: pending.expires_at,
            },
          },
          "awaiting_browser",
        );
    }
    if (ops.callbacks.length) {
      const codes = ops.callbacks
        .slice(0, 3)
        .map((c) => c.code)
        .join(", ");
      // No implicit choice, even when there is a single request. Creation and
      // its receipt stay on the separately authorized callback connector.
      return next({
        ...info,
        action: "preview_consultation_callback",
        label: "Confirm a request code and local due date before previewing a callback.",
        reason: counts + " Consultation requests · " + codes,
        ...(ops.callbacks.length === 1 && !ops.more_callbacks
          ? {
              call: {
                name: "preview_consultation_callback" as const,
                arguments: { reference: ops.callbacks[0].reference },
              },
            }
          : {}),
      });
    }
    const purpose = ops.steps[0];
    if (purpose && messagesEnabled()) {
      const { email, whatsapp } = purpose.eligible;
      // Outreach versions are campaign-wide. An intervening draft changes
      // the step even when the recommended purpose and all counts stay put.
      const latest = await queryOne<{ version: number }>(
        "select version from campaign_outreach_drafts where campaign_id=$1 order by version desc limit 1",
        [campaign],
        db,
      );
      return next({
        ...info,
        action: "prepare_campaign_messages",
        label: "Review " + purpose.purpose + " wording and timing.",
        expectation: { version: (latest?.version ?? 0) + 1 },
        reason: counts + " Eligible for email " + email + ", WhatsApp " + whatsapp + ".",
        call: {
          name: "prepare_campaign_messages",
          arguments: { ...selector, purpose: purpose.purpose },
        },
      });
    }
    return next({
      ...info,
      action: "read_only",
      reason: counts,
      label:
        ops.stage === "resolve_imports"
          ? "Resolve the outstanding report issues."
          : "Review the current campaign evidence.",
      ...(ops.workspace_url && {
        link: { url: ops.workspace_url, label: "Review session reports", audience: "you" as const },
      }),
    });
  } catch (error) {
    if (!deniedAccess(error)) throw error;
    return sessionItem(owner, node, "check_required", {
      ...info,
      action: "read_only",
      label: "Check campaign permissions and the current report.",
      reason: "Campaign review unavailable.",
    });
  }
}

// Reject a catalog supplied for a different session before reading its labels
// or associating any action. References are scoped to the directory owner.
export function ownsCatalog(owner: string, catalog: ClientSessionCatalog) {
  for (const [reference, node] of catalog.nodes) {
    const { source, id } = node.locator;
    const prefix =
      source === "private_quotation" ? "private:" : source === "session" ? "session:" : "";
    if (
      reference !== node.reference ||
      reference !== refFor(owner, "client-session:" + node.kind + ":" + prefix + id)
    )
      return false;
  }
  return true;
}

export async function readOperationsSalesEvidence(
  ctx: RequestAuthorization,
  db: Queryable,
  day: BriefingDay,
  catalog: ClientSessionCatalog,
  index?: ReturnType<typeof indexWinners>,
): Promise<ClientSessionEvidence[]> {
  if (!catalog.complete) throw Error("Client session sources incomplete");
  if (!canUseSalesActionCentre(ctx)) return [];
  const owner = ctx.actor.profileId;
  if (!ownsCatalog(owner, catalog)) return [];
  const nodes = [...catalog.nodes.values()];
  const result: ClientSessionEvidence[] = [];
  const tasks = await visibleTasks(ctx, db, null);
  const visible = new Map(tasks.map((t) => [t.id, t]));
  const versions = new Map<string, number>();
  const availability = await readCallbackAvailability(
    ctx,
    db,
    tasks.filter((t) => t.linked).map((t) => t.id),
    versions,
  );
  let access: Access | undefined;
  for (const node of nodes) {
    const { source, id } = node.locator;
    if (source === "task" || source === "callback") {
      const t = visible.get(id);
      if (!t || t.callback !== (source === "callback")) continue;
      if (t.callback) {
        const state: CallbackAvailability = availability.get(id) ?? {
          status: t.restricted ? "restricted" : "check_required",
        };
        if (state.status === "unavailable") continue;
        result.push(
          sessionItem(
            owner,
            node,
            state.status,
            callbackOffer(owner, id, t.due, state, versions.get(id)),
          ),
        );
      } else {
        result.push(
          sessionItem(owner, node, t.status, {
            action: "read_only",
            owner: "You",
            due: t.due,
            label: "Review the task and record the outcome when complete.",
            reason: t.due && t.due < day.date ? "Overdue task" : "Open task",
          }),
        );
      }
    } else if ((source === "campaign" || source === "session") && operationsEnabled(ctx)) {
      access ??= await operationsAccess(owner, db, false);
      result.push(await campaignItem(access, db, node));
    }
  }
  if (!index) {
    const ranking = await readRankedSalesActions(ctx, day, db);
    if (ranking.unavailable.length)
      throw Error("Unavailable sales sources " + ranking.unavailable.join(", "));
    index = indexWinners(ranking, catalog);
  }
  return result.map((item) => ({
    ...item,
    actionReferences: (index.get(item.work.reference) ?? []).map((w) => w.row.reference),
  }));
}

export async function verifyOperationsSalesStep(
  ctx: RequestAuthorization,
  db: Queryable,
  day: BriefingDay,
  work: ClientSessionWork,
  previousStep: ClientSessionStep,
  expected: ClientSessionExpectation,
  receipt?: string,
  association?: { parent: string | null; rolled: boolean },
): Promise<ClientSessionCheck> {
  const owner = ctx.actor.profileId;
  const no = { outcome: "unverified" } as const;
  const lost = { outcome: "unavailable" } as const;
  if (!canUseSalesActionCentre(ctx)) return lost;
  const review = expected.review_id;
  const { action, expectation: pin } = previousStep;
  if (
    !review ||
    (pin?.review_id && review !== pin.review_id) ||
    (pin?.version && expected.version && expected.version !== pin.version)
  )
    return no;
  try {
    if (
      (work.kind === "callback" || work.kind === "opportunity") &&
      (action === "callback_outcome" || action === "prepare_callback_outcome")
    ) {
      // Completed callbacks leave the open directory. Resolve the saved review
      // first, then reauthorize the exact historical task on this snapshot.
      if (!receipt || !pin?.version) return no;
      const current = await forecastAccess(ctx, db);
      if (!current) return lost;
      const row = await queryOne<{ task_id: string }>(
        "select task_id from callback_outcome_reviews where actor_id=$1 and id=$2",
        [owner, review],
        db,
      );
      if (!row) return no;
      const task = await visibleOutcomeHistory(ctx, db, row.task_id);
      if (!task) return lost;
      if (work.kind === "callback") {
        if (refFor(owner, "client-session:callback:" + row.task_id) !== work.reference) return no;
        if (association) {
          // Completed tasks disappear from the open index. Reauthorize the
          // original direct task, including an originally unlinked parent.
          const nodes = await reviewRelationships(ctx, db, task);
          const current = nodes.get(work.reference);
          if (!current) return lost;
          if (current.parentReference !== association.parent) return association.rolled ? lost : no;
        }
      } else {
        // The rolled-up step key binds the parent plus the exact pending
        // review or action selector. A changed deal cannot adopt that proof.
        if (
          previousStep.key !== clientSessionStepKey(owner, work.reference, previousStep) ||
          (!pin.review_id && !previousStep.call) ||
          !(await callbackOnOpportunity(ctx, db, day, task, work.reference))
        )
          return lost;
      }
      const reference = refFor(owner, "task:" + row.task_id);
      if (previousStep.call && previousStep.call.arguments.action_reference !== reference)
        return no;
      const saved = await savedActionOutcome(db, owner, current.binding, row.task_id, reference, {
        review_id: review,
        receipt,
      });
      if (
        !saved ||
        saved.version !== pin.version ||
        saved.version !== task.version ||
        saved.task_status !== task.status ||
        saved.due !== task.due
      )
        return no;
      return checked("Callback outcome recorded", saved.receipt, saved.task_status, receipt);
    }
    if (
      work.kind !== "campaign" ||
      (action !== "campaign_message" && action !== "prepare_campaign_messages")
    )
      return no;
    if (!messagesEnabled() || !operationsEnabled(ctx)) return lost;
    const catalog = await loadClientSessionCatalog(ctx, db, day);
    if (!catalog.complete) throw Error("Client session sources incomplete");
    const loc = catalog.nodes.get(work.reference)?.locator;
    if (!loc || (loc.source !== "session" && loc.source !== "campaign")) return lost;
    const campaign = loc.source === "session" ? loc.campaignId : loc.id;
    const session = loc.source === "session" ? loc.id : null;
    const a = await operationsAccess(owner, db, false);
    const ops = await readCampaignOperations(a, db, {
      campaign_id: campaign,
      session_id: session ?? undefined,
    });
    if ("choose" in ops || (ops.session_id ?? null) !== session || ops.campaign_id !== campaign)
      return lost;
    const saved = await savedMessageReview(a, db, review, campaign, session);
    if (
      !saved ||
      (expected.version !== undefined && saved.version !== expected.version) ||
      (pin?.version && saved.version !== pin.version)
    )
      return no;
    const args = previousStep.call?.arguments;
    if (
      args
        ? args.purpose !== saved.purpose ||
          args.campaign_id !== campaign ||
          (args.session_id ?? null) !== session
        : !pin?.review_id
    )
      return no;
    return checked("Campaign message draft saved", saved.receipt, "saved", receipt);
  } catch (error) {
    if (deniedAccess(error)) return lost;
    throw error;
  }
}
