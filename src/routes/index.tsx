import { createFileRoute, redirect } from "@tanstack/react-router";
import { WorkOverview } from "@/components/dashboard/work-overview";
import { revenueDeskSearchSchema } from "@/lib/admin-ux-search";
import { crmQueryKeys } from "@/lib/query-keys";
import { routeQueryOptions } from "@/lib/route-query";
import { workFiltersSchema } from "@/lib/work-overview";
import { getWorkOverview } from "@/server-functions/work-overview";

export const Route = createFileRoute("/")({
  validateSearch: revenueDeskSearchSchema.extend(workFiltersSchema.shape),
  beforeLoad: ({ search }) => {
    if (search.lead || search.q || search.owner || search.source || search.ai || search.urgency) {
      throw redirect({ to: "/revenue-desk", search, replace: true });
    }
  },
  loaderDeps: ({ search: { kind, weekday, page } }) => ({ kind, weekday, page }),
  loader: ({ context, deps }) =>
    context.queryClient.fetchQuery(
      routeQueryOptions({
        queryKey: crmQueryKeys.workOverview(deps),
        queryFn: () => getWorkOverview({ data: deps }),
        staleTime: 0,
      }),
    ),
  head: () => ({ meta: [{ title: "Work overview · FIMMICK ClientOps" }] }),
  component: OverviewPage,
});

function OverviewPage() {
  const data = Route.useLoaderData();
  const { kind, weekday } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <WorkOverview
      data={data}
      kind={kind}
      weekday={weekday}
      onFilter={(search) => void navigate({ search })}
    />
  );
}
