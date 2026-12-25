import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Clock3, RefreshCw } from "lucide-react";

import { WorkspaceHeader } from "@/components/sales/workspace-header";
import { Button } from "@/components/ui/button";
import { formatCurrencyAmount, formatDateTime } from "@/lib/format";
import type { AssignedQuotationReview, AssignedQuotationReviewQueue } from "@/lib/sales-project";
import { quotationReviewQueue } from "@/server-functions/sales-project";

function CheckedAt({ data }: { data: AssignedQuotationReviewQueue }) {
  return (
    <p className="text-sm text-muted-foreground">
      Checked{" "}
      <time dateTime={data.as_of}>{formatDateTime(data.as_of, { timeZone: data.timezone })}</time> ·{" "}
      {data.timezone}
    </p>
  );
}

function ReviewCard({
  item,
  timezone,
  receiptId,
}: {
  item: AssignedQuotationReview;
  timezone: string;
  receiptId?: string;
}) {
  const pending = item.status === "pending_manager";
  const highlighted =
    (!!item.decision_receipt && item.decision_receipt === receiptId) ||
    (!pending && !!item.submission_receipt && item.submission_receipt === receiptId);
  const label =
    item.status === "approved"
      ? "Approved by manager"
      : item.status === "rejected"
        ? "Changes requested"
        : "Awaiting your decision";
  return (
    <li
      className={
        "space-y-3 p-4 " + (highlighted ? "bg-primary/5 ring-1 ring-inset ring-primary/30" : "")
      }
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h3 className="font-semibold break-words">
            {item.company} · {item.title}
          </h3>
          <p className="text-sm font-medium">{label}</p>
          {item.business_unit && (
            <p className="text-sm text-muted-foreground">{item.business_unit}</p>
          )}
        </div>
        <p className="font-semibold tabular-nums">
          {formatCurrencyAmount(item.total, item.currency)}
        </p>
      </div>

      <dl className="grid gap-2 text-sm sm:grid-cols-2">
        {item.submitted_at && (
          <div>
            <dt className="text-muted-foreground">Submitted</dt>
            <dd>{formatDateTime(item.submitted_at, { timeZone: timezone })}</dd>
          </div>
        )}
        <div>
          <dt className="text-muted-foreground">Submission receipt</dt>
          <dd className="break-all font-mono text-xs">
            {item.submission_receipt ?? "Not separately recorded"}
          </dd>
        </div>
        {pending && (
          <div className="sm:col-span-2">
            <dt className="text-muted-foreground">Decision</dt>
            <dd className="font-medium">No decision recorded yet.</dd>
          </div>
        )}
        {!pending && item.decision_at && (
          <div>
            <dt className="text-muted-foreground">Decision recorded</dt>
            <dd>{formatDateTime(item.decision_at, { timeZone: timezone })}</dd>
          </div>
        )}
        {!pending && item.decision_receipt && (
          <div>
            <dt className="text-muted-foreground">Decision receipt</dt>
            <dd className="break-all font-mono text-xs">{item.decision_receipt}</dd>
          </div>
        )}
        {!pending && item.notes && (
          <div className="sm:col-span-2">
            <dt className="text-muted-foreground">Manager notes</dt>
            <dd className="break-words whitespace-pre-wrap">{item.notes}</dd>
          </div>
        )}
      </dl>

      {highlighted && (
        <p role="status" className="flex items-center gap-2 text-sm font-medium text-primary">
          <CheckCircle2 className="size-4" aria-hidden />
          Verified receipt
        </p>
      )}

      {pending ? (
        item.review_url ? (
          <Button asChild>
            <a href={item.review_url}>Review and decide</a>
          </Button>
        ) : (
          <p role="alert" className="text-sm text-destructive">
            This review is unavailable in the current browser session. Refresh or sign in as the
            assigned manager.
          </p>
        )
      ) : (
        item.review_url && (
          <Button asChild variant="outline" size="sm">
            <a href={item.review_url}>View decision receipt</a>
          </Button>
        )
      )}
    </li>
  );
}

export function QuotationReviews({ actorId, receiptId }: { actorId: string; receiptId?: string }) {
  const [pendingPage, setPendingPage] = useState(1);
  const [decidedPage, setDecidedPage] = useState(1);
  const result = useQuery({
    queryKey: ["quotation-review-queue", actorId, pendingPage, decidedPage],
    queryFn: () => quotationReviewQueue({ data: { pendingPage, decidedPage } }),
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    refetchInterval: (query) => (query.state.status === "error" ? false : 10_000),
    refetchIntervalInBackground: false,
  });
  const data = result.isError ? undefined : result.data;

  return (
    <>
      <WorkspaceHeader
        context="Manager"
        title="Quotation reviews"
        description="Private quotation drafts assigned to the manager signed in to this browser."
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
      <div className="max-w-5xl space-y-5 px-4 py-5 md:px-6">
        {result.isFetching && !data && (
          <p role="status" className="text-sm text-muted-foreground">
            Loading assigned quotation reviews…
          </p>
        )}
        {result.isError && (
          <div
            role="alert"
            className="space-y-3 rounded-lg border border-border bg-card p-4 text-sm"
          >
            <p>
              Quotation reviews could not be loaded. Sign in as the assigned manager and try again.
              A failed read does not mean a decision was or was not recorded.
            </p>
            <Button variant="outline" size="sm" onClick={() => void result.refetch()}>
              Try again
            </Button>
          </div>
        )}
        {data && data.pending.length === 0 && data.decided.length === 0 && (
          <p role="status" className="rounded-lg border border-border bg-card p-4 text-sm">
            No quotation reviews are assigned to this signed-in manager account. Confirm this
            browser is signed in as the assigned manager; a decision is recorded only from that
            account’s browser.
          </p>
        )}
        {data && data.pending.length > 0 && (
          <section aria-labelledby="quotation-reviews-pending" className="space-y-2">
            <div className="flex items-center gap-2">
              <Clock3 className="size-4 text-muted-foreground" aria-hidden />
              <h2 id="quotation-reviews-pending" className="text-base font-semibold">
                Waiting for your decision
              </h2>
            </div>
            <ul className="divide-y divide-border rounded-xl border border-border bg-card">
              {data.pending.map((item) => (
                <ReviewCard
                  key={item.id}
                  item={item}
                  timezone={data.timezone}
                  receiptId={receiptId}
                />
              ))}
            </ul>
          </section>
        )}
        {data && data.decided.length > 0 && (
          <section aria-labelledby="quotation-reviews-decided" className="space-y-2">
            <h2 id="quotation-reviews-decided" className="text-base font-semibold">
              Recorded decisions
            </h2>
            <ul className="divide-y divide-border rounded-xl border border-border bg-card">
              {data.decided.map((item) => (
                <ReviewCard
                  key={item.id}
                  item={item}
                  timezone={data.timezone}
                  receiptId={receiptId}
                />
              ))}
            </ul>
          </section>
        )}
        {data && data.pending_total > data.pending_page_size && (
          <nav
            aria-label="Pending quotation review pages"
            className="flex flex-wrap items-center gap-2 text-sm"
          >
            <Button
              variant="outline"
              size="sm"
              disabled={result.isFetching || data.pending_page <= 1}
              onClick={() => setPendingPage(data.pending_page - 1)}
            >
              Previous page
            </Button>
            <span role="status" className="text-muted-foreground">
              Pending page {data.pending_page} of{" "}
              {Math.ceil(data.pending_total / data.pending_page_size)} · {data.pending_total}{" "}
              waiting
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={result.isFetching || !data.pending_has_more}
              onClick={() => setPendingPage(data.pending_page + 1)}
            >
              Next page
            </Button>
          </nav>
        )}
        {data && data.decided_total > data.decided_page_size && (
          <nav
            aria-label="Recorded quotation decision pages"
            className="flex flex-wrap items-center gap-2 text-sm"
          >
            <Button
              variant="outline"
              size="sm"
              disabled={result.isFetching || data.decided_page <= 1}
              onClick={() => setDecidedPage(data.decided_page - 1)}
            >
              Previous page
            </Button>
            <span role="status" className="text-muted-foreground">
              Decisions page {data.decided_page} of{" "}
              {Math.ceil(data.decided_total / data.decided_page_size)} · {data.decided_total}{" "}
              recorded
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={result.isFetching || !data.decided_has_more}
              onClick={() => setDecidedPage(data.decided_page + 1)}
            >
              Next page
            </Button>
          </nav>
        )}
      </div>
    </>
  );
}
