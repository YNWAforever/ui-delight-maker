import { useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  ArrowUpRight,
  BriefcaseBusiness,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  FileCheck2,
  FilePenLine,
  FileText,
  PanelRight,
  Plus,
} from "lucide-react";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { formatCount, formatDateOnly } from "@/lib/format";
import { formatCommercialMoney, formatCurrencyTotals } from "@/lib/money";
import { QUOTE_BUSINESS_UNIT_NAMES } from "@/lib/quote-business-units";
import {
  workPageSize,
  workKinds,
  type WorkKind,
  type WorkOverviewData,
  type WorkRecord,
  type WorkFilters,
} from "@/lib/work-overview";
import "./work-overview.css";

const kinds = {
  approval: {
    label: "Awaiting approval",
    tab: "Approvals",
    status: "Awaiting approval",
    icon: FileCheck2,
  },
  draft: { label: "Draft quotations", tab: "Drafts", status: "Draft", icon: FilePenLine },
  job: {
    label: "Jobs to invoice this week",
    tab: "Jobs",
    status: "Invoice planned",
    icon: BriefcaseBusiness,
  },
} as const;
const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const shortDate = (day: string) => formatDateOnly(day).slice(0, 6);
const number = (r: WorkRecord) =>
  r.number || (r.kind === "job" ? "Unnumbered job" : "Unnumbered quotation");
function RecordDetails({ r }: { r: WorkRecord }) {
  const job = r.kind === "job";
  return (
    <article className="wo-card wo-record">
      <header>
        <small>{job ? "Job sheet" : "Quotation"}</small>
        <h2>{number(r)}</h2>
      </header>
      <div className="wo-record-body">
        <span className={`wo-pill ${r.kind}`}>{kinds[r.kind].status}</span>
        {r.company && <h3>{r.company}</h3>}
        <div className="wo-value">
          <small>{job ? "Job value" : "Quotation value"}</small>
          <strong>{r.amount === null ? "—" : formatCommercialMoney(r.amount, r.currency)}</strong>
        </div>
        <dl>
          {r.code && (
            <>
              <dt>Client code</dt>
              <dd>{r.code}</dd>
            </>
          )}
          {!job && (
            <>
              <dt>Business unit</dt>
              <dd>
                {r.unit
                  ? QUOTE_BUSINESS_UNIT_NAMES[r.unit].replace("Fimmick", "FIMMICK")
                  : "Unassigned"}
              </dd>
            </>
          )}
          <dt>{job ? "Target invoice date" : "Valid until"}</dt>
          <dd>{formatDateOnly(r.day)}</dd>
        </dl>
        {!job && (
          <details className="wo-terms">
            <summary>Terms &amp; conditions</summary>
            {r.template && <strong>{r.template}</strong>}
            <p>{r.terms?.trim() || "No terms saved on this quotation."}</p>
          </details>
        )}
        {job ? (
          <Link className="wo-primary" to="/job-sheets/$id" params={{ id: r.id }}>
            Open job sheet <ArrowRight />
          </Link>
        ) : (
          <Link className="wo-primary" to="/quotes/$id" params={{ id: r.id }}>
            {r.kind === "approval" ? "Review quotation" : "Open draft"} <ArrowRight />
          </Link>
        )}
        {!job && (
          <small className="wo-confidential">
            Confidential / <span lang="zh-Hant">機密</span>
          </small>
        )}
      </div>
    </article>
  );
}

export function WorkOverview({
  data,
  kind,
  weekday,
  onFilter,
}: {
  data: WorkOverviewData;
  kind?: WorkKind;
  weekday?: number;
  onFilter: (filters: WorkFilters) => void;
}) {
  const [selected, setSelected] = useState<string>();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const current = data.records.find((r) => `${r.kind}:${r.id}` === selected) ?? data.records[0];
  const available = workKinds.filter((k) => (k === "job" ? data.access.jobs : data.access.quotes));
  const peak = Math.max(1, ...data.week.flatMap((d) => [d.quotes, d.jobs]));
  const last = Math.ceil(data.total / workPageSize);
  const chooseFilter = (next: WorkFilters) => {
    setSelected(undefined);
    setOpen(false);
    onFilter(next);
  };
  return (
    <div className="work-overview">
      <header className="wo-heading">
        <div>
          <h1>Work overview</h1>
          <p>
            <CalendarDays />
            {formatDateOnly(data.today)}
          </p>
        </div>
        {data.access.create && data.access.quotes && (
          <Link className="wo-primary" to="/quotes/new">
            <Plus /> New quotation
          </Link>
        )}
      </header>
      {available.length > 0 && (
        <div className="wo-layout">
          <div className="wo-main">
            <section className="wo-metrics" aria-label="Work summary">
              {available.map((k) => {
                const meta = kinds[k],
                  Icon = meta.icon;
                return (
                  <button
                    className={`wo-card wo-metric ${k}`}
                    key={k}
                    aria-pressed={kind === k}
                    onClick={() => chooseFilter({ kind: kind === k ? undefined : k })}
                  >
                    <span className="wo-metric-icons">
                      <i>
                        <Icon />
                      </i>
                      <ArrowUpRight />
                    </span>
                    <b>{meta.label}</b>
                    <strong>{formatCount(data.counts[k])}</strong>
                    {k === "approval" && data.amounts.length > 0 && (
                      <small>{formatCurrencyTotals(data.amounts)}</small>
                    )}
                  </button>
                );
              })}
            </section>
            <section className="wo-card wo-queue">
              <div className="wo-card-heading">
                <h2>
                  Needs attention <span>{formatCount(data.total)}</span>
                </h2>
                {weekday !== undefined && (
                  <button onClick={() => chooseFilter({ kind })}>
                    Clear {weekdays[weekday]} filter
                  </button>
                )}
              </div>
              <div className="wo-tabs" aria-label="Work filters">
                <button aria-pressed={!kind} onClick={() => chooseFilter({ weekday })}>
                  All work
                </button>
                {available.map((k) => (
                  <button
                    key={k}
                    aria-pressed={kind === k}
                    onClick={() => chooseFilter({ kind: k, weekday })}
                  >
                    {kinds[k].tab}
                  </button>
                ))}
              </div>
              <div className="wo-labels" aria-hidden="true">
                <span>Work item</span>
                <span>Status</span>
                <span>Key date</span>
              </div>
              {data.records.map((r) => {
                const id = `${r.kind}:${r.id}`,
                  Icon = kinds[r.kind].icon;
                const date = r.day === data.today ? "Today" : r.day ? shortDate(r.day) : "—";
                return (
                  <button
                    key={id}
                    className="wo-row"
                    aria-pressed={current === r}
                    onClick={(e) => {
                      trigger.current = e.currentTarget;
                      setSelected(id);
                      setOpen(window.matchMedia("(max-width: 1099px)").matches);
                    }}
                  >
                    <span className="wo-name">
                      <i>
                        <Icon />
                      </i>
                      <span>
                        <strong>{r.company || number(r)}</strong>
                        <small>
                          {r.company ? number(r) : r.kind === "job" ? "Job sheet" : "Quotation"}
                          <span className="wo-mobile-date"> · {date}</span>
                        </small>
                      </span>
                    </span>
                    <span className={`wo-pill ${r.kind}`}>{kinds[r.kind].status}</span>
                    <span className="wo-date">{date}</span>
                  </button>
                );
              })}
              {!data.records.length && (
                <p className="wo-empty">
                  {kind || weekday !== undefined
                    ? "No records match these filters."
                    : "No quotations or scheduled invoices need attention."}
                </p>
              )}
              <footer>
                <small>
                  {data.total
                    ? `Showing ${(data.page - 1) * workPageSize + 1}–${Math.min(data.page * workPageSize, data.total)} of ${formatCount(data.total)}`
                    : "0 records"}
                </small>
                <div>
                  <button
                    aria-label="Previous records"
                    disabled={data.page <= 1}
                    onClick={() => chooseFilter({ kind, weekday, page: data.page - 1 })}
                  >
                    <ChevronLeft />
                  </button>
                  <button
                    aria-label="Next records"
                    disabled={data.page >= last}
                    onClick={() => chooseFilter({ kind, weekday, page: data.page + 1 })}
                  >
                    <ChevronRight />
                  </button>
                </div>
              </footer>
            </section>
            <section className="wo-card wo-chart">
              <div className="wo-card-heading">
                <h2>Weekly workload</h2>
                <small>
                  {shortDate(data.monday)} – {shortDate(data.week[6].day)}
                </small>
              </div>
              <div className="wo-legend">
                {data.access.quotes && <span>Quotation expiries</span>}
                {data.access.jobs && <span className="jobs">Job invoice targets</span>}
              </div>
              <div className="wo-plot">
                {data.week.map((d, i) => (
                  <button
                    key={d.day}
                    aria-label={`${weekdays[i]} ${shortDate(d.day)}, ${d.quotes} quotations, ${d.jobs} jobs`}
                    aria-pressed={weekday === i}
                    onClick={() => chooseFilter({ weekday: weekday === i ? undefined : i })}
                  >
                    <span className="wo-bars">
                      {(
                        [
                          ["quotes", data.access.quotes],
                          ["jobs", data.access.jobs],
                        ] as const
                      ).map(
                        ([series, allowed]) =>
                          allowed &&
                          d[series] > 0 && (
                            <i
                              key={series}
                              className={series}
                              style={{ height: `${(d[series] / peak) * 75}%` }}
                            >
                              <b>{d[series]}</b>
                            </i>
                          ),
                      )}
                    </span>
                    <small>{weekdays[i]}</small>
                  </button>
                ))}
              </div>
            </section>
          </div>
          <aside className="wo-detail">
            <div className="wo-detail-label">
              <PanelRight /> Record details
            </div>
            {current ? (
              <RecordDetails key={`${current.kind}:${current.id}`} r={current} />
            ) : (
              <p className="wo-card wo-empty">No record selected.</p>
            )}
          </aside>
        </div>
      )}
      <nav className="wo-links" aria-label="Workspaces">
        {data.access.quotes && <Link to="/quotes">Quotes</Link>}
        {data.access.jobs && <Link to="/job-sheets">All job sheets</Link>}
        {data.access.tasks && <Link to="/tasks">Tasks</Link>}
        {data.access.approvals && <Link to="/approvals">Approvals</Link>}
        {data.access.leads ? (
          <Link to="/revenue-desk">Revenue Desk</Link>
        ) : data.access.jobs ? (
          <Link to="/revenue-desk">Today</Link>
        ) : null}
      </nav>
      {current && (
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent
            className="work-overview wo-sheet"
            aria-describedby={undefined}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              trigger.current?.focus();
            }}
          >
            <SheetTitle className="wo-detail-label">
              <FileText />
              Record details
            </SheetTitle>
            <RecordDetails r={current} />
          </SheetContent>
        </Sheet>
      )}
    </div>
  );
}
