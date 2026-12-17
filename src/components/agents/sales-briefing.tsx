import { CallbackPreview } from "./callback-preview";
import { Client360 } from "./client-360";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  CalendarDays,
  ArrowLeft,
  ArrowRight,
  CircleAlert,
  RefreshCw,
  LoaderCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
} from "@/components/ui/dialog";
import { dailySalesBriefing } from "@/server-functions/native-ops";

const groups = [
  ["my_actions", "My actions"],
  ["waiting_on_others", "Waiting on others"],
] as const;

type Props = {
  actorId: string;
  canClient360: boolean;
  canCallback?: boolean;
  canSalesActions?: boolean;
};
function BriefingBody({ actorId, canClient360, canCallback }: Props) {
  const [page, showPage] = useState(1);
  const [item, select] = useState<string | null>(null);
  const result = useQuery({
    queryKey: ["daily-sales-briefing", actorId, page, item],
    queryFn: () => dailySalesBriefing({ data: item ? { reference: item } : { page } }),
    retry: false,
    gcTime: 0,
    staleTime: 0,
  });
  if (result.isFetching)
    return (
      <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground" role="status">
        <LoaderCircle className="size-4 animate-spin" aria-hidden />
        Checking your records…
      </div>
    );
  if (!result.data || result.isError)
    return (
      <div className="space-y-3" role="alert">
        <p className="text-sm">
          Your briefing is unavailable. Refresh to check your connection and access.
        </p>
        <Button variant="outline" size="sm" onClick={() => void result.refetch()}>
          Try again
        </Button>
      </div>
    );
  const data = result.data;
  const checked = new Intl.DateTimeFormat("en-GB", {
    timeZone: data.timezone,
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(data.as_of));
  const next = data.next_page;
  function restart() {
    if (item || page !== 1) {
      select(null);
      showPage(1);
    } else void result.refetch();
  }
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          Checked {checked} · {data.timezone}
        </span>
        <Button size="sm" variant="ghost" onClick={restart}>
          <RefreshCw className="size-3.5" aria-hidden />
          Refresh
        </Button>
      </div>
      {data.partial && (
        <div
          role="status"
          className="flex gap-2 rounded-lg bg-warning/10 p-3 text-sm text-tone-warning-fg"
        >
          <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          <p>
            Partial briefing · Could not check {data.unavailable_sources.join(", ")}. Some work may
            be missing.
          </p>
        </div>
      )}
      {data.items.length === 0 && (
        <p className="py-5 text-sm text-muted-foreground">
          {data.notice ??
            (data.partial
              ? "No items returned by the available sources."
              : page > 1
                ? "No further items. Refresh for the latest order."
                : "No priorities found for today.")}
        </p>
      )}
      {groups.map(([key, title]) => {
        const rows = data.items
          .map((row, index) => ({ row, index }))
          .filter(({ row }) => row.group === key);
        if (!rows.length) return null;
        return (
          <section className="space-y-2" key={key}>
            <h3 className="text-sm font-semibold">{title}</h3>
            <ol className="divide-y rounded-xl border bg-card">
              {rows.map(({ row, index }) => (
                <li key={row.reference} className="flex items-start gap-3 px-4 py-3">
                  {!item && (
                    <span
                      className={
                        "mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums " +
                        (row.priority === 1
                          ? "bg-warning/10 text-tone-warning-fg"
                          : "bg-muted text-foreground")
                      }
                    >
                      {(page - 1) * 5 + index + 1}
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline justify-between gap-1">
                      <h4 className="break-words text-sm font-semibold">{row.label}</h4>
                      {row.due && (
                        <span className="text-xs text-muted-foreground">Due {row.due}</span>
                      )}
                    </div>
                    <p className="mt-1 text-sm font-medium">{row.reason}</p>
                    <p className="mt-1 break-words text-sm leading-relaxed text-muted-foreground">
                      {row.next}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center justify-between gap-1">
                      <span className="text-xs text-muted-foreground">
                        Next owner · {row.owner}
                      </span>
                      {row.action_url && (
                        <Button asChild variant="link" size="sm" className="h-7 px-2 text-xs">
                          <a href={row.action_url}>Open record</a>
                        </Button>
                      )}
                      {canCallback && row.kind === "consultation" && (
                        <CallbackPreview actorId={actorId} briefingReference={row.reference} />
                      )}
                      {canClient360 && row.has_client && (
                        <Client360
                          actorId={actorId}
                          briefingReference={row.reference}
                          canCallback={canCallback}
                        />
                      )}
                      {!item && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-xs text-primary"
                          aria-label={"Recheck " + row.label}
                          onClick={() => select(row.reference)}
                        >
                          Recheck
                          <ArrowRight aria-hidden className="size-3.5" />
                        </Button>
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          </section>
        );
      })}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
        {item ? (
          <Button variant="outline" size="sm" onClick={() => select(null)}>
            <ArrowLeft className="size-4" aria-hidden />
            Back to briefing
          </Button>
        ) : (
          <>
            <span className="text-xs text-muted-foreground">
              {data.items.length
                ? (page - 1) * 5 + 1 + "–" + ((page - 1) * 5 + data.items.length) + " of "
                : ""}
              {data.total} {data.total === 1 ? "priority" : "priorities"}
              {data.partial ? " found" : ""}
            </span>
            <div className="flex gap-2">
              {page > 1 && (
                <Button size="sm" variant="outline" onClick={() => showPage(page - 1)}>
                  Previous
                </Button>
              )}
              {next !== null && (
                <Button size="sm" onClick={() => showPage(next)}>
                  Show more
                  <ArrowRight className="size-4" aria-hidden />
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </>
  );
}
export function DailyBriefing({ actorId, canClient360, canCallback, canSalesActions }: Props) {
  return (
    <>
      <Dialog>
        <DialogTrigger asChild>
          <Button variant="outline" size="sm">
            <CalendarDays aria-hidden className="size-4" />
            Daily briefing
          </Button>
        </DialogTrigger>
        <DialogContent className="max-h-[90dvh] w-[calc(100%-1.5rem)] max-w-2xl gap-3 overflow-y-auto rounded-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CalendarDays className="size-5 text-primary" aria-hidden />
              Daily sales briefing
            </DialogTitle>
            <DialogDescription>Your priorities and who can move them forward.</DialogDescription>
          </DialogHeader>
          <BriefingBody
            key={actorId}
            actorId={actorId}
            canClient360={canClient360}
            canCallback={canCallback}
          />
        </DialogContent>
      </Dialog>
      {canSalesActions && (
        <Button asChild variant="outline" size="sm">
          <a href="/sales-actions">Sales action centre</a>
        </Button>
      )}
    </>
  );
}
