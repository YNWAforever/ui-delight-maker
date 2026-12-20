import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import { queryOne, type Queryable } from "@/server/db/neon.server";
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
const payload = z.strictObject({ v: z.literal(1), claims: claimsSchema });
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
  return previewKey(key, ["client-session-preview-v1", owner, client, consent]);
}
function bound(binding: ReviewGuardBinding, claims: ReviewGuardClaims) {
  return (
    claims.owner === binding.owner &&
    claims.client === binding.client &&
    claims.consent === binding.consent
  );
}
export function sealReviewGuard(
  binding: ReviewGuardBinding,
  claims: ReviewGuardClaims,
): string | null {
  try {
    const key = guardKey(binding);
    const parsed = payload.safeParse({ v: 1, claims });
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
  if (!token || token.length > limit || !/^[-\w]+$/.test(token)) return null;
  try {
    const key = guardKey(binding);
    if (!key || Buffer.from(token, "base64url").toString("base64url") !== token) return null;
    const parsed = payload.safeParse(openPreview(key, token));
    return parsed.success && bound(binding, parsed.data.claims) ? parsed.data.claims : null;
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

async function boundReviewGuard(a: Access, request: ReviewRequest, target: Target) {
  const { leadReader } = await import("@/server/mcp/lead-draft-access.server");
  const { owner, client, key } = a.c;
  if (!leadReader(request.ctx) || request.ctx.authorization.actor.profileId !== owner) return null;
  const claims = openReviewGuard({ owner, client, key, consent: a.binding }, request.token);
  if (
    !claims ||
    claims.parentKind !== target.parentKind ||
    claims.parentId !== target.parentId ||
    claims.sessionId !== target.sessionId ||
    claims.purposeKey !== target.purposeKey
  )
    return null;
  return claims;
}

export async function checkedReviewGuard(a: Access, request: ReviewRequest, target: Target) {
  const claims = await boundReviewGuard(a, request, target);
  return claims?.step === target.step ? claims : null;
}

type Pending = {
  id: string;
  expires_at: Date;
  client_digest: string;
  consent_digest: string;
  sealed: string;
};
const pendingSources = {
  lead: "sales_lead_reviews where owner_id=$1 and match_digest=$2",
  lead_draft: "sales_campaign_brief_reviews where owner_id=$1 and draft_id=$2",
  campaign_brief: "sales_quotation_reviews where owner_id=$1 and brief_id=$2",
  engagement: "sales_renewal_reviews where owner_id=$1 and engagement_id=$2",
  campaign:
    "campaign_message_reviews where owner_id=$1 and campaign_id=$2 and session_id is not distinct from $3::uuid and purpose=$4",
};

type PrivateTarget = Target &
  (
    | { parentKind: "lead" | "lead_draft" | "campaign_brief" }
    | { parentKind: "engagement"; due: string | null }
    | { parentKind: "campaign"; counts: string; purposeKey: string }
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
): Promise<Stopped | { status: "reuse"; id: string; expires_at: Date } | null> {
  const claims = await boundReviewGuard(a, request, target);
  if (!claims) return reviewStopped();
  const args = [a.c.owner, target.parentId];
  const current = await queryOne<Pending>(
    `select id,expires_at,client_digest,consent_digest,sealed from ${pendingSources[target.parentKind]}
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
