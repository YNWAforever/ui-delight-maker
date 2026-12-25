import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, RefreshCw, TriangleAlert } from "lucide-react";

import { WorkspaceHeader } from "@/components/sales/workspace-header";
import { Button } from "@/components/ui/button";
import { formatCurrencyAmount, formatDateTime } from "@/lib/format";
import { getJobSheetStatusLabel } from "@/lib/job-sheet-status";
import type { SalesProjectView } from "@/lib/sales-project";
import { renewSalesProjectReview, salesProject } from "@/server-functions/sales-project";

function CheckedAt({ data }: { data: SalesProjectView }) {
  return (
    <p className="text-sm text-muted-foreground">
      Checked{" "}
      <time dateTime={data.as_of}>{formatDateTime(data.as_of, { timeZone: data.timezone })}</time> ·{" "}
      {data.timezone}
    </p>
  );
}

function ProjectStatus({
  data,
  onRenew,
  renewing,
  renewError,
}: {
  data: SalesProjectView;
  onRenew: () => void;
  renewing: boolean;
  renewError: boolean;
}) {
  const action = data.primary_action;
  return (
    <section
      aria-labelledby="sales-project-status"
      className="rounded-xl border border-border bg-card p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-medium text-muted-foreground">Current stage</p>
          <h2 id="sales-project-status" className="text-xl font-semibold break-words">
            {data.stage_label}
          </h2>
        </div>
        {data.amount && (
          <p className="text-lg font-semibold tabular-nums">
            {formatCurrencyAmount(data.amount.value, data.amount.currency)}
          </p>
        )}
      </div>

      <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-muted-foreground">Next owner</dt>
          <dd className="font-medium break-words">{data.next_owner}</dd>
        </div>
        {data.reviewer && (
          <div>
            <dt className="text-muted-foreground">Reviewer</dt>
            <dd className="font-medium break-words">{data.reviewer}</dd>
          </div>
        )}
        {data.official_quote && (
          <div>
            <dt className="text-muted-foreground">Official quotation</dt>
            <dd className="font-medium break-words">
              {data.official_quote.number}
              {data.official_quote.issued_version !== null &&
                ` · Issued version ${data.official_quote.issued_version}`}
            </dd>
          </div>
        )}
        {data.job_sheet && (
          <div>
            <dt className="text-muted-foreground">Job sheet</dt>
            <dd className="font-medium break-words">
              {data.job_sheet.number} · {getJobSheetStatusLabel(data.job_sheet.status)}
            </dd>
          </div>
        )}
        <div className="sm:col-span-2">
          <dt className="text-muted-foreground">Next step</dt>
          <dd className="break-words">{data.next_step}</dd>
        </div>
        {data.manager_notes && (
          <div className="sm:col-span-2">
            <dt className="text-muted-foreground">Manager notes</dt>
            <dd className="break-words whitespace-pre-wrap">{data.manager_notes}</dd>
          </div>
        )}
      </dl>

      {data.attention && (
        <p
          role="alert"
          className="mt-4 flex gap-2 rounded-lg border border-warning/50 bg-warning/10 p-3 text-sm"
        >
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          This step needs attention before it can continue.
        </p>
      )}
      {data.stage === "pending_manager" && data.waiting && !data.attention && (
        <p
          role="status"
          className="mt-4 rounded-lg border border-border bg-background p-3 text-sm text-muted-foreground"
        >
          This page checks automatically for the manager’s recorded decision while it is open.
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-3">
        {action?.kind === "open_review" && (
          <Button asChild>
            <a href={action.url}>{action.label}</a>
          </Button>
        )}
        {action?.kind === "navigate" && (
          <>
            <Button asChild>
              <a
                href={action.url}
                aria-describedby={
                  action.audience === "accounting"
                    ? "sales-project-accounting-link-note"
                    : undefined
                }
              >
                {action.label}
              </a>
            </Button>
            {action.audience === "accounting" && (
              <p id="sales-project-accounting-link-note" className="text-sm text-muted-foreground">
                For Accounting. Open with a separate Accounting sign-in.
              </p>
            )}
          </>
        )}
        {action?.kind === "refresh_review" && (
          <Button disabled={renewing} onClick={onRenew}>
            {renewing ? "Preparing fresh review…" : action.label}
          </Button>
        )}
        {renewError && (
          <p role="alert" className="text-sm text-destructive">
            Could not prepare a fresh review. Refresh to check the current quotation, or ask Sasha
            to prepare a new one.
          </p>
        )}
      </div>
    </section>
  );
}

function ProjectBrief({ data }: { data: SalesProjectView }) {
  const fields: Array<[string, string]> = [
    ["Objective", data.brief.objective],
    ["Deliverables", data.brief.deliverables],
    ["Timeline", data.brief.timeline],
    ["Budget", data.brief.budget],
    ["KPIs", data.brief.kpis],
    ["Next step", data.brief.next_step],
  ];
  return (
    <section aria-labelledby="sales-project-brief" className="space-y-2">
      <h2 id="sales-project-brief" className="text-base font-semibold">
        Campaign brief
      </h2>
      <dl className="grid gap-3 rounded-xl border border-border bg-card p-4 text-sm sm:grid-cols-2">
        {fields.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="break-words whitespace-pre-wrap">{value || "—"}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function ProjectTimeline({ data, receiptId }: { data: SalesProjectView; receiptId?: string }) {
  return (
    <section aria-labelledby="sales-project-timeline" className="space-y-2">
      <h2 id="sales-project-timeline" className="text-base font-semibold">
        Recorded activity
      </h2>
      <ol className="divide-y divide-border rounded-xl border border-border bg-card">
        {data.timeline.map((event) => {
          const highlighted = !!event.receipt && event.receipt === receiptId;
          return (
            <li
              key={event.id}
              aria-current={highlighted ? "true" : undefined}
              className={
                "space-y-1 p-4 " +
                (highlighted ? "bg-primary/5 ring-1 ring-inset ring-primary/30" : "")
              }
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <h3 className="font-medium break-words">{event.label}</h3>
                <time dateTime={event.at} className="text-xs text-muted-foreground">
                  {formatDateTime(event.at, { timeZone: data.timezone })}
                </time>
              </div>
              {event.receipt && (
                <p className="text-sm text-muted-foreground">
                  Receipt <code className="break-all text-foreground">{event.receipt}</code>
                  {highlighted && (
                    <span className="ml-2 inline-flex items-center gap-1 font-medium text-primary">
                      <CheckCircle2 className="size-3.5" aria-hidden />
                      Verified
                    </span>
                  )}
                </p>
              )}
              {event.detail && (
                <p className="text-sm break-words whitespace-pre-wrap text-muted-foreground">
                  {event.detail}
                </p>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function SalesProject({
  actorId,
  projectId,
  receiptId,
}: {
  actorId: string;
  projectId: string;
  receiptId?: string;
}) {
  const [renewing, setRenewing] = useState(false);
  const [renewError, setRenewError] = useState(false);
  const result = useQuery({
    queryKey: ["sales-project", actorId, projectId],
    queryFn: () => salesProject({ data: { id: projectId } }),
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    refetchInterval: (query) =>
      query.state.status !== "error" &&
      query.state.data?.stage === "pending_manager" &&
      query.state.data.waiting
        ? 6_000
        : false,
    refetchIntervalInBackground: false,
  });
  const data = result.isError ? undefined : result.data;

  async function renew() {
    if (renewing || !data) return;
    setRenewing(true);
    setRenewError(false);
    try {
      const fresh = await renewSalesProjectReview({ data: { id: data.project.id } });
      window.location.assign(fresh.review_url);
    } catch {
      setRenewing(false);
      setRenewError(true);
    }
  }

  return (
    <>
      <WorkspaceHeader
        context="Sales"
        title={data ? data.project.company + " · " + data.project.title : "Sales project"}
        description="Follow the quotation, manager decision, and Accounting handoff here."
        backHref={{ to: "/sales-projects", label: "All sales projects" }}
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
          <Button asChild variant="outline" size="sm">
            <Link to="/sales-actions">Sales action centre</Link>
          </Button>,
        ]}
      />
      <div className="max-w-5xl space-y-5 px-4 py-5 md:px-6">
        {result.isFetching && !data && (
          <p role="status" className="text-sm text-muted-foreground">
            Loading sales project…
          </p>
        )}
        {result.isError && (
          <div
            role="alert"
            className="space-y-3 rounded-lg border border-border bg-card p-4 text-sm"
          >
            <p>This sales project is unavailable. Check your access or refresh to try again.</p>
            <Button variant="outline" size="sm" onClick={() => void result.refetch()}>
              Try again
            </Button>
          </div>
        )}
        {data && (
          <>
            <ProjectStatus
              data={data}
              onRenew={() => void renew()}
              renewing={renewing}
              renewError={renewError}
            />
            {data.last_receipt && (
              <section
                aria-labelledby="sales-project-receipt"
                className={
                  "rounded-xl border p-4 text-sm " +
                  (data.last_receipt.receipt === receiptId
                    ? "border-primary/40 bg-primary/5"
                    : "border-border bg-card")
                }
              >
                <h2 id="sales-project-receipt" className="font-semibold">
                  Last verified receipt
                </h2>
                <p className="mt-1 text-muted-foreground">{data.last_receipt.label}</p>
                <p className="mt-1 break-all font-mono text-xs">{data.last_receipt.receipt}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Recorded {formatDateTime(data.last_receipt.at, { timeZone: data.timezone })}
                </p>
              </section>
            )}
            <ProjectBrief data={data} />
            <ProjectTimeline data={data} receiptId={receiptId} />
          </>
        )}
      </div>
    </>
  );
}
