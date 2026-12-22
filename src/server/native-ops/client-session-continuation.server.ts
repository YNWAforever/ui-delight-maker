import { createHash } from "node:crypto";
import { z } from "zod";
import {
  clientSessionFrameLimit,
  clientSessionPage,
  clientSessionRowLimit,
  type ClientSessionState,
} from "@/lib/client-session-state";
import { clientSessionTokenLimit, type ClientSessionStep } from "@/lib/client-sessions";
import type { BriefingDay } from "@/lib/sales-briefing";
import { canonicalToolArgumentsJson } from "@/lib/tool-call-digest";
import { openPreview, previewKey, sealPreview } from "@/server/commands/draft-preview.server";

export type ClientSessionBinding = {
  owner: string;
  client: string;
  consent: string;
  key: string;
} & Pick<BriefingDay, "date" | "zone">;

export function clientSessionStepKey(
  owner: string,
  reference: string,
  step: Omit<ClientSessionStep, "key">,
): string {
  const { action, label, reason, owner: nextOwner, due, amount, link, call, expectation } = step;
  return createHash("sha256")
    .update(
      canonicalToolArgumentsJson({
        owner,
        reference,
        action,
        label,
        reason,
        nextOwner,
        due,
        amount,
        link,
        call,
        expectation,
      }),
    )
    .digest("hex")
    .slice(0, 24);
}

const reference = z.string().regex(/^[a-f0-9]{24}$/);
const expectation = z
  .strictObject({
    review_id: z.uuid().optional(),
    version: z.int().positive().optional(),
  })
  .refine((value) => value.review_id !== undefined || value.version !== undefined);

const frame = z.strictObject({
  options: z.array(reference).min(1).max(clientSessionRowLimit),
  page: z.int().nonnegative(),
  parent: reference.optional(),
});

const stateSchema = z
  .strictObject({
    frames: z.array(frame).max(clientSessionFrameLimit),
    stalePositions: z.literal(true).optional(),
    skipped: z.array(z.string().regex(/^[a-f0-9]{24}:[a-f0-9]{24}$/)).max(clientSessionRowLimit),
    focus: z
      .strictObject({
        reference,
        step: reference,
        expectation: expectation.optional(),
      })
      .nullable(),
  })
  .refine(({ frames, skipped, focus, stalePositions }) => {
    if (stalePositions && (focus || !frames.length)) return false;
    const known = new Set<string>();
    let page: string[] = [];
    for (const { options, page: index, parent } of frames) {
      if (parent === undefined ? known.size > 0 : !page.includes(parent)) return false;
      if (known.size + options.length > clientSessionRowLimit) return false;
      for (const ref of options) {
        if (known.has(ref)) return false;
        known.add(ref);
      }
      page = clientSessionPage({ options, page: index });
      if (!page.length) return false;
    }
    const refs = skipped.map((entry) => entry.split(":")[0]);
    return (
      new Set(refs).size === refs.length &&
      refs.every((ref) => known.has(ref)) &&
      (!focus || (page.includes(focus.reference) && !refs.includes(focus.reference)))
    );
  });

const version = 1;
const payloadSchema = z.strictObject({ v: z.literal(version), state: stateSchema });

function sessionKey({ key, owner, client, consent, date, zone }: ClientSessionBinding) {
  if (!/^[a-f0-9]{64}$/i.test(key) || !owner || !client || !consent || !date || !zone) return null;
  return previewKey(key, ["client-session-v1", owner, client, consent, date, zone]);
}

export function sealClientSession(
  binding: ClientSessionBinding,
  state: ClientSessionState,
): string | null {
  try {
    const key = sessionKey(binding);
    const payload = payloadSchema.safeParse({ v: version, state });
    if (!key || !payload.success) return null;
    const token = sealPreview(key, payload.data);
    return token.length <= clientSessionTokenLimit ? token : null;
  } catch {
    return null;
  }
}

export function openClientSession(
  binding: ClientSessionBinding,
  token: string,
): ClientSessionState | null {
  if (!token || token.length > clientSessionTokenLimit || !/^[\w-]+$/.test(token)) return null;
  try {
    if (Buffer.from(token, "base64url").toString("base64url") !== token) return null;
    const key = sessionKey(binding);
    if (!key) return null;
    const payload = payloadSchema.safeParse(openPreview(key, token));
    return payload.success ? payload.data.state : null;
  } catch {
    return null;
  }
}
