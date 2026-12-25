import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import { query, queryOne, type Queryable } from "@/server/db/neon.server";
import {
  clientSessionStepKey,
  type ClientSessionBinding,
} from "@/server/native-ops/client-session-continuation.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import { openPreview, previewKey, sealPreview } from "./draft-preview.server";

const identifier = z.string().min(1).max(256);
const claimsSchema = z.strictObject({
  purpose: z.literal("client-session-preview"),
  owner: identifier,
  client: identifier,
  consent: identifier,
  parentKind: z.enum([
    "lead_draft",
    "lead",
    "campaign_brief",
    "campaign",
    "engagement",
    "opportunity",
    "task",
    "brief",
    "quote",
  ]),
  parentId: identifier,
  sessionId: z.uuid().optional(),
  purposeKey: identifier.optional(),
  step: z.string().regex(/^[a-f0-9]{24}$/),
  expectedReviewId: z.uuid().nullable(),
});
// A guard cannot outlive the closed-row evidence used to reject its replay.
const guardLifetime = 60 * 60 * 1000;
const digest = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .nullable();
const observationSchema = z.strictObject({ attempts: digest, terminal: digest });
type ReviewObservation = z.infer<typeof observationSchema>;
const payload = z.strictObject({
  v: z.literal(3),
  observed: observationSchema,
  issuedAt: z.int().positive(),
  claims: claimsSchema,
});
export type ReviewGuardClaims = z.infer<typeof claimsSchema>;
export type ReviewGuardBinding = Pick<ClientSessionBinding, "owner" | "client" | "consent" | "key">;
const limit = 4096;
export const reviewGuardFields = {
  review_guard: z
    .string()
    .min(1)
    .max(limit)
    .optional()
    .describe("Pass the private guard from this guided step unchanged. Never display it."),
  replace_review_id: z
    .uuid()
    .optional()
    .describe("Only with the guard and explicit Sales agreement to replace this open review."),
};
const machineFields = z.strictObject(reviewGuardFields);
export type ReviewGuardFields = z.infer<typeof machineFields>;

function guardKey({ key, owner, client, consent }: ReviewGuardBinding) {
  if (!/^[a-f0-9]{64}$/i.test(key) || !owner || !client || !consent) return null;
  return previewKey(key, ["client-session-preview-v3", owner, client, consent]);
}
function bound(binding: ReviewGuardBinding, claims: ReviewGuardClaims) {
  return (
    claims.owner === binding.owner &&
    claims.client === binding.client &&
    claims.consent === binding.consent
  );
}
// A synchronous caller can assert a pristine slot or pin a known review.
// To reissue after earlier work, use sealReviewGuardForSnapshot on the session connection.
export function sealReviewGuard(
  binding: ReviewGuardBinding,
  claims: ReviewGuardClaims,
): string | null {
  return sealObserved(binding, claims, Date.now(), { attempts: null, terminal: null });
}

function sealObserved(
  binding: ReviewGuardBinding,
  claims: ReviewGuardClaims,
  issuedAt: number,
  observed: ReviewObservation,
) {
  try {
    const key = guardKey(binding);
    const parsed = payload.safeParse({ v: 3, issuedAt, claims, observed });
    if (!key || !parsed.success || !bound(binding, parsed.data.claims)) return null;
    const token = sealPreview(key, parsed.data);
    return token.length <= limit ? token : null;
  } catch {
    return null;
  }
}
export function openReviewGuard(
  binding: ReviewGuardBinding,
  token: string,
): ReviewGuardClaims | null {
  const envelope = openEnvelope(binding, token);
  return envelope && !envelope.expired ? envelope.claims : null;
}

function openEnvelope(binding: ReviewGuardBinding, token: string) {
  if (!token || token.length > limit || !/^[-\w]+$/.test(token)) return null;
  try {
    const key = guardKey(binding);
    if (!key || Buffer.from(token, "base64url").toString("base64url") !== token) return null;
    const parsed = payload.safeParse(openPreview(key, token));
    if (!parsed.success || !bound(binding, parsed.data.claims)) return null;
    const age = Date.now() - parsed.data.issuedAt;
    return age >= 0 ? { ...parsed.data, expired: age >= guardLifetime } : null;
  } catch {
    return null;
  }
}

export type GuardDecision = "create" | "reuse" | "replace" | "conflict" | "gone";
export function reviewGuardDecision({
  expectedReviewId,
  currentReviewId,
  replaceReviewId,
  identical,
}: {
  expectedReviewId: string | null;
  currentReviewId: string | null;
  replaceReviewId?: string;
  identical: boolean;
}): GuardDecision {
  if (!currentReviewId) return expectedReviewId || replaceReviewId ? "gone" : "create";
  if (expectedReviewId && expectedReviewId !== currentReviewId) return "conflict";
  if (identical) return "reuse";
  return replaceReviewId === currentReviewId ? "replace" : "conflict";
}

export function reviewStopped(status: "conflict" | "gone" = "conflict") {
  return {
    status,
    message: "Recheck the selected work and its open review before preparing again.",
  };
}
type Stopped = ReturnType<typeof reviewStopped>;
type Access = { c: { owner: string; client: string; key: string }; binding: string };
type Target = Pick<
  ReviewGuardClaims,
  "parentKind" | "parentId" | "sessionId" | "purposeKey" | "step"
>;
export type ReviewRequest = { token: string; replaceReviewId?: string; ctx: McpToolContext };

// Strip the two machine fields before parsing any business input. In particular,
// they must never become part of encrypted previews or browser submissions.
export function reviewPreparation<T extends object, R>(
  work: (owner: string, raw: T, request: ReviewRequest | null) => Promise<R>,
) {
  function prepare(owner: string, input: T & ReviewGuardFields): Promise<Exclude<R, Stopped>>;
  function prepare(owner: string, input: T & ReviewGuardFields, ctx: McpToolContext): Promise<R>;
  async function prepare(owner: string, input: T & ReviewGuardFields, ctx?: McpToolContext) {
    const { review_guard, replace_review_id, ...raw } = input;
    return work(owner, raw as T, reviewRequest({ review_guard, replace_review_id }, ctx));
  }
  return prepare;
}

// The wrapper passes its own context separately. Neither the fields nor a valid seal
// can stand in for the original reader or for transaction-local consent.
export function reviewRequest(
  fields: ReviewGuardFields,
  ctx?: McpToolContext,
): ReviewRequest | null {
  const { review_guard, replace_review_id } = machineFields.parse(fields);
  if (review_guard === undefined && replace_review_id === undefined) return null;
  if (!ctx || !review_guard) throw Error("Unavailable review");
  return { token: review_guard, replaceReviewId: replace_review_id, ctx };
}

export async function boundReviewGuard(
  a: Access,
  request: ReviewRequest,
  target: Omit<Target, "step">,
) {
  const { leadReader } = await import("@/server/mcp/lead-draft-access.server");
  const { owner, client, key } = a.c;
  if (!leadReader(request.ctx) || request.ctx.authorization.actor.profileId !== owner) return null;
  const envelope = openEnvelope({ owner, client, key, consent: a.binding }, request.token);
  if (!envelope) return null;
  const { claims, issuedAt } = envelope;
  if (
    claims.parentKind !== target.parentKind ||
    claims.parentId !== target.parentId ||
    claims.sessionId !== target.sessionId ||
    claims.purposeKey !== target.purposeKey
  )
    return null;
  if (envelope.expired) return "gone" as const;
  return { ...claims, issuedAt, observed: envelope.observed };
}

export async function checkedReviewGuard(a: Access, request: ReviewRequest, target: Target) {
  const claims = await boundReviewGuard(a, request, target);
  if (claims === "gone") return claims;
  return claims?.step === target.step ? claims : null;
}

type Pending = {
  id: string;
  expires_at: Date;
  client_digest: string;
  consent_digest: string;
  sealed: string;
};
const reviewTables = {
  lead: "sales_lead_reviews",
  lead_draft: "sales_campaign_brief_reviews",
  campaign_brief: "sales_quotation_reviews",
  engagement: "sales_renewal_reviews",
  campaign: "campaign_message_reviews",
  quote: "guided_quote_approval_reviews",
  comparison: "proposal_option_reviews",
  promotion: "proposal_option_promotion_reviews",
  outcome: "callback_outcome_reviews",
  conversion: "consultation_conversion_reviews",
  scope: "consultation_scope_reviews",
  revision: "consultation_quote_reviews",
  pricing: "consultation_quote_reviews",
};
const reviewKeys = {
  lead: "match_digest=$2",
  lead_draft: "draft_id=$2",
  campaign_brief: "brief_id=$2",
  engagement: "engagement_id=$2",
  campaign: "campaign_id=$2 and session_id is not distinct from $3::uuid and purpose=$4",
  quote: "quote_id=$2",
  comparison: "opportunity_id=$2",
  promotion: "opportunity_id=$2",
  outcome: "task_id=$2",
  conversion: "task_id=$2",
  scope: "lead_id=$2",
  revision: "brief_id=$2 and kind='revision'",
  pricing: "brief_id=$2 and kind='quote'",
};
type SlotKind = keyof typeof reviewTables;
export type ReviewKind = SlotKind;

const commercialParents = {
  comparison: "opportunity",
  promotion: "opportunity",
  outcome: "task",
  conversion: "task",
  scope: "lead",
  revision: "brief",
  pricing: "brief",
} as const;
type CommercialKind = keyof typeof commercialParents;

// These workflows share parent types but have separate unique pending keys.
// Keep the UUID available for the indexed lookup and authenticate the purpose.
export function commercialReviewTarget(kind: CommercialKind, parentId: string) {
  return {
    parentKind: commercialParents[kind],
    parentId,
    purposeKey: createHash("sha256")
      .update(JSON.stringify([kind, parentId]))
      .digest("hex"),
  };
}

function slotFor(claims: ReviewGuardClaims): SlotKind | null {
  const { parentKind, parentId, purposeKey, sessionId } = claims;
  if (parentKind === "campaign") return purposeKey ? "campaign" : null;
  if (sessionId) return null;
  if (purposeKey) {
    if (!z.uuid().safeParse(parentId).success) return null;
    for (const kind of Object.keys(commercialParents) as CommercialKind[]) {
      if (
        commercialParents[kind] === parentKind &&
        commercialReviewTarget(kind, parentId).purposeKey === purposeKey
      )
        return kind;
    }
    return null;
  }
  switch (parentKind) {
    case "lead":
      return /^[a-f0-9]{64}$/.test(parentId) ? parentKind : null;
    case "lead_draft":
    case "campaign_brief":
    case "engagement":
    case "quote":
      return parentKind;
    default:
      return null;
  }
}

const consultationSteps = {
  conversion: [
    "prepare_consultation_conversion",
    "outcome_receipt",
    "Check the confirmed consultation for duplicates.",
  ],
  scope: ["prepare_consultation_scope", "conversion_receipt", "Prepare the consultation scope."],
  revision: [
    "prepare_consultation_scope_revision",
    "scope_receipt",
    "Review the revised consultation scope.",
  ],
  pricing: ["prepare_consultation_quote", "scope_receipt", "Prepare the consultation quotation."],
} as const;

// A confirmed callback leaves the open task directory. Its next specialist
// step is identified by the verified receipt and, for pricing, current version.
export function consultationPreparationStep(
  owner: string,
  kind: keyof typeof consultationSteps,
  parentId: string,
  receipt: string,
  version?: number,
) {
  const [name, field, label] = consultationSteps[kind];
  const reference = refFor(owner, "client-session:" + commercialParents[kind] + ":" + parentId);
  return clientSessionStepKey(owner, reference, {
    action: name,
    label,
    reason: "Confirmed consultation",
    owner: "You",
    due: null,
    ...(version !== undefined && { expectation: { version } }),
    call: { name, arguments: { [field]: receipt } },
  });
}

const ownerColumn = (kind: SlotKind) => (kind === "outcome" ? "actor_id" : "owner_id");
const reviewDeadline = (kind: SlotKind) =>
  kind === "comparison" || kind === "promotion"
    ? "least(expires_at,created_at+interval '60 minutes')"
    : "expires_at";

// Tell the owner why a link stopped working. Cleanup marks lapsed reviews
// superseded, so a passed deadline is reported as expired in either state.
export async function reviewClosure(owner: string, id: string, kind: SlotKind, db?: Queryable) {
  const row = await queryOne<{ state: string; lapsed: boolean }>(
    `select state,${reviewDeadline(kind)}<=clock_timestamp() lapsed from ${reviewTables[kind]}
     where id=$1 and ${ownerColumn(kind)}=$2 and state in ('pending','expired','cancelled','superseded')`,
    [id, owner],
    db,
  );
  if (!row) return null;
  if (row.state === "cancelled") return "cancelled";
  if (row.state === "expired" || row.lapsed) return "expired";
  return row.state === "superseded" ? "replaced" : null;
}

// An explicit replacement is a continuation of one live predecessor.
// Its ID is a one-way, grant-bound link to that exact row. Independent
// preparations never use this derivation, even if cleanup supersedes a row.
export function replacementReviewId(a: Access, kind: SlotKind, predecessor: string) {
  const bytes = previewKey(a.c.key, [
    "review-replacement-v1",
    kind,
    a.c.owner,
    a.c.client,
    a.binding,
    predecessor,
  ]).subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

type SlotRow = { id: string; state: string; live: boolean };

// Preserve the v3 observation format: SHA-256 of sorted comma-separated
// UUIDs, with null for the empty set. Keep only the fingerprints in the seal.
function observe(rows: SlotRow[]): ReviewObservation {
  const digest = (items: SlotRow[]) =>
    items.length
      ? createHash("sha256")
          .update(items.map((r) => r.id).join(","))
          .digest("hex")
      : null;
  return {
    attempts: digest(rows),
    terminal: digest(
      rows.filter((r) => ["cancelled", "saved", "confirmed", "expired"].includes(r.state)),
    ),
  };
}

async function readReviewSlot(
  db: Queryable,
  kind: SlotKind,
  claims: ReviewGuardClaims,
  issuedAt: number,
) {
  const args: unknown[] = [claims.owner, claims.parentId];
  if (kind === "campaign") args.push(claims.sessionId ?? null, claims.purposeKey);
  const rows = await query<SlotRow>(
    `select id,state,state='pending' and ${reviewDeadline(kind)}>clock_timestamp() live
       from ${reviewTables[kind]} where ${ownerColumn(kind)}=$1 and ${reviewKeys[kind]}
       and expires_at >= $${args.length + 1} order by id`,
    [...args, new Date(issuedAt - guardLifetime)],
    db,
  );
  return { rows, currentId: rows.find((row) => row.live)?.id ?? null };
}

// Issue on the same read-only snapshot as the authorized focus. Only opaque
// fingerprints enter the seal. No caller-supplied history is accepted.
export async function sealReviewGuardForSnapshot(
  db: Queryable,
  binding: ReviewGuardBinding,
  claims: ReviewGuardClaims,
): Promise<string | null> {
  const checked = claimsSchema.safeParse(claims);
  if (!checked.success || !bound(binding, checked.data) || !guardKey(binding)) return null;
  const kind = slotFor(checked.data);
  if (!kind) return null;
  const issuedAt = Date.now();
  const { currentId, rows } = await readReviewSlot(db, kind, checked.data, issuedAt);
  if (currentId !== checked.data.expectedReviewId) return null;
  return sealObserved(binding, checked.data, issuedAt, observe(rows));
}

// The only changes allowed since an empty snapshot are a winner and
// its deliberate live replacements. A new preparation after expiry has
// no predecessor link, so the expired generation stays in the comparison.
export async function reviewHistory(
  db: Queryable,
  a: Access,
  kind: SlotKind,
  claims: ReviewGuardClaims & { issuedAt: number; observed: ReviewObservation },
  currentReviewId: string | null,
) {
  const slot = await readReviewSlot(db, kind, claims, claims.issuedAt);
  if (slot.currentId !== currentReviewId) return "changed";
  const predecessors = new Map<string, string>();
  if (currentReviewId) {
    for (const row of slot.rows) {
      if (row.state === "superseded")
        predecessors.set(replacementReviewId(a, kind, row.id), row.id);
    }
  }
  const chain = new Set<string>();
  let id: string | undefined = currentReviewId ?? undefined;
  while (id) {
    if (chain.has(id)) return "changed";
    chain.add(id);
    id = predecessors.get(id);
  }
  if (!claims.expectedReviewId) {
    const before = observe(slot.rows.filter((row) => !chain.has(row.id)));
    if (
      before.attempts !== claims.observed.attempts ||
      before.terminal !== claims.observed.terminal
    )
      return "changed";
  }
  return chain.size > 1 ? "replacement" : "unchanged";
}

// Clear ciphertext on the existing schedule. Keep metadata for one lookback
// plus a full guard lifetime after expiry, independent of insertion order.
export async function cleanExpiredReviews(
  db: Queryable,
  kind: Exclude<SlotKind, "quote" | CommercialKind>,
  owner: string,
  parentId?: string,
) {
  const table = reviewTables[kind];
  const scoped = kind === "campaign_brief" && Boolean(parentId);
  await db.query(
    `with removed as (
       delete from ${table} where owner_id=$1 and state<>'saved'
         and expires_at<$2
     )
     update ${table} set state='superseded', sealed=null where owner_id=$1
       and state='pending' and expires_at<=clock_timestamp() and expires_at >= $2
       ${scoped ? "and brief_id=$3" : ""}`,
    scoped
      ? [owner, new Date(Date.now() - 2 * guardLifetime), parentId]
      : [owner, new Date(Date.now() - 2 * guardLifetime)],
  );
}

type CommercialRow = Pick<Pending, "id" | "expires_at" | "sealed" | "consent_digest"> & {
  client_digest?: string;
  outcome_receipt_id?: string;
  conversion_receipt_id?: string;
  scope_receipt_id?: string;
  option_set_id?: string;
  option_id?: string;
  target_draft_id?: string | null;
  target_digest?: string | null;
};
type CommercialChoice =
  | Stopped
  | { status: "reuse"; id: string; expires_at: Date }
  | { status: "replace"; id: string; predecessor: string }
  | { status: "create"; id: string };

// The caller owns the parent lock. The callback path additionally locks and
// revalidates the pending task evidence and caps the deadline at grant expiry.
export async function decideCommercialReview(
  db: Queryable,
  a: Access,
  request: ReviewRequest,
  kind: CommercialKind,
  parentId: string,
  matchesStep: (step: string, pinned: boolean) => boolean | Promise<boolean>,
  current: Pick<Pending, "id" | "expires_at"> | null,
  compare: () => boolean | "stale",
): Promise<CommercialChoice> {
  const claims = await boundReviewGuard(a, request, commercialReviewTarget(kind, parentId));
  if (!claims) return reviewStopped();
  if (claims === "gone" || (!current && claims.expectedReviewId)) return reviewStopped("gone");
  if (!(await matchesStep(claims.step, !!current && claims.expectedReviewId === current.id)))
    return reviewStopped();
  const currentReviewId = current?.id ?? null;
  if ((await reviewHistory(db, a, kind, claims, currentReviewId)) === "changed")
    return reviewStopped(current ? "conflict" : "gone");
  const identical = !!current && compare();
  if (identical === "stale") return reviewStopped();
  const choice = reviewGuardDecision({
    expectedReviewId: claims.expectedReviewId,
    currentReviewId,
    replaceReviewId: request.replaceReviewId,
    identical,
  });
  switch (choice) {
    case "conflict":
    case "gone":
      return reviewStopped(choice);
    case "create":
      return { status: choice, id: randomUUID() };
    case "reuse":
      return { status: choice, id: current!.id, expires_at: current!.expires_at };
    case "replace":
      return {
        status: choice,
        id: replacementReviewId(a, kind, current!.id),
        predecessor: current!.id,
      };
  }
}

// The row lock fixes the review's identity and contents, not the clock.
// Check the exact row again after authorization and relationship reads.
// Replacement paths check the deadline in the superseding UPDATE itself.
export async function reviewStillLive(
  db: Queryable,
  owner: string,
  kind: CommercialKind | "quote",
  parentId: string,
  id: string,
) {
  const needsGrant = kind !== "quote" && kind !== "comparison" && kind !== "promotion";
  return !!(await queryOne(
    `select 1 from ${reviewTables[kind]} where ${ownerColumn(kind)}=$1 and ${reviewKeys[kind]}
      and id=$3 and state='pending' and ${reviewDeadline(kind)}>clock_timestamp()
      ${needsGrant ? "and exists(select 1 from campaign_pilot_access where profile_id=$1 and can_reconcile and expires_at>clock_timestamp())" : ""}`,
    [owner, parentId, id],
    db,
  ));
}

type PreviewKind = Exclude<CommercialKind, "outcome">;
export async function checkCommercialReview(
  db: Queryable,
  a: Access,
  request: ReviewRequest,
  kind: PreviewKind,
  parentId: string,
  step: string,
  compare: (current: CommercialRow) => boolean | "stale",
  pinnedStep?: (current: CommercialRow) => string,
) {
  const current = await queryOne<CommercialRow>(
    `select r.*, ${reviewDeadline(kind)} as expires_at from ${reviewTables[kind]} r
     where owner_id=$1 and ${reviewKeys[kind]} and state='pending'
       and ${reviewDeadline(kind)}>clock_timestamp() for update`,
    [a.c.owner, parentId],
    db,
  );
  if (
    current &&
    (current.consent_digest !== a.binding ||
      ((kind === "comparison" || kind === "promotion") && current.client_digest !== a.c.client))
  )
    return reviewStopped();
  return decideCommercialReview(
    db,
    a,
    request,
    kind,
    parentId,
    (key, pinned) => key === step || (pinned && key === pinnedStep?.(current!)),
    current,
    () => compare(current!),
  );
}

// Standalone preparations retain their original supersession policy. For
// guided creates only clear expired rows. A verified replacement must still
// be live at the update, even if the deadline passed while waiting.
export async function supersedeCommercialReview(
  db: Queryable,
  owner: string,
  kind: PreviewKind,
  parentId: string,
  choice: Extract<CommercialChoice, { status: "replace" | "create" }> | null,
) {
  const predecessor = choice?.status === "replace" ? choice.predecessor : null;
  const condition = !choice
    ? ""
    : predecessor
      ? `and id=$3 and ${reviewDeadline(kind)}>clock_timestamp()`
      : `and ${reviewDeadline(kind)}<=clock_timestamp()`;
  const result = await db.query(
    `update ${reviewTables[kind]} set state='superseded',sealed=null
     where owner_id=$1 and ${reviewKeys[kind]} and state='pending' ${condition} returning id`,
    predecessor ? [owner, parentId, predecessor] : [owner, parentId],
  );
  return !predecessor || result.rows.length === 1;
}

type PrivateTarget = Omit<Target, "step"> &
  (
    | { parentKind: "lead" | "lead_draft" | "campaign_brief"; step: string }
    | { parentKind: "engagement"; due: string | null; step: string }
    | { parentKind: "campaign"; counts: string; purposeKey: string; step: string | null }
  );

// A recheck focuses the browser link. Accept its fingerprint only for
// the exact locked row, including its deadline.
function focusedReview(owner: string, origin: string, target: PrivateTarget, row: Pending) {
  const { id } = row;
  const expires_at = new Date(row.expires_at).toISOString();
  const expectation = { review_id: id };
  const link = (label: string, path: string) => ({
    label,
    url: origin + path + "?id=" + id,
    audience: "you" as const,
    expires_at,
  });
  const reference = (kind: string, subject = target.parentId) =>
    refFor(owner, "client-session:" + kind + ":" + subject);
  switch (target.parentKind) {
    case "lead":
      return undefined;
    case "lead_draft":
    case "campaign_brief": {
      const brief = target.parentKind === "lead_draft";
      const label = brief ? "Review campaign brief" : "Review quotation draft";
      return {
        id,
        step: clientSessionStepKey(owner, reference(brief ? "lead_draft" : "brief"), {
          action: brief ? "campaign_brief" : "prepare_quotation_draft",
          label,
          reason: "Waiting for your browser confirmation.",
          owner: "You",
          due: expires_at,
          expectation,
          link: link(label, brief ? "/api/campaign-brief-review" : "/api/quotation-review"),
        }),
      };
    }
    case "engagement":
      return {
        id,
        step: clientSessionStepKey(owner, reference("renewal"), {
          action: "renewal_draft",
          label: "Confirm the private renewal draft.",
          reason: "Renewal review ready",
          owner: "You",
          due: target.due,
          expectation,
          link: link("Review renewal draft", "/api/renewal-review"),
        }),
      };
    case "campaign":
      return {
        id,
        step: clientSessionStepKey(
          owner,
          reference("campaign", target.sessionId ? "session:" + target.sessionId : target.parentId),
          {
            action: "campaign_message",
            label: "Review " + target.purposeKey + " copy",
            reason: target.counts,
            owner: "You",
            due: null,
            expectation,
            link: link("Review campaign messages", "/api/campaign-message-review"),
          },
        ),
      };
  }
}

// Every caller already holds the sales owner's profile FOR UPDATE, which
// serializes even an empty slot. Never filter out a different grant's live row.
export async function checkPendingReview(
  db: Queryable,
  a: Access & { c: { origin: string } },
  request: ReviewRequest,
  target: PrivateTarget,
  key: (id: string) => Buffer,
  expected: (id: string, stored: unknown) => unknown,
): Promise<
  | Stopped
  | { status: "reuse"; id: string; expires_at: Date }
  | { status: "replace"; id: string }
  | null
> {
  const claims = await boundReviewGuard(a, request, target);
  if (!claims) return reviewStopped();
  if (claims === "gone") return reviewStopped("gone");
  const args = [a.c.owner, target.parentId];
  const current = await queryOne<Pending>(
    `select id,expires_at,client_digest,consent_digest,sealed from ${reviewTables[target.parentKind]}
     where owner_id=$1 and ${reviewKeys[target.parentKind]}
     and state='pending' and expires_at>clock_timestamp() for update`,
    target.parentKind === "campaign"
      ? [...args, target.sessionId ?? null, target.purposeKey]
      : args,
    db,
  );
  // A confirmed or expired link no longer has a reconstructable fingerprint.
  if (!current && claims.expectedReviewId) return reviewStopped("gone");
  if (claims.step !== target.step) {
    if (
      !current ||
      claims.expectedReviewId !== current.id ||
      claims.step !== focusedReview(a.c.owner, a.c.origin, target, current)?.step
    )
      return reviewStopped();
  }
  if ((await reviewHistory(db, a, target.parentKind, claims, current?.id ?? null)) === "changed")
    return reviewStopped(current ? "conflict" : "gone");
  let identical = false;
  if (current) {
    if (current.client_digest !== a.c.client || current.consent_digest !== a.binding)
      return reviewStopped();
    try {
      const stored = openPreview(key(current.id), current.sealed);
      // Compare the entire JSON representation which would be sealed, including
      // rebuilt evidence. Optional undefined fields disappear in sealPreview.
      identical = isDeepStrictEqual(
        stored,
        JSON.parse(JSON.stringify(expected(current.id, stored))),
      );
    } catch {
      /* Invalid or unreadable previews always require an explicit decision. */
    }
  }
  const choice = reviewGuardDecision({
    expectedReviewId: claims.expectedReviewId,
    currentReviewId: current?.id ?? null,
    replaceReviewId: request.replaceReviewId,
    identical,
  });
  if (choice === "gone" || choice === "conflict") return reviewStopped(choice);
  if (choice === "replace" && current)
    return { status: "replace", id: replacementReviewId(a, target.parentKind, current.id) };
  if (choice === "reuse" && current)
    return { status: "reuse", id: current.id, expires_at: current.expires_at };
  return null;
}

export function reviewLink(origin: string, path: string, id: string, expires_at: Date) {
  return {
    status: "awaiting_browser" as const,
    saved: false,
    review_id: id,
    review_url: origin + path + "?id=" + id,
    expires_at,
  };
}
