import { createFileRoute } from "@tanstack/react-router";

import { SalesActionCentre } from "@/components/sales/sales-action-centre";

export const Route = createFileRoute("/sales-actions")({
  head: () => ({ meta: [{ title: "Sales action centre · FIMMICK ClientOps" }] }),
  component: SalesActionsRoute,
});

function SalesActionsRoute() {
  const { profile } = Route.useRouteContext();
  if (!profile) return <p role="alert">Sign in to view your sales actions.</p>;
  return <SalesActionCentre key={profile.id} actorId={profile.id} />;
}
