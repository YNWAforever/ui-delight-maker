import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";

import { WorkspaceHeader } from "@/components/sales/workspace-header";
import { Button } from "@/components/ui/button";
import { formatCurrencyAmount, formatDateTime } from "@/lib/format";
import type { SalesProjectList as SalesProjectListRead } from "@/lib/sales-project";
import { salesProjects } from "@/server-functions/sales-project";

function CheckedAt({ data }: { data: SalesProjectListRead }) {
  return (
    <p className="text-sm text-muted-foreground">
      Checked{" "}
      <time dateTime={data.as_of}>{formatDateTime(data.as_of, { timeZone: data.timezone })}</time> ·{" "}
      {data.timezone}
    </p>
  );
}

export function SalesProjectList({ actorId }: { actorId: string }) {
  const [page, setPage] = useState(1);
  const result = useQuery({
    queryKey: ["sales-projects", actorId, page],
    queryFn: () => salesProjects({ data: { page } }),
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });
  const data = result.isError ? undefined : result.data;
  return (
    <>
      <WorkspaceHeader
        context="Sales"
        title="Sales projects"
        description="Open a client project to see its saved stage, last verified receipt, next owner and available action."
        backHref={{ to: "/sales-actions", label: "Sales action centre" }}
        status={data && <CheckedAt data={data} />}
        secondaryActions={[
          <Button
            variant="outline"
            size="sm"
            aria-disabled={result.isFetching}
            onClick={() => {
              if (!result.isFetching) void result.refetch();
            }}
          >
            <RefreshCw className="size-4" aria-hidden />
            Refresh
          </Button>,
        ]}
      />
      <div className="max-w-5xl space-y-4 px-4 py-5 md:px-6">
        {result.isFetching && !data && (
          <p role="status" className="text-sm text-muted-foreground">
            Loading sales projects…
          </p>
        )}
        {result.isError && (
          <div
            role="alert"
            className="space-y-3 rounded-lg border border-border bg-card p-4 text-sm"
          >
            <p>Sales projects are unavailable. Check your access or refresh to try again.</p>
            <Button variant="outline" size="sm" onClick={() => void result.refetch()}>
              Try again
            </Button>
          </div>
        )}
        {data && data.total === 0 && (
          <p role="status" className="rounded-lg border border-border bg-card p-4 text-sm">
            No saved campaign projects yet.
          </p>
        )}
        {data && data.items.length > 0 && (
          <ul className="divide-y divide-border rounded-xl border border-border bg-card">
            {data.items.map((item) => (
              <li key={item.id} className="p-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <h2 className="font-semibold break-words">
                      <a
                        href={"/sales-projects/" + item.id}
                        className="text-primary underline-offset-4 hover:underline"
                      >
                        {item.company} · {item.title}
                      </a>
                    </h2>
                    <p className="text-sm font-medium">{item.stage_label}</p>
                    <p className="text-sm text-muted-foreground">
                      Next owner · {item.next_owner} · Updated{" "}
                      {formatDateTime(item.updated_at, { timeZone: data.timezone })}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-start gap-2 sm:items-end">
                    {item.amount && (
                      <p className="font-semibold tabular-nums">
                        {formatCurrencyAmount(item.amount.value, item.amount.currency)}
                      </p>
                    )}
                    <Button asChild size="sm" variant="outline">
                      <a href={"/sales-projects/" + item.id}>Open project</a>
                    </Button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
        {data && data.total > data.page_size && (
          <nav
            aria-label="Sales project pages"
            className="flex flex-wrap items-center gap-2 text-sm"
          >
            <Button
              variant="outline"
              size="sm"
              disabled={result.isFetching || data.page <= 1}
              onClick={() => setPage(data.page - 1)}
            >
              Previous page
            </Button>
            <span role="status" className="text-muted-foreground">
              Page {data.page} of {Math.ceil(data.total / data.page_size)} · {data.total} projects
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={result.isFetching || !data.has_more}
              onClick={() => setPage(data.page + 1)}
            >
              Next page
            </Button>
          </nav>
        )}
      </div>
    </>
  );
}
