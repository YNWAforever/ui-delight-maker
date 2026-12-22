import {
  loadClientSessionCatalog,
  type ClientSessionCatalog,
  type ClientSessionLocator,
} from "./client-session-directory.server";
import { nativeCutover } from "@/lib/native-cutover";
import { briefingDay, type BriefingDay } from "@/lib/sales-briefing";
import type { Profile } from "@/lib/types";
import {
  clientSessionInput,
  clientSessionTokenLimit,
  type ClientSessionAction,
  type ClientSessionHint,
  type ClientSessionResult,
  type ClientSessionStep,
  type ClientSessionWork,
} from "@/lib/client-sessions";
import {
  bindClientSessionAfterCheck,
  clientSessionPage,
  reduceClientSession,
  type ClientSessionNode,
  type ClientSessionState,
} from "@/lib/client-session-state";
import {
  loadAuthorizationForProfile,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { leadConfig, leadConsent, leadPermission } from "@/server/mcp/lead-draft-access.server";
import { openPreview, previewKey, sealPreview } from "@/server/commands/draft-preview.server";
import { salesEnabled } from "@/server/commands/sales-brief.server";
import { campaignBriefAllowed } from "@/server/commands/campaign-brief.server";
import { quotationEnabled } from "@/server/commands/quotation-draft.server";
import { operationsEnabled } from "@/server/commands/campaign-operations.server";
import { outcomesEnabled } from "@/server/commands/callback-eligibility.server";
import { renewalDraftEnabled } from "@/server/commands/renewal-draft.server";
import { proposalAlternativesEnabled } from "@/server/commands/proposal-alternatives.server";
import {
  commercialReviewTarget,
  sealReviewGuardForSnapshot,
  type ReviewGuardClaims,
} from "@/server/commands/review-guard.server";
import { canUseSalesActionCentre, salesActionCentreEnabled } from "./briefing.server";
import { refFor } from "./briefing-access.server";
import { can } from "./access.server";
import {
  openClientSession,
  sealClientSession,
  type ClientSessionBinding,
} from "./client-session-continuation.server";
import {
  matchRankedClientSessionCatalog,
  readCommercialSalesEvidence,
  verifyCommercialSalesStep,
  type ClientSessionRankedEvidence,
} from "./client-session-commercial.server";
import { readPrivateSalesEvidence, verifyPrivateSalesStep } from "./client-session-private.server";
import {
  deniedAccess,
  readOperationsSalesEvidence,
  verifyOperationsSalesStep,
} from "./client-session-operations.server";
import type {
  ClientSessionCheck,
  ClientSessionEvidence as Item,
} from "./client-session-evidence.types";

const readers = {
  loadClientSessionCatalog,
  readPrivateSalesEvidence,
  readCommercialSalesEvidence,
  readOperationsSalesEvidence,
  verifyCommercialSalesStep,
  verifyOperationsSalesStep,
  verifyPrivateSalesStep,
};
type ClientSessionDeps = typeof readers;
type Input = ReturnType<typeof clientSessionInput.parse>;
type Result = ClientSessionResult;
type Binding = ClientSessionBinding;
type Calendar = Pick<Result, "read_only" | "as_of" | "local_date" | "timezone">;
type Focus = NonNullable<ClientSessionState["focus"]>;
type Step = ClientSessionStep;

export function clientSessionsEnabled(): boolean {
  return (
    nativeCutover() &&
    process.env.CLIENTOPS_GUIDED_CLIENT_SESSIONS === "true" &&
    salesEnabled() &&
    salesActionCentreEnabled() &&
    !!leadConfig()
  );
}

export function canUseClientSession(ctx: RequestAuthorization): boolean {
  if (
    !clientSessionsEnabled() ||
    !canUseSalesActionCentre(ctx) ||
    ctx.actor.profileId !== leadConfig()?.owner
  )
    return false;
  try {
    leadPermission(ctx);
    return true;
  } catch {
    return false;
  }
}

const categories = new Set([
  "profile",
  "consent",
  "directory",
  "clients",
  "lead_drafts",
  "briefs",
  "private_quotations",
  "conversions",
  "quotations",
  "renewals",
  "opportunities",
  "jobs",
  "campaigns",
  "tasks",
  "private",
  "commercial",
  "operations",
  "drafts",
  "guidedDecisions",
  "guidedRevisions",
  "consultations",
  "replies",
  "leads",
  "proposalChoices",
  "guided_quote_approval_reviews",
  "reviews",
]);

function empty(calendar: Calendar, status: Result["status"], notice: string): Result {
  return {
    ...calendar,
    status,
    notice,
    choices: [],
    focus: null,
    step: null,
    continuation: null,
    moves: ["find"],
  };
}
function restart(calendar: Calendar) {
  return empty(
    calendar,
    "restart",
    "Start a fresh lookup and choose again. Discard the previous answers.",
  );
}
function unavailable(calendar: Calendar) {
  return empty(
    calendar,
    "unavailable",
    "This work is unavailable. Check access or try a more specific name or reference.",
  );
}

// The reducer stores an opaque step fingerprint. Once a save changes the
// evidence it cannot tell us which verifier to run. Authenticate the minimal
// routing references alongside that exact state, never a URL or answer.
type Pin = {
  action: ClientSessionAction;
  origin: string;
  source: ClientSessionLocator["source"];
  kind: ClientSessionWork["kind"];
  parent: string | null;
  renewalClient?: string;
  privateStage?: string;
  purpose?: string;
};
type Lookup = { hash: string; size: number; hint?: ClientSessionHint; company?: string };
type Context = { page: string[]; pin?: Pin; lookup?: Lookup; companies?: string[] };
type Previous = { state: ClientSessionState; context: Context };

function seal(binding: Binding, state: ClientSessionState, context: Context) {
  const token = sealClientSession(binding, state);
  if (!token) return null;
  const key = previewKey(binding.key, ["client-session-turn-v1", token]);
  const result = token + "." + sealPreview(key, context);
  return result.length <= clientSessionTokenLimit ? result : null;
}

// Authenticate the entire turn before a connection failure can echo it.
// Opening the state still requires fresh consent and the profile calendar.
function openTurn(secret: string, continuation: string) {
  const [token, extra, ...rest] = continuation.split(".");
  if (!extra || rest.length || Buffer.from(extra, "base64url").toString("base64url") !== extra)
    return null;
  try {
    const key = previewKey(secret, ["client-session-turn-v1", token]);
    const context = openPreview(key, extra) as Context;
    return { token, context };
  } catch {
    return null;
  }
}

const normalize = (s: string) => s.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
function lookupFor(owner: string, input: Input): Lookup {
  const name = normalize(input.selector!);
  return {
    hash: refFor(owner, name),
    size: name.length,
    hint: input.hint,
    ...(input.named_client && { company: refFor(owner, normalize(input.named_client)) }),
  };
}

function companyRoot(catalog: ClientSessionCatalog, reference: string) {
  let node = catalog.nodes.get(reference);
  while (node?.parentReference) node = catalog.nodes.get(node.parentReference);
  return node;
}

// Recover a literal search only from still-authorized labels. A fingerprint
// lets refresh include new arrivals without retaining search text or titles.
function refreshMatches(
  owner: string,
  lookup: Lookup,
  prior: string[],
  catalog: ClientSessionCatalog,
  ranked: ClientSessionRankedEvidence,
) {
  for (const ref of prior) {
    const node = catalog.nodes.get(ref);
    if (!node) continue;
    const root = companyRoot(catalog, ref);
    if (!root) continue;
    const names = [root.title, ...root.aliases].map(normalize);
    const namedClient = lookup.company && names.find((n) => refFor(owner, n) === lookup.company);
    if (lookup.company && !namedClient) continue;
    for (const title of [normalize(node.title), ...(lookup.hint ? names : [])]) {
      for (let i = 0; i <= title.length - lookup.size; i++) {
        const selector = title.slice(i, i + lookup.size);
        if (refFor(owner, selector) !== lookup.hash) continue;
        return matchRankedClientSessionCatalog(catalog, ranked, selector, {
          hint: lookup.hint,
          namedClient,
        }).matches;
      }
    }
  }
  return prior;
}

const identifier = /[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|\b[a-f\d]{24,}\b|https?:|www\.|@/i;
const safe = (text: string, fallback: string) =>
  identifier.test(text.normalize("NFKC")) ? fallback : text;
function display({
  reference,
  kind,
  title,
  stage,
  date,
  next_owner,
}: ClientSessionWork): ClientSessionWork {
  return {
    reference,
    kind,
    title: safe(title, "Sales work"),
    stage: safe(stage, "Check current status"),
    date,
    next_owner: safe(next_owner, "Sales"),
  };
}
function choice(item: Item) {
  const { reference, kind, title, stage, date } = display(item.work);
  return { reference, kind, title, stage, date };
}

function index(catalog: ClientSessionCatalog, ranked: ClientSessionRankedEvidence, owner: string) {
  const items = new Map<string, Item>();
  for (const item of ranked.evidence) {
    const node = catalog.nodes.get(item.work.reference);
    if (
      !node ||
      node.locator.id !== item.locator.id ||
      node.locator.source !== item.locator.source ||
      node.parentReference !== item.parentReference ||
      item.work.kind !== node.kind ||
      items.has(node.reference)
    )
      throw Error("Invalid session projection");
    if (item.work.stage !== "unavailable") items.set(node.reference, item);
  }
  const nodes: Record<string, ClientSessionNode> = {};
  for (const [ref, item] of items) {
    const node = catalog.nodes.get(ref)!;
    const children = node.children.filter((id) => items.has(id));
    const pending = item.step?.link?.audience === "you" && item.step.expectation?.review_id;
    const quote = item.currentQuotation;
    if (quote && !children.includes(quote)) throw Error("Missing current quotation");
    nodes[ref] = {
      children: quote ? [quote] : children,
      expandable: !!quote || (!pending && node.expandable),
      step:
        item.step?.key ??
        refFor(owner, JSON.stringify([ref, item.work.stage, item.work.next_owner])),
    };
  }
  return { items, nodes };
}
type Index = ReturnType<typeof index>;

function slot(owner: string, item: Item) {
  return refFor(
    owner,
    JSON.stringify([choice(item), item.parentReference, item.originReference, item.step?.key]),
  );
}

function sourceOf(item: Item, index: Index) {
  const origin = item.originReference ? index.items.get(item.originReference) : item;
  if (!origin || item.step?.action !== origin.step?.action) throw Error("Missing action source");
  return origin;
}

type Target = Pick<ReviewGuardClaims, "parentKind" | "parentId" | "purposeKey" | "sessionId">;

function targetFor(
  auth: RequestAuthorization,
  origin: Item,
  call: NonNullable<Step["call"]>,
): Target | null {
  const loc = origin.locator;
  const parentId = loc.id;
  switch (call.name) {
    case "prepare_campaign_brief":
      return campaignBriefAllowed(auth) &&
        loc.source === "lead_draft" &&
        call.arguments.lead_receipt === loc.receiptId
        ? { parentKind: "lead_draft", parentId }
        : null;
    case "prepare_quotation_draft":
      if (!quotationEnabled(auth)) return null;
      if (loc.source === "quote" && call.arguments.approval_quote_number)
        return { parentKind: "quote", parentId };
      if (loc.source === "brief" && call.arguments.campaign_receipt === loc.receiptId)
        return { parentKind: "campaign_brief", parentId };
      return loc.source === "private_quotation"
        ? { parentKind: "campaign_brief", parentId: loc.briefId }
        : null;
    case "prepare_renewal_draft":
      return loc.source === "engagement" &&
        renewalDraftEnabled() &&
        can(auth, "accounts.update") &&
        can(auth, "quotes.create")
        ? { parentKind: "engagement", parentId }
        : null;
    case "prepare_campaign_messages": {
      const purposeKey = call.arguments.purpose;
      if (
        !operationsEnabled(auth) ||
        process.env.CLIENTOPS_CAMPAIGN_MESSAGE_REVIEWS !== "true" ||
        typeof purposeKey !== "string"
      )
        return null;
      if (loc.source === "session")
        return { parentKind: "campaign", parentId: loc.campaignId, sessionId: loc.id, purposeKey };
      return loc.source === "campaign" ? { parentKind: "campaign", parentId, purposeKey } : null;
    }
    case "prepare_callback_outcome":
      return outcomesEnabled() && loc.source === "callback"
        ? commercialReviewTarget("outcome", parentId)
        : null;
    case "prepare_proposal_alternatives":
    case "prepare_proposal_option_promotion":
      return proposalAlternativesEnabled() && loc.source === "deal"
        ? commercialReviewTarget(
            call.name === "prepare_proposal_alternatives" ? "comparison" : "promotion",
            parentId,
          )
        : null;
    default:
      // In particular, the separate callback creation connector has no
      // guided guard on the Sales connection.
      return null;
  }
}

function validLink(origin: Item, day: BriefingDay) {
  const step = origin.step!;
  const link = step.link!;
  const loc = origin.locator;
  const base = leadConfig()!.origin + "/api/";
  const review = step.expectation?.review_id;
  if (link.expires_at && !(Date.parse(link.expires_at) > Date.parse(day.now))) return false;
  const route = (
    name: string,
    id: string | undefined = review,
    audience: typeof link.audience = "you",
  ) => !!id && link.audience === audience && link.url === base + name + "?id=" + id;
  switch (step.action) {
    case "campaign_brief":
      return loc.source === "lead_draft" && route("campaign-brief-review");
    case "prepare_quotation_draft":
      return (
        (loc.source === "brief" || loc.source === "private_quotation") && route("quotation-review")
      );
    case "quotation_submission":
      return route(
        loc.source === "private_quotation" ? "quotation-review" : "guided-quote-submission",
      );
    case "quotation_decision":
      return route("guided-quote-approval", review, "manager");
    case "quotation_pdf":
      return route(
        loc.source === "private_quotation" ? "quotation-conversion" : "guided-quotation-conversion",
        loc.id,
      );
    case "quotation_issue":
      return route("guided-quotation-issue", loc.id);
    case "manual_send":
      return route("guided-quotation-send", loc.id);
    case "client_outcome":
      return route("guided-quotation-outcome", loc.id);
    case "quotation_revision":
      // Revision workspaces can be rooted at the issued original, even for
      // a replacement. The owning revision reader provides that exact URL.
      return (
        loc.source === "quote" &&
        !!origin.revisionSourceId &&
        route("guided-quotation-revision", origin.revisionSourceId)
      );
    case "accounting_handoff": {
      const version = origin.issuedVersionId;
      return (
        loc.source === "quote" &&
        !!version &&
        link.audience === "accounting" &&
        link.url ===
          base +
            (loc.privateQuoteId ? "quotation-acceptance" : "renewal-acceptance") +
            "?id=" +
            loc.id +
            "&version=" +
            version
      );
    }
    case "campaign_message":
      return route("campaign-message-review");
    case "callback_outcome":
      return route("callback-outcome-review");
    case "proposal_comparison":
      return route("proposal-options");
    case "proposal_promotion":
      return route("proposal-option-promotion");
    case "renewal_draft":
      return route("renewal-review");
    case "read_only":
      return loc.source === "session" && route("campaign-operations", loc.id);
    default:
      return false;
  }
}

type Snapshot = {
  catalog: ClientSessionCatalog;
  auth: RequestAuthorization;
  db: Queryable;
  day: BriefingDay;
  binding: Binding;
  deps: ClientSessionDeps;
  index: Index;
};
async function offer(snapshot: Snapshot, item: Item): Promise<Step | null> {
  const { db, auth, day, binding, index } = snapshot;
  const step = item.step;
  if (!step) return null;
  // An enquiry can acquire children between turns. Rechecking its former
  // review cannot select a child or offer another preparation in its place.
  const node = index.nodes[item.work.reference];
  if (node.expandable && node.children.length && step.call) return null;
  const origin = sourceOf(item, index);
  const base = {
    key: step.key,
    action: step.action,
    label: safe(step.label, "Review the current work."),
    reason: safe(step.reason, "Check current details."),
    due: step.due,
    owner: safe(step.owner, "Sales"),
    ...(step.amount && { amount: step.amount }),
    ...(step.expectation && { expectation: step.expectation }),
  };
  if (step.link) {
    if (!origin.step?.link || !validLink(origin, day)) return null;
    const { url, audience, label, expires_at } = origin.step.link;
    return {
      ...base,
      link: { url, audience, label: safe(label, "Review"), ...(expires_at && { expires_at }) },
    };
  }
  const call =
    step.call ??
    (item.optionSetId
      ? {
          name: "prepare_proposal_option_promotion" as const,
          arguments: { option_set_id: item.optionSetId },
        }
      : undefined);
  if (!call || call.name === "preview_consultation_callback") return base;
  const target = targetFor(auth, origin, call);
  const { owner, client, consent } = binding;
  const guard =
    target &&
    (await sealReviewGuardForSnapshot(db, binding, {
      purpose: "client-session-preview",
      owner,
      client,
      consent,
      ...target,
      step: step.key,
      expectedReviewId: step.expectation?.review_id ?? null,
    }));
  if (!guard)
    return {
      key: base.key,
      action: "read_only",
      owner: base.owner,
      due: base.due,
      label: "Check this step before continuing.",
      reason: "Preparation is unavailable. Recheck the current review and access.",
    };
  return {
    ...base,
    call: { name: call.name, arguments: { ...call.arguments, review_guard: guard } },
  };
}

function verificationPin(owner: string, origin: Item, step: Step): Pin | undefined {
  // A choice of option, or an approval preparation, needs the resulting
  // pending review on a recheck before it can prove a promotion/submission.
  if (
    step.action === "read_only" ||
    step.action === "preview_consultation_callback" ||
    (step.action === "waiting" && !step.expectation) ||
    (step.action === "proposal_comparison" && !step.expectation) ||
    (step.action === "prepare_quotation_draft" && origin.locator.source === "quote")
  )
    return;
  const purpose = step.call?.arguments.purpose;
  return {
    action: step.action,
    origin: origin.work.reference,
    source: origin.locator.source,
    ...(origin.locator.source === "engagement" && {
      renewalClient: refFor(owner, "client-session:client:" + origin.locator.clientId),
    }),
    ...(origin.locator.source === "private_quotation" && { privateStage: origin.work.stage }),
    kind: origin.work.kind,
    parent: origin.parentReference,
    ...(typeof purpose === "string" && { purpose }),
  };
}

const unverified: ClientSessionCheck = { outcome: "unverified" };
const lost: ClientSessionCheck = { outcome: "unavailable" };
async function verify(
  snapshot: Snapshot,
  focus: Focus,
  pin: Pin,
  input: Input,
): Promise<ClientSessionCheck> {
  const { auth, db, day, index, deps } = snapshot;
  const prior = focus.expectation;
  const expected = {
    ...(input.expected_review_id && { review_id: input.expected_review_id }),
    ...(input.expected_version && { version: input.expected_version }),
  };
  if (
    (prior?.review_id && expected.review_id && expected.review_id !== prior.review_id) ||
    (prior?.version && expected.version && expected.version !== prior.version)
  )
    return unverified;
  const item = index.items.get(pin.origin);
  const parent = index.items.get(focus.reference);
  const rolled = pin.origin !== focus.reference;
  const conversion = !item && pin.source === "private_quotation";
  const historicalCallback = pin.source === "callback";
  const accounting = pin.action === "accounting_handoff";
  // A renewal save creates the parent opportunity. Only the renewal
  // verifier may prove that transition against the saved review and quote.
  const renewal =
    pin.source === "engagement" &&
    item?.locator.source === "engagement" &&
    !!item.locator.dealId &&
    pin.renewalClient ===
      refFor(auth.actor.profileId, "client-session:client:" + item.locator.clientId) &&
    (pin.action === "renewal_draft" || pin.action === "prepare_renewal_draft") &&
    item.parentReference ===
      refFor(auth.actor.profileId, "client-session:opportunity:" + item.locator.dealId);
  if (!item && !historicalCallback && !conversion) return lost;
  if (
    item &&
    (item.locator.source !== pin.source ||
      item.work.kind !== pin.kind ||
      (item.parentReference !== pin.parent && !accounting && !renewal))
  )
    return lost;
  if (rolled && !historicalCallback && !accounting) {
    const loc = item?.locator;
    const deal = loc?.source === "quote" && loc.dealId;
    const project = parent?.locator;
    if (
      !deal ||
      (project?.source === "deal"
        ? project.id !== deal
        : project?.source !== "engagement" || project.dealId !== deal)
    )
      return lost;
  }

  // The verifier consumes the previous action and expectation, even when the
  // live item has changed. No current link, version or call is substituted.
  const stage = pin.privateStage ?? "";
  const work: ClientSessionWork = {
    kind: pin.kind,
    reference: pin.origin,
    stage,
    title: "",
    next_owner: "",
    date: null,
  };
  const step: Step = {
    action: pin.action,
    key: focus.step,
    expectation: prior,
    label: "",
    reason: "",
    owner: "",
    due: null,
  };
  if (pin.source === "lead_draft" || pin.source === "brief" || pin.source === "private_quotation") {
    return deps.verifyPrivateSalesStep(auth, db, day, work, step, expected, input.receipt);
  }
  if (historicalCallback || pin.source === "campaign" || pin.source === "session") {
    const loc = item?.locator;
    if (pin.purpose && loc && (loc.source === "session" || loc.source === "campaign")) {
      step.call = {
        name: "prepare_campaign_messages",
        arguments: {
          purpose: pin.purpose,
          campaign_id: loc.source === "session" ? loc.campaignId : loc.id,
          ...(loc.source === "session" && { session_id: loc.id }),
        },
      };
    }
    return deps.verifyOperationsSalesStep(
      auth,
      db,
      day,
      work,
      step,
      expected,
      input.receipt,
      historicalCallback ? { parent: rolled ? focus.reference : pin.parent, rolled } : undefined,
    );
  }
  return deps.verifyCommercialSalesStep(
    auth,
    db,
    day,
    work,
    step,
    expected,
    input.receipt,
    accounting && rolled ? focus.reference : undefined,
  );
}

function moves(state: ClientSessionState, pin?: Pin): Result["moves"] {
  if (state.stalePositions) return ["refresh", "find"];
  const frame = state.frames.at(-1)!;
  const actions: Result["moves"] = [];
  if (state.focus) {
    actions.push("recheck", "skip");
    if (pin) actions.push("verify");
  } else actions.push("select");
  if ((frame.page + 1) * 3 < frame.options.length) actions.push("more");
  if (state.focus || state.frames.length > 1 || frame.page > 0) actions.push("back");
  return [...actions, "refresh", "find"];
}

// A proved save survives the loss of its navigation history. Never offer
// a different workflow or an unusable continuation in that case.
function finishSave(calendar: Calendar, check: ClientSessionCheck): Result {
  return {
    ...empty(
      calendar,
      "verified",
      "The save is verified. Start a fresh lookup or return to the Daily Guide.",
    ),
    evidence: check.evidence,
  };
}

async function respond(
  snapshot: Snapshot,
  calendar: Calendar,
  turn: ReturnType<typeof reduceClientSession>,
  lookup?: Lookup,
  check?: ClientSessionCheck,
): Promise<Result> {
  const { index, binding } = snapshot;
  const { state, page } = turn;
  if (!state.frames.length) {
    if (check) return finishSave(calendar, check);
    if (turn.notice?.includes("narrow")) return empty(calendar, "choose", turn.notice);
    return unavailable(calendar);
  }
  const item = turn.focus ? index.items.get(turn.focus) : undefined;
  const step = item ? await offer(snapshot, item) : null;
  const context: Context = {
    lookup,
    page: page.map((r) => slot(binding.owner, index.items.get(r)!)),
  };
  // Pin each root option to its verified company. Equal names and aliases
  // cannot stand in for that relationship on a later turn.
  if (lookup?.company)
    context.companies = state.frames[0].options.map(
      (ref) => companyRoot(snapshot.catalog, ref)!.reference,
    );
  let bound = state;
  if (item && state.focus) {
    const focus = {
      reference: state.focus.reference,
      step: state.focus.step,
      expectation: step?.expectation,
    };
    bound = bindClientSessionAfterCheck(state, focus);
    if (!step?.expectation && bound.focus) delete bound.focus.expectation;
    if (step) context.pin = verificationPin(binding.owner, sourceOf(item, index), step);
  }
  const continuation = seal(binding, bound, context);
  if (!continuation) return check ? finishSave(calendar, check) : restart(calendar);
  return {
    ...calendar,
    status: check ? "verified" : item ? "focused" : "choose",
    continuation,
    choices: page.map((id) => choice(index.items.get(id)!)),
    focus: item ? display(item.work) : null,
    step,
    moves: moves(bound, context.pin),
    ...(step?.action === "read_only"
      ? {
          notice: [turn.notice, "Say Next when you want to continue."].filter(Boolean).join(" "),
        }
      : turn.notice && { notice: turn.notice }),
    ...(check && {
      evidence: check.evidence,
      notice:
        check.notice ??
        (step
          ? "The save is verified. Check the current step for this work."
          : "The save is verified. Choose what to open next."),
    }),
  };
}

// A deal normally exposes one ranked action. A materialized path may
// descend into its exact renewal or quotation. Reprove the relationship
// on every turn without making unrelated project children selectable.
function navigationNodes(index: Index, frames: ClientSessionState["frames"]) {
  const nodes = { ...index.nodes };
  for (const frame of frames) {
    const { parent, options } = frame;
    if (!parent || options.length !== 1) continue;
    const opportunity = index.items.get(parent)?.locator;
    const item = index.items.get(options[0]);
    if (
      opportunity?.source !== "deal" ||
      !item ||
      item.parentReference !== parent ||
      !nodes[parent].children.includes(options[0])
    )
      continue;
    const child = item.locator;
    if (
      (child.source === "quote" ||
        (child.source === "engagement" && opportunity.engagementId === child.id)) &&
      child.dealId === opportunity.id
    )
      nodes[parent] = { ...nodes[parent], expandable: true, children: options };
  }
  return nodes;
}

// Rebuild the selected path from the verified successor upward. Keep
// choices only at their own parent level. This handles both insertion of
// an opportunity on renewal and its removal on Accounting acceptance.
function followSave(state: ClientSessionState, index: Index, matches: string[], saved: string) {
  const { items } = index;
  const selected = state.frames.map(
    (_, i) => state.frames[i + 1]?.parent ?? state.focus!.reference,
  );
  const target = items.get(saved)?.currentQuotation ?? saved;
  const path = [saved];
  while (path[0] !== selected[0]) {
    const parent = items.get(path[0])?.parentReference;
    if (!parent || path.includes(parent)) break;
    path.unshift(parent);
  }
  // A direct replacement or conversion can retire the original root.
  // Start at the specialist's saved reference, never an unseen ancestor.
  if (path[0] !== selected[0]) path.splice(0, path.length - 1);
  if (target !== saved) path.push(target);
  const frames = path.map((ref, i) => {
    const parent = i ? path[i - 1] : undefined;
    const prior = state.frames.findIndex((frame) => frame.parent === parent);
    if (prior < 0) return { parent, options: [ref], page: 0 };
    const frame = state.frames[prior];
    if (frame.options.includes(ref)) return frame;
    return { ...frame, options: frame.options.map((id) => (id === selected[prior] ? ref : id)) };
  });
  const nodes = navigationNodes(index, frames);
  const focus = { reference: target, step: nodes[target].step! };
  // Let the reducer check real edges, discard stale siblings and enforce
  // both bounds. Overflow retires the history, never the verified receipt.
  return reduceClientSession(
    { ...state, frames, focus },
    { nodes, matches: matches.includes(path[0]) ? matches : [...matches, path[0]] },
    { move: "recheck" },
  );
}

async function navigate(
  snapshot: Snapshot,
  calendar: Calendar,
  ranked: ClientSessionRankedEvidence,
  input: Input,
  previous: Previous | null,
): Promise<Result> {
  const { binding, index, catalog } = snapshot;
  const { nodes, items } = index;
  const owner = binding.owner;
  const { move, position } = input;
  if (move === "find") {
    const { matches, conflict } = matchRankedClientSessionCatalog(
      catalog,
      ranked,
      input.selector!,
      {
        hint: input.hint,
        namedClient: input.named_client,
      },
    );
    if (conflict)
      return empty(
        calendar,
        "choose",
        "The company and reference do not match. Please clarify which to use.",
      );
    if (!matches.length || matches.some((id) => !items.has(id))) return unavailable(calendar);
    const turn = reduceClientSession(null, { matches, nodes }, { move });
    return respond(snapshot, calendar, turn, lookupFor(owner, input));
  }
  if (!previous) return restart(calendar);
  const { state, context } = previous;

  const focus = state.focus;
  const original = state.frames[0].options;
  const { lookup, companies, pin } = context;
  // Accounting closes the opportunity in the acceptance transaction.
  // Only its pinned, still-authorized quotation can establish company
  // scope here. The specialist must still prove the closed deal and job.
  const accountingHandoff = pin?.source === "quote" && pin.action === "accounting_handoff";
  const quote = accountingHandoff ? items.get(pin.origin)?.locator : undefined;
  // The engagement can outlive its deal. Without the pinned quotation
  // we cannot tell whether its current action still belongs to that deal.
  const focused = focus && items.get(focus.reference);
  const staleRenewal =
    accountingHandoff &&
    focused?.locator.source === "engagement" &&
    (quote?.source !== "quote" ||
      (focused.locator.dealId !== null && focused.locator.dealId !== quote.dealId));
  const closedDeal =
    move === "verify" &&
    focus &&
    !items.has(focus.reference) &&
    quote?.source === "quote" &&
    quote.dealId &&
    pin?.parent === focus.reference &&
    refFor(owner, "client-session:opportunity:" + quote.dealId) === focus.reference
      ? focus.reference
      : undefined;
  const inScope = (ref: string) => {
    if (!lookup?.company) return true;
    const historical =
      move === "verify" &&
      ref === pin?.origin &&
      !items.has(ref) &&
      (pin.source === "callback" || pin.source === "private_quotation");
    const scopeRef =
      ref === closedDeal ? pin!.origin : historical && pin?.parent ? pin.parent : ref;
    const root = companyRoot(catalog, scopeRef);
    if (
      !root ||
      !companies ||
      ![root.title, ...root.aliases].some(
        (name) => refFor(owner, normalize(name)) === lookup.company,
      )
    )
      return false;
    const i = original.indexOf(ref);
    return i >= 0 ? companies[i] === root.reference : companies.includes(root.reference);
  };
  const prior = original.filter(inScope);
  if (lookup?.company) {
    const anchor = state.frames[1]?.parent ?? focus?.reference;
    if (!prior.length || (anchor && !prior.includes(anchor))) return unavailable(calendar);
  }
  const roots =
    move === "refresh" && !focus && state.frames.length === 1 && context.lookup
      ? refreshMatches(owner, context.lookup, prior, catalog, ranked)
      : prior;
  const fresh = {
    nodes: navigationNodes(index, state.frames),
    matches: roots.filter((id) => items.has(id) && inScope(id)),
  };

  if (move === "verify") {
    if (!focus) return restart(calendar);
    const check = context.pin ? await verify(snapshot, focus, context.pin, input) : unverified;
    if (check.outcome === "unavailable") return unavailable(calendar);
    if (check.outcome !== "verified" || !check.evidence) {
      if (!focused && !closedDeal && pin?.source !== "callback") return unavailable(calendar);
      return {
        ...empty(
          calendar,
          "unverified",
          "This save could not be verified. Check the review and browser receipt.",
        ),
        focus: focused && !staleRenewal ? display(focused.work) : null,
        continuation: input.continuation!,
        moves: context.pin ? ["verify", "recheck", "find"] : ["recheck", "find"],
      };
    }
    if (staleRenewal) return finishSave(calendar, check);
    const next = check.savedReference ?? focus.reference;
    if (!items.has(next) || !inScope(next)) return finishSave(calendar, check);
    if (check.verifiedOptionSetId && check.verifiedOptionSetId !== items.get(next)?.optionSetId) {
      const choices = reduceClientSession({ ...state, focus: null }, fresh, { move: "recheck" });
      return respond(snapshot, calendar, choices, lookup, {
        ...check,
        notice:
          "The earlier comparison was saved. The current comparison changed. Please choose again.",
      });
    }
    const turn = followSave(state, index, fresh.matches, next);
    if (!turn.focus || !inScope(turn.focus)) return finishSave(calendar, check);
    return respond(snapshot, calendar, turn, context.lookup, check);
  }
  if (staleRenewal) return restart(calendar);
  if (focus && !items.has(focus.reference)) return unavailable(calendar);
  if (
    focus &&
    items.get(focus.reference)?.optionSetId &&
    nodes[focus.reference].step !== focus.step &&
    (move === "refresh" || move === "recheck" || move === "skip")
  ) {
    const updated = reduceClientSession({ ...state, focus: null }, fresh, { move: "recheck" });
    return respond(
      snapshot,
      calendar,
      { ...updated, notice: "The comparison changed. Please choose again." },
      lookup,
    );
  }
  if (move === "select" && position && !focus && !state.stalePositions) {
    const original = clientSessionPage(state.frames.at(-1)!)[position - 1];
    const current = items.get(original);
    if (!current || slot(owner, current) !== context.page[position - 1]) {
      const updated = reduceClientSession(state, fresh, { move: "refresh" });
      if (!updated.state.frames.length) return unavailable(calendar);
      return respond(
        snapshot,
        calendar,
        { ...updated, notice: "These choices changed. Please choose again." },
        context.lookup,
      );
    }
  }
  const turn = reduceClientSession(state, fresh, { move, position });
  return respond(snapshot, calendar, turn, context.lookup);
}

const sessionDeadline = 18000;

export async function getClientSession(
  ctx: RequestAuthorization,
  raw: unknown,
  overrides: Partial<ClientSessionDeps> = {},
): Promise<ClientSessionResult> {
  let calendar: Calendar = {
    read_only: true,
    as_of: new Date().toISOString(),
    local_date: "",
    timezone: "",
  };
  const config = leadConfig();
  if (!config || !clientSessionsEnabled()) return restart(calendar);
  if (!canUseClientSession(ctx)) return unavailable(calendar);
  // An explicit find starts a new conversation, even if a caller echoed
  // the previous opaque continuation. No other foreign fields are accepted.
  if (
    raw &&
    typeof raw === "object" &&
    "continuation" in raw &&
    (!("move" in raw) || raw.move === "find")
  ) {
    const clean = { ...raw };
    Reflect.deleteProperty(clean, "continuation");
    raw = clean;
  }
  const parsed = clientSessionInput.safeParse(raw);
  if (!parsed.success) return restart(calendar);
  const input = parsed.data;
  const good = input.continuation ?? null;
  const turn = good ? openTurn(config.key, good) : null;
  if (good && !turn) return restart(calendar);
  const deps = { ...readers, ...overrides };
  const { owner, client, key } = config;
  let source = "profile";
  function incomplete(names: readonly string[] = []): Result {
    const safeNames = names.filter((name) => categories.has(name));
    return {
      ...empty(
        calendar,
        "incomplete",
        "The read is incomplete. Retry this request with the last good selection.",
      ),
      unavailable_sources: safeNames.length ? safeNames : [source],
      continuation: good,
      moves: ["retry"],
    };
  }

  // Leave headroom for the 20-second transport deadline. Bound connection
  // acquisition as well as the transaction body and prevent later queries
  // from a stalled reader after the transaction has returned its connection.
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const expires = Date.now() + sessionDeadline;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      stopped = true;
      reject(Error("Session timeout"));
    }, sessionDeadline);
  });
  async function run(db: Queryable): Promise<Result> {
    await db.query("set transaction isolation level repeatable read, read only");
    const profile = await queryOne<Profile & { at: string }>(
      "select p.*,now() as at from profiles p where id=$1 and role='sales' and status='active'",
      [owner],
      db,
    );
    if (!profile) return unavailable(calendar);
    const now = new Date(profile.at).toISOString();
    const day = { now, ...briefingDay(now, profile.timezone) };
    calendar = { read_only: true, as_of: now, timezone: day.zone, local_date: day.date };
    const auth = await loadAuthorizationForProfile(profile, db);
    if (!canUseClientSession(auth)) return unavailable(calendar);
    source = "consent";
    const consent = await leadConsent(owner, db, false);
    if (!consent) return unavailable(calendar);
    const binding: Binding = {
      owner,
      client,
      key,
      consent,
      date: day.date,
      zone: day.zone,
    };
    const state = turn && openClientSession(binding, turn.token);
    const previous = turn && state ? { state, context: turn.context } : null;
    if (input.move !== "find" && !previous) return restart(calendar);
    source = "directory";
    const catalog = await deps.loadClientSessionCatalog(auth, db, day);
    if (!catalog.complete || catalog.unavailable.length) return incomplete(catalog.unavailable);
    source = "private";
    const privateRows = await deps.readPrivateSalesEvidence(auth, db, day, catalog);
    // In production the commercial reader supplies the operations reader
    // with its existing ranking. Only an injected operations reader runs solo.
    source = "operations";
    const operations = overrides.readOperationsSalesEvidence
      ? await deps.readOperationsSalesEvidence(auth, db, day, catalog)
      : undefined;
    source = "commercial";
    const ranked = await deps.readCommercialSalesEvidence(
      auth,
      db,
      day,
      catalog,
      privateRows,
      operations,
    );
    if (ranked.unavailable.length) return incomplete(ranked.unavailable);
    const current = index(catalog, ranked, owner);
    source = input.move === "verify" ? "reviews" : "commercial";
    return navigate(
      { auth, db, day, binding, index: current, deps, catalog },
      calendar,
      ranked,
      input,
      previous,
    );
  }
  // Nothing is written here, so an answer that was already read stays valid when
  // only the commit, rollback or connection release fails after it.
  let settled: Result | undefined;
  try {
    const work = transaction(async (connection) => {
      let limit = Infinity;
      const db: Queryable = {
        async query(text, values) {
          if (stopped) throw Error("Closed snapshot");
          // PostgreSQL cancels a slow statement itself, so a late one cannot hold the
          // connection past the deadline. Each limit is set a little below the time
          // left, which spares most statements a new one. Zero would mean no limit.
          // A rollback runs in a failed transaction, which accepts no new limit, and
          // restores the older one. The next statement then sets its own.
          if (/^rollback to/i.test(text)) {
            limit = Infinity;
            return connection.query(text, values);
          }
          const left = Math.max(expires - Date.now(), 2);
          if (limit > left && !/^set transaction/i.test(text)) {
            limit = Math.floor(Math.max(left - 1000, left / 2));
            await connection.query(`set local statement_timeout=${limit}`);
            if (stopped) throw Error("Closed snapshot");
          }
          return connection.query(text, values);
        },
      };
      try {
        settled = await Promise.race([run(db), deadline]);
      } catch (error) {
        if (deniedAccess(error)) settled = unavailable(calendar);
        throw error;
      }
      return settled;
    });
    return await Promise.race([work, deadline]);
  } catch {
    return settled ?? incomplete();
  } finally {
    stopped = true;
    clearTimeout(timer!);
  }
}
