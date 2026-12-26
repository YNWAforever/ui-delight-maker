import { useId, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";

import { WorkspaceHeader } from "@/components/sales/workspace-header";
import { Button } from "@/components/ui/button";
import { formatCurrencyAmount, formatDateOnly } from "@/lib/format";
import type { SalesAction, SalesActionPage } from "@/lib/sales-actions";
import { SALES_CALL_OUTCOME_LABELS, SALES_CALL_OUTCOMES } from "@/lib/sales-call-log";
import {
  confirmOwnedSalesCall,
  prepareSalesCallLog,
  salesActionCentre,
} from "@/server-functions/native-ops";

type CallDraft = { item?: SalesAction; occurredAt: string; due: string };
type PreparedCall = Awaited<ReturnType<typeof prepareSalesCallLog>>;

const localInputValue = (date: Date) => {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};
const localDateValue = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

function ActionRow({
  item,
  onLogCall,
}: {
  item: SalesAction;
  onLogCall?: (item: SalesAction) => void;
}) {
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
            {item.last_contact && (
              <div className="flex flex-wrap gap-x-2">
                <dt className="text-muted-foreground">Last contact</dt>
                <dd>
                  <time dateTime={item.last_contact}>{formatDateOnly(item.last_contact)}</time>
                </dd>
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
        {item.call_log_target && onLogCall && (
          <Button type="button" variant="outline" size="sm" onClick={() => onLogCall(item)}>
            Log call
          </Button>
        )}
        {item.engagement_id && item.group === "my_actions" && onLogCall && (
          <CallConfirm engagementId={item.engagement_id} />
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

function CallConfirm({ engagementId }: { engagementId: string }) {
  const [note, setNote] = useState("");
  const [nextDate, setNextDate] = useState("");
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const request = useRef<{ fingerprint: string; key: string } | null>(null);
  if (saved) return <p className="text-sm">Saved · receipt {saved}</p>;
  return (
    <form
      className="w-full space-y-2 sm:max-w-72"
      onSubmit={(event) => {
        event.preventDefault();
        if (inFlight.current) return;
        inFlight.current = true;
        setSaving(true);
        setError(null);
        const fingerprint = JSON.stringify([engagementId, note.trim(), nextDate]);
        if (request.current?.fingerprint !== fingerprint) {
          request.current = { fingerprint, key: crypto.randomUUID() };
        }
        void confirmOwnedSalesCall({
          data: { engagementId, note, nextDate, idempotencyKey: request.current.key },
        })
          .then((receipt) => setSaved(receipt.receiptId))
          .catch(() => setError("Couldn’t confirm the save. Check the note and date, then retry."))
          .finally(() => {
            inFlight.current = false;
            setSaving(false);
          });
      }}
    >
      <label className="block text-sm">
        Call note
        <input
          className="mt-1 w-full rounded-md border border-input bg-background px-2 py-1"
          value={note}
          onChange={(event) => setNote(event.target.value)}
          required
          minLength={3}
          maxLength={500}
          disabled={saving}
        />
      </label>
      <label className="block text-sm">
        Next follow-up
        <input
          className="mt-1 w-full rounded-md border border-input bg-background px-2 py-1"
          type="date"
          value={nextDate}
          onChange={(event) => setNextDate(event.target.value)}
          required
          disabled={saving}
        />
      </label>
      <Button type="submit" size="sm" disabled={saving}>
        Confirm call
      </Button>
      {error && <p className="text-sm text-destructive">{error}</p>}
    </form>
  );
}

function ActionSection({
  title,
  items,
  onLogCall,
}: {
  title: string;
  items: SalesAction[];
  onLogCall?: (item: SalesAction) => void;
}) {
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
            <ActionRow key={item.reference} item={item} onLogCall={onLogCall} />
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
  const [callDraft, setCallDraft] = useState<CallDraft | null>(null);
  const [prepared, setPrepared] = useState<PreparedCall | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [prepareError, setPrepareError] = useState<string | null>(null);
  const result = useQuery({
    queryKey: ["sales-action-centre", actorId, page],
    queryFn: () => salesActionCentre({ data: { view: "actions", page } }),
    retry: false,
    gcTime: 0,
    staleTime: 0,
  });
  const data = result.isError ? undefined : result.data;
  const myActions = data?.items.filter((item) => item.group === "my_actions") ?? [];
  const showPriorities = data?.call_logging && data.page === 1 && !data.partial;
  const openCall = (item?: SalesAction) => {
    setCallDraft({
      ...(item ? { item } : {}),
      occurredAt: localInputValue(new Date()),
      due: localDateValue(new Date(Date.now() + 86_400_000)),
    });
    setPrepared(null);
    setPrepareError(null);
  };
  const prepareCall = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!callDraft) return;
    const form = new FormData(event.currentTarget);
    const occurred = new Date(String(form.get("occurred_at") ?? ""));
    if (Number.isNaN(occurred.getTime())) {
      setPrepareError("Enter the call time.");
      return;
    }
    setPreparing(true);
    setPrepareError(null);
    try {
      setPrepared(
        await prepareSalesCallLog({
          data: {
            ...(callDraft.item ? { action_reference: callDraft.item.reference } : {}),
            outcome: String(form.get("outcome")) as (typeof SALES_CALL_OUTCOMES)[number],
            occurred_at: occurred.toISOString(),
            summary: String(form.get("summary") ?? ""),
            next_task_title: String(form.get("next_task_title") ?? ""),
            next_due_date: String(form.get("next_due_date") ?? ""),
          },
        }),
      );
    } catch {
      setPrepared(null);
      setPrepareError(
        "Could not prepare this call. Check the facts, your Sales access and that the work is still yours.",
      );
    } finally {
      setPreparing(false);
    }
  };
  return (
    <>
      <WorkspaceHeader
        context="Sales"
        title="Sales action centre"
        status={data && <CheckedAt data={data} />}
        primaryAction={
          data?.call_logging && (
            <Button size="sm" onClick={() => openCall()}>
              Log call
            </Button>
          )
        }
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
            {callDraft && (
              <section
                aria-label="Log call and next task"
                className="rounded-xl border border-border bg-card p-4"
              >
                <h2 className="font-semibold">
                  {prepared ? "Review before saving" : "Log call and next task"}
                </h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  {callDraft.item
                    ? `About ${callDraft.item.title}.`
                    : "General note: no existing engagement contact time is changed."}
                </p>
                {prepared ? (
                  <div role="status" className="mt-4 space-y-3 text-sm">
                    <p>
                      Prepared for {prepared.preview.target_label}. Confirm in the signed-in review
                      to save one call and one task. Nothing is saved or sent yet.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button asChild size="sm">
                        <a href={prepared.review_url}>Review and confirm call</a>
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => openCall(callDraft.item)}
                      >
                        Edit facts
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setCallDraft(null);
                          setPrepared(null);
                        }}
                      >
                        Close
                      </Button>
                    </div>
                  </div>
                ) : (
                  <form className="mt-3 grid gap-3 text-sm sm:grid-cols-2" onSubmit={prepareCall}>
                    <label>
                      Call outcome
                      <select
                        name="outcome"
                        className="mt-1 block w-full rounded-md border border-input bg-background p-2"
                        defaultValue="connected"
                      >
                        {SALES_CALL_OUTCOMES.map((outcome) => (
                          <option key={outcome} value={outcome}>
                            {SALES_CALL_OUTCOME_LABELS[outcome]}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Call time
                      <input
                        name="occurred_at"
                        type="datetime-local"
                        required
                        defaultValue={callDraft.occurredAt}
                        className="mt-1 block w-full rounded-md border border-input bg-background p-2"
                      />
                    </label>
                    <label className="sm:col-span-2">
                      What happened
                      <textarea
                        name="summary"
                        required
                        maxLength={1200}
                        rows={3}
                        className="mt-1 block w-full rounded-md border border-input bg-background p-2"
                        placeholder="Factual outcome only. No message is sent."
                      />
                    </label>
                    <label>
                      Next task
                      <input
                        name="next_task_title"
                        required
                        maxLength={255}
                        defaultValue="Follow up with client"
                        className="mt-1 block w-full rounded-md border border-input bg-background p-2"
                      />
                    </label>
                    <label>
                      Follow-up due
                      <input
                        name="next_due_date"
                        type="date"
                        required
                        defaultValue={callDraft.due}
                        className="mt-1 block w-full rounded-md border border-input bg-background p-2"
                      />
                    </label>
                    {prepareError && (
                      <p role="alert" className="text-tone-danger-fg sm:col-span-2">
                        {prepareError}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-2 sm:col-span-2">
                      <Button type="submit" size="sm" disabled={preparing}>
                        {preparing ? "Preparing…" : "Prepare for confirmation"}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setCallDraft(null);
                          setPrepared(null);
                          setPrepareError(null);
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  </form>
                )}
              </section>
            )}
            {!data.items.length && !data.notice && (data.total > 0 || !data.partial) && (
              <p role="status" className="rounded-lg border border-border bg-card p-4 text-sm">
                {data.total === 0 ? "No sales actions to show." : "No sales actions on this page."}
              </p>
            )}
            <ActionSection
              title={showPriorities ? "Top priorities" : "My next actions"}
              items={showPriorities ? myActions.slice(0, 3) : myActions}
              onLogCall={data.call_logging ? openCall : undefined}
            />
            {showPriorities && (
              <ActionSection
                title="More sales actions"
                items={myActions.slice(3)}
                onLogCall={openCall}
              />
            )}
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
