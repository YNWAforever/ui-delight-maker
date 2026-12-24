import { createFileRoute, Outlet } from "@tanstack/react-router";

import { SalesProjectList } from "@/components/sales/sales-project-list";
import { useIsExactPath } from "@/lib/routing-utils";

export const Route = createFileRoute("/sales-projects")({
  head: () => ({ meta: [{ title: "Sales projects · FIMMICK ClientOps" }] }),
  component: SalesProjectsRoute,
});

function SalesProjectsRoute() {
  const isIndex = useIsExactPath("/sales-projects");
  const { profile } = Route.useRouteContext();
  if (!isIndex) return <Outlet />;
  if (!profile) return <p role="alert">Sign in to view your sales projects.</p>;
  return <SalesProjectList key={profile.id} actorId={profile.id} />;
}
