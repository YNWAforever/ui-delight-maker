import { z } from "zod";
import type { BriefingDay } from "@/lib/sales-briefing";
import { openPreview, previewKey, sealPreview } from "@/server/commands/draft-preview.server";
import type { GuideState } from "./sales-guide.server";

export type GuideBinding = {
  owner: string;
  client: string;
  consent: string;
  key: string;
} & Pick<BriefingDay, "date" | "zone">;

const maxContinuationLength = 16_384;
const reference = z
  .string()
  .length(24)
  .regex(/^[a-f0-9]+$/);
const slot = reference.nullable();

const stateSchema = z
  .strictObject({
    seen: z.array(z.tuple([reference, reference])),
    skipped: z.array(reference),
    batch: z.array(slot).max(3),
    focus: slot,
    backThrough: slot,
    stalePositions: z.boolean(),
  })
  .refine(({ seen, skipped, batch, focus, backThrough }) => {
    const shown = new Set(seen.map(([ref]) => ref));
    const skippedRefs = new Set(skipped);
    const slots = batch.filter((ref) => ref !== null);
    return (
      shown.size === seen.length &&
      skippedRefs.size === skipped.length &&
      new Set(slots).size === slots.length &&
      skipped.every((ref) => shown.has(ref)) &&
      slots.every((ref) => shown.has(ref)) &&
      (focus === null || (slots.includes(focus) && !skippedRefs.has(focus))) &&
      (backThrough === null || backThrough === batch.at(-1))
    );
  });

// Older continuations cannot distinguish an automatic offer from a numbered list.
const version = 2;
const payloadSchema = z.strictObject({ v: z.literal(version), state: stateSchema });

function guideKey({ key, owner, client, consent, date, zone }: GuideBinding) {
  // Reject malformed hex before Buffer.from can silently truncate it.
  if (key.length !== 64 || !/^[a-f0-9]+$/i.test(key)) return null;
  return previewKey(key, ["sales-guide-v1", owner, client, consent, date, zone]);
}

/** A null continuation asks the caller to restart explicitly. */
export function sealGuide(binding: GuideBinding, state: GuideState): string | null {
  try {
    const key = guideKey(binding);
    const payload = payloadSchema.safeParse({ v: version, state });
    if (!key || !payload.success) return null;
    const token = sealPreview(key, payload.data);
    return token.length <= maxContinuationLength ? token : null;
  } catch {
    return null;
  }
}

export function openGuide(binding: GuideBinding, token: string): GuideState | null {
  if (!token || token.length > maxContinuationLength || !/^[\w-]+$/.test(token)) return null;
  try {
    // The preview decoder accepts alternate base64 representations. Require a canonical token.
    if (Buffer.from(token, "base64url").toString("base64url") !== token) return null;
    const key = guideKey(binding);
    if (!key) return null;
    const payload = payloadSchema.safeParse(openPreview(key, token));
    return payload.success ? payload.data.state : null;
  } catch {
    return null;
  }
}
