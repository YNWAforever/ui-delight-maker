import { reviewClosure, type ReviewKind } from "@/server/commands/review-guard.server";
import { reviewPage } from "./browser-review-html.server";

const closed = {
  expired: [
    "Review expired",
    "The time to confirm this review has passed. Nothing was saved from it. If Sasha sent a newer link, open that first. Otherwise ask for a fresh review.",
  ],
  cancelled: [
    "Review cancelled",
    "This review was cancelled. Nothing was saved from it. Ask Sasha for a fresh review if you still need it.",
  ],
  replaced: [
    "Review replaced",
    "This review was replaced. Nothing was saved from it. Open the latest link from Sasha, or ask for a fresh review.",
  ],
} as const;

// Only a request that already proved the owner's session passes a viewer.
// Every other visitor, and any failed lookup, keeps the page's neutral answer.
export async function closedReviewPage(
  viewer: { owner: string; id: string } | undefined,
  kind: ReviewKind,
  neutral: Response,
  label?: string,
) {
  if (!viewer) return neutral;
  const state = await reviewClosure(viewer.owner, viewer.id, kind).catch(() => null);
  if (!state) return neutral;
  const [title, message] = closed[state];
  return reviewPage(410, title, `<p>${message}</p>`, label);
}
