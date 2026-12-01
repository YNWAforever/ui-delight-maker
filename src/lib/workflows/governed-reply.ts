import { readGovernedReplyRunMarker } from "@/lib/reply-draft-review";

export function hasGovernedReplyMarker(input: unknown): boolean {
  return readGovernedReplyRunMarker(input).kind !== "legacy";
}

export const REPLY_DISPATCH_LABELS = {
  queued: "Awaiting dispatch",
  dispatching: "Delivery started · awaiting confirmation",
  accepted: "Worker accepted · awaiting callback",
  unconfirmed: "Delivery unconfirmed · check the worker execution",
  received: "Callback recorded",
  closed: "Closed by reviewer",
} as const;

export type ReplyDispatchState = keyof typeof REPLY_DISPATCH_LABELS;
