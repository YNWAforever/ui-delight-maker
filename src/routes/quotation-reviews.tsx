import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { QuotationReviews } from "@/components/sales/quotation-reviews";

const searchSchema = z.object({ receipt: z.uuid().optional() });

export const Route = createFileRoute("/quotation-reviews")({
  validateSearch: (search): { receipt?: string } => {
    const parsed = searchSchema.safeParse(search);
    return parsed.success ? parsed.data : {};
  },
  head: () => ({ meta: [{ title: "Quotation reviews · FIMMICK ClientOps" }] }),
  component: QuotationReviewsRoute,
});

function QuotationReviewsRoute() {
  const { receipt } = Route.useSearch();
  const { profile } = Route.useRouteContext();
  if (!profile)
    return <p role="alert">Sign in as the assigned manager to view quotation reviews.</p>;
  return <QuotationReviews key={profile.id} actorId={profile.id} receiptId={receipt} />;
}
