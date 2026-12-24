import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";

import { WorkspaceHeader } from "@/components/sales/workspace-header";
import { Button } from "@/components/ui/button";
import { formatCurrencyAmount, formatDateOnly } from "@/lib/format";
import type { SalesAction, SalesActionPage } from "@/lib/sales-actions";
import { salesActionCentre } from "@/server-functions/native-ops";

function ActionRow({ item }: { item: SalesAction }) {
  const handoffRecipient = useId();
  const { link } = item;
  const salesLink = item.group === "my_actions" && link?.audience === "you" ? link : null;
  const handoff = link && link.audience !== "you" ? link : null;
  return (
    <li className="py-4 pr-4 pl-1 marker:text-sm marker:font-medium marker:text-muted-foreground sm:pr-6">
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:justify-between sm:gap-6">
        <div className="min-w-0 space-y-2">
          <h3 className="break-words font-semibold">{item.title}</h3>
          <p className="break-words text-sm">{item.reason}</p>
          <dl className="space-y-1 text-sm">
            <div className="flex flex-wrap gap-x-2">
              <dt className="font-medium">Next step</dt>
              <dd className="min-w-0 break-words text-muted-foreground">{item.next}</dd>
            </div>
            <div className="flex flex-wrap gap-x-2">
              <dt className="font-medium">Why now</dt>
              <dd className="min-w-0 break-words text-muted-foreground">{item.why_now}</dd>
            </div>
          </dl>
          <dl className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
            <div className="flex flex-wrap gap-x-2">
              <dt className="text-muted-foreground">Owner</dt>
              <dd className="break-words">{item.owner}</dd>
            </div>
            <div className="flex flex-wrap gap-x-2">
              <dt className="text-muted-foreground">
                {item.due ? (item.group === "my_actions" ? "Due" : "Expected") : "Age"}
              </dt>
              <dd>
                {item.due ? (
                  <time dateTime={item.due}>{formatDateOnly(item.due)}</time>
                ) : (
                  `${item.age_days} ${item.age_days === 1 ? "day" : "days"}`
                )}
              </dd>
            </div>
            {item.amount && (
              <div className="flex flex-wrap gap-x-2 tabular-nums">
                <dt className="text-muted-foreground">Value</dt>
                <dd>{formatCurrencyAmount(item.amount.value, item.amount.currency)}</dd>
              </div>
            )}
          </dl>
          {item.project_url && (
            <p className="text-sm">
              <a
                href={item.project_url}
                className="font-medium text-primary underline underline-offset-4"
              >
                Open project
              </a>
            </p>
          )}
        </div>
        {salesLink && (
          <Button
            asChild
            size="sm"
            className="h-auto min-h-8 max-w-full whitespace-normal sm:max-w-56"
          >
            <a href={salesLink.url}>{salesLink.label}</a>
          </Button>
        )}
        {handoff && (
          <div className="max-w-full space-y-1 text-sm sm:max-w-56 sm:text-right">
            <p id={handoffRecipient} className="text-muted-foreground">
              {handoff.audience === "manager"
                ? "Handoff for the assigned manager"
                : "Handoff for Accounting"}
            </p>
            <a
              className="break-words font-medium text-primary underline underline-offset-4"
              href={handoff.url}
              aria-describedby={handoffRecipient}
            >
              {handoff.label}
            </a>
          </div>
        )}
      </div>
    </li>
  );
}

function ActionSection({ title, items }: { title: string; items: SalesAction[] }) {
  const id = useId();
  if (!items.length) return null;
  return (
    <section aria-labelledby={id} className="space-y-2">
      <h2 id={id} className="text-base font-semibold">
        {title}
      </h2>
      <div className="rounded-xl border border-border bg-card">
        <ol className="ml-9 list-decimal divide-y divide-border sm:ml-11">
          {items.map((item) => (
            <ActionRow key={item.reference} item={item} />
          ))}
        </ol>
      </div>
    </section>
  );
}

function CheckedAt({ data }: { data: SalesActionPage }) {
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: data.timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(data.as_of));
  return (
    <p className="text-sm text-muted-foreground">
      Checked{" "}
      <time dateTime={data.as_of}>
        {formatDateOnly(data.local_date)}, {time}
      </time>{" "}
      · {data.timezone}
    </p>
  );
}

export function SalesActionCentre({ actorId }: { actorId: string }) {
  const [page, setPage] = useState(1);
  const result = useQuery({
    queryKey: ["sales-action-centre", actorId, page],
    queryFn: () => salesActionCentre({ data: { view: "actions", page } }),
    retry: false,
    gcTime: 0,
    staleTime: 0,
  });
  const data = result.isError ? undefined : result.data;
  return (
    <>
      <WorkspaceHeader
        context="Sales"
        title="Sales action centre"
        status={data && <CheckedAt data={data} />}
        secondaryActions={[
          <Button asChild variant="outline" size="sm">
            <a href="/sales-projects">My projects</a>
          </Button>,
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
      <div className="max-w-6xl space-y-5 px-4 py-5 md:px-6">
        {result.isFetching && (
          <p role="status" className="text-sm text-muted-foreground">
            {data ? "Refreshing sales actions…" : "Loading sales actions…"}
          </p>
        )}
        {result.isError && (
          <p role="alert" className="rounded-lg border border-border bg-card p-4 text-sm">
            Sales actions are unavailable. Check your access or refresh to try again.
          </p>
        )}
        {data && (
          <>
            {data.partial && (
              <p
                role="alert"
                className="rounded-lg border border-warning/50 bg-warning/10 p-4 text-sm"
              >
                Sales actions are incomplete.
                {data.unavailable_sources.length > 0 &&
                  ` Unavailable sources: ${data.unavailable_sources.join(", ")}.`}
              </p>
            )}
            {data.notice && (
              <p role="status" className="text-sm">
                {data.notice}
              </p>
            )}
            {!data.items.length && !data.notice && (data.total > 0 || !data.partial) && (
              <p role="status" className="rounded-lg border border-border bg-card p-4 text-sm">
                {data.total === 0 ? "No sales actions to show." : "No sales actions on this page."}
              </p>
            )}
            <ActionSection
              title="My next actions"
              items={data.items.filter((item) => item.group === "my_actions")}
            />
            <ActionSection
              title="Waiting on others"
              items={data.items.filter((item) => item.group === "waiting_on_others")}
            />
            {(data.page > 1 || data.next_page !== null) && (
              <nav aria-label="Sales action pages" className="flex flex-wrap items-center gap-2">
                <span className="mr-2 text-sm text-muted-foreground">Page {data.page}</span>
                {data.page > 1 && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={result.isFetching}
                    onClick={() => setPage(data.page - 1)}
                  >
                    Previous
                  </Button>
                )}
                {data.next_page !== null && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={result.isFetching}
                    onClick={() => setPage(data.next_page ?? data.page)}
                  >
                    Show more
                  </Button>
                )}
              </nav>
            )}
          </>
        )}
      </div>
    </>
  );
}
