import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchDraft } from "@/hooks/use-search-draft";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, Outlet, useNavigate, useRouter } from "@tanstack/react-router";
import { Copy, FileText, Plus } from "lucide-react";
import { z } from "zod";
import { toast } from "sonner";

import {
  EmptyWorkspaceState,
  ErrorState,
  FilterToolbar,
  FilteredEmptyState,
  MetricStrip,
  ResponsiveRecordList,
  StatusBadge,
  WorkspaceHeader,
  type ColumnDef,
  type FilterOption,
} from "@/components/sales";
import { ListPagination } from "@/components/list-pagination";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { toSafeErrorMessage } from "@/lib/errors";
import { formatCount, formatCurrencyAmount, formatDate } from "@/lib/format";
import { toQuoteCommercialLineItems } from "@/lib/quote-utils";
import { crmQueryKeys } from "@/lib/query-keys";
import { routeQueryOptions } from "@/lib/route-query";
import { useIsExactPath } from "@/lib/routing-utils";
import { getStatusLabel } from "@/lib/status-labels";
import { createQuote, getQuotesPage, updateQuote } from "@/server-functions/quotes";
import type { QuoteListItem } from "@/server-functions/quotes";
import type { Quote, QuoteStatus } from "@/lib/types";
import type { QuoteListAggregate } from "@/server/repositories/quotes";

/**
 * Every lifecycle value `quotes_status_check` allows, plus the neutral choice.
 *
 * There is deliberately no "Archive" here. The constraint in
 * `neon/migrations/005_quote_lifecycle.sql` permits nine states and none of them is
 * `archived`; there is no `archived_at` column and no soft delete. The row menu used to
 * offer Archive, drop the row out of local state and toast "Quote archived" — so the user
 * watched a destructive action succeed and then watched the next loader run undo it. The
 * item is gone rather than disabled, because a control for a concept the schema does not
 * have is not a control that is temporarily unavailable.
 */
const QUOTE_STATUS_VALUES: QuoteStatus[] = [
  "draft",
  "pending_approval",
  "approved",
  "sent",
  "viewed",
  "accepted",
  "rejected",
  "expired",
  "revised",
];

const ALL_STATUSES = "all";

/** Matches `/accounts`: long enough that typing a company name is one round trip, not ten. */
const SEARCH_COMMIT_DELAY_MS = 300;

const STATUS_OPTIONS: FilterOption[] = [
  { value: ALL_STATUSES, label: "All statuses" },
  ...QUOTE_STATUS_VALUES.map((value) => ({
    value,
    label: getStatusLabel("quotes", value).label,
  })),
];

/**
 * `status` is a search param, not component state.
 *
 * It used to be a `useState` tab strip filtering `rows`, which is only the current
 * fifty-row page while `ListPagination` reported the true server total — so "Accepted"
 * could read empty while page three was full of accepted quotes. `listQuotesPage` has
 * filtered on `status` all along; the tab simply never reached it.
 */
const quoteListSearchSchema = z.object({
  page: z.coerce.number().int().min(1).default(1).catch(1),
  limit: z.coerce.number().int().min(1).max(100).default(50).catch(50),
  status: z.string().default(ALL_STATUSES).catch(ALL_STATUSES),
  q: z.string().default("").catch(""),
  account: z.uuid().optional().catch(undefined),
});

type QuoteListSearch = z.infer<typeof quoteListSearchSchema>;

/**
 * Any string parses as a status, so a hand-edited `?status=bogus` would reach the query and
 * empty the workspace while the Select showed nothing selected. Unknown values fall back to
 * the neutral choice rather than being sent on.
 */
function normalizeStatus(value: string): string {
  return QUOTE_STATUS_VALUES.includes(value as QuoteStatus) ? value : ALL_STATUSES;
}

function toPageFilters(search: QuoteListSearch) {
  const status = normalizeStatus(search.status);
  return {
    page: search.page,
    limit: search.limit,
    // "all" is a UI word, not a stored status. Sending it would filter for a value no row
    // holds and empty the workspace.
    status: status === ALL_STATUSES ? undefined : status,
    // Empty is "no search", not "match the empty string".
    search: search.q.trim() || undefined,
    ...(search.account && { account: search.account }),
  };
}

export const Route = createFileRoute("/quotes")({
  validateSearch: quoteListSearchSchema,
  loaderDeps: ({ search }) => ({ search }),
  loader: ({ context, deps: { search } }) =>
    context.queryClient.ensureQueryData(
      routeQueryOptions({
        queryKey: crmQueryKeys.quotes.list(search),
        queryFn: () => getQuotesPage({ data: toPageFilters(search) }),
      }),
    ),
  head: () => ({
    meta: [
      { title: "Quotes — Fimmick ClientOps" },
      { name: "description", content: "All quotes with status, value, and approval state." },
    ],
  }),
  errorComponent: QuotesErrorBoundary,
  component: QuotesPage,
});

/**
 * The route's own failure surface.
 *
 * Without it a loader failure fell through to the root boundary, which prints
 * `error.message` into the page body — so a Neon driver error or a capability denial was
 * shown to the user verbatim. `ErrorState` runs every string it renders through
 * `toSafeErrorMessage`, and retrying here re-runs this route's loader rather than the
 * whole router.
 */
function QuotesErrorBoundary({ error, reset }: { error: unknown; reset: () => void }) {
  const router = useRouter();

  return (
    <div className="px-4 py-10 md:px-6">
      <ErrorState
        kind="server"
        error={error}
        title="Quotes did not load"
        onRetry={() => {
          reset();
          void router.invalidate({ filter: (match) => match.routeId === "/quotes" });
        }}
      />
    </div>
  );
}

function QuotesPage() {
  const isIndexRoute = useIsExactPath("/quotes");

  if (!isIndexRoute) return <Outlet />;

  return <QuotesIndex />;
}

/**
 * Money summed per currency, never flattened into one symbol.
 *
 * The old strip ran `formatHKD` over a sum across rows whose `currency` the table itself
 * displayed per row, so a USD quote was added to an HKD total and stamped HKD. These sums
 * now come from the server and cover the whole filtered set, not the loaded page.
 */
function totalsByCurrency(aggregates: QuoteListAggregate[], statuses: QuoteStatus[]): string {
  const totals = new Map<string, number>();
  for (const entry of aggregates) {
    if (!statuses.includes(entry.status)) continue;
    totals.set(entry.currency, (totals.get(entry.currency) ?? 0) + entry.total);
  }
  if (totals.size === 0) return "—";

  return [...totals.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, amount]) => formatCurrencyAmount(amount, currency))
    .join(" · ");
}

/**
 * What a quote is attached to.
 *
 * The old Lead cell called a stub that returned `undefined` for every id, so it printed an
 * em dash above the raw `lead_id` UUID on every row, forever. The list read now joins the
 * company name, so the cell can name the record instead of dressing an id up as data.
 */
type LinkedRecord = {
  kind: "client" | "lead";
  id: string;
  label: string;
  /** False when the actor may not see this record type: render text, never a link. */
  visible: boolean;
};

function linkedRecord(quote: QuoteListItem): LinkedRecord | null {
  if (quote.client_id) {
    return {
      kind: "client",
      id: quote.client_id,
      // The name when we have it; the generic word when the actor may see the record but
      // no company name is recorded. A null name means both things, and the flag is what
      // separates them.
      label: quote.linked_company_name ?? "Client",
      visible: !quote.linked_record_restricted,
    };
  }
  if (quote.lead_id) {
    return {
      kind: "lead",
      id: quote.lead_id,
      label: quote.linked_company_name ?? "Lead",
      visible: !quote.linked_record_restricted,
    };
  }
  return null;
}

/** Quotes created through the product carry no number until one is issued. */
function quoteTitle(quote: Quote): string {
  return quote.number?.trim() || "Untitled quote";
}

function QuotesIndex() {
  const quotePage = Route.useLoaderData();
  const search = Route.useSearch();
  const status = normalizeStatus(search.status);
  const { capabilities = [] } = Route.useRouteContext();
  const canCreateQuote = capabilities.includes("quotes.create");
  const navigate = useNavigate({ from: Route.fullPath });
  const router = useRouter();
  const queryClient = useQueryClient();

  const rows = quotePage.items;
  const activeQuery = search.q;

  const [duplicatingId, setDuplicatingId] = useState<string | null>(null);
  const duplicateKeys = useRef(new Map<string, string>());
  const duplicateLock = useRef(false);

  /**
   * The search box is committed to the URL, not held locally, because `listQuotesPage`
   * matches the quote number and the visible company name in SQL — a page-local box could
   * only ever narrow the fifty rows the loader returned while `ListPagination` reported the
   * true server total. Same shape as `/accounts`: the delay keeps a keystroke from being a
   * round trip, and the sync effect keeps Back and Clear reflected in the input.
   */
  const [searchDraft, setSearchDraft] = useSearchDraft(activeQuery);
  useEffect(() => {
    const next = searchDraft.trim();
    if (next === activeQuery) return;

    const timer = setTimeout(() => {
      // Page 1, or a narrower result set lands the user on an out-of-range page that looks
      // like an empty workspace.
      void navigate({ search: (current) => ({ ...current, q: next, page: 1 }), replace: true });
    }, SEARCH_COMMIT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [searchDraft, activeQuery, navigate]);

  const metrics = useMemo(() => {
    const { aggregates } = quotePage;
    return [
      {
        id: "quotes-in-view",
        label: "Quotes in view",
        value: formatCount(quotePage.total),
        hint: status === ALL_STATUSES ? "every status" : getStatusLabel("quotes", status).label,
      },
      {
        id: "active-value",
        label: "Active value",
        value: totalsByCurrency(aggregates, ["pending_approval", "sent", "viewed"]),
        hint: "pending, sent, viewed",
      },
      {
        id: "accepted-value",
        label: "Accepted value",
        value: totalsByCurrency(aggregates, ["accepted"]),
        hint: "accepted",
      },
      {
        id: "draft-value",
        label: "Draft value",
        value: totalsByCurrency(aggregates, ["draft"]),
        hint: "not yet submitted",
      },
    ];
  }, [quotePage, status]);

  const setSearchParams = (next: Partial<QuoteListSearch>) => {
    void navigate({ search: (current) => ({ ...current, ...next }), replace: true });
  };

  const clearFilters = () => {
    setSearchDraft("");
    setSearchParams({ status: ALL_STATUSES, q: "", page: 1, account: undefined });
  };

  /**
   * Duplicate, actually writing something.
   *
   * It used to toast `Duplicated …` while nothing was persisted. No new server function is
   * needed: `createQuote` already accepts every field a copy carries and `parent_quote_id`
   * is one of `editableQuoteUpdateColumns`, so a duplicate is a create plus an update, both
   * capability-checked server side.
   *
   * The new draft receives its own quotation number from the create command.
   *
   * The parent link is reported separately because it is a second write: a user who holds
   * `quotes.create` but not `quotes.update` still gets their copy, and is told the lineage
   * is missing rather than being shown an unqualified success.
   */
  const duplicateQuote = async (source: Quote) => {
    if (duplicateLock.current || (source as Quote & { sales_brief_id?: string }).sales_brief_id)
      return;
    duplicateLock.current = true;
    setDuplicatingId(source.id);

    try {
      const idempotencyKey = duplicateKeys.current.get(source.id) ?? crypto.randomUUID();
      duplicateKeys.current.set(source.id, idempotencyKey);
      const copy = await createQuote({
        data: {
          idempotencyKey,
          duplicate_source_id: source.id,
          lead_id: source.lead_id,
          client_id: source.client_id,
          contact_id: source.contact_id,
          account_id: source.account_id,
          deal_id: source.deal_id,
          currency: source.currency,
          // Readback may serialize a Postgres calendar date as ISO midnight.
          valid_until: source.valid_until?.slice(0, 10) ?? null,
          quote_template_id: source.quote_template_id,
          document_sections: source.document_sections,
          cover_text: source.cover_text,
          assumptions: source.assumptions,
          payment_terms: source.payment_terms,
          terms_and_conditions: source.terms_and_conditions ?? null,
          line_items: toQuoteCommercialLineItems(source.line_items),
          total_value: source.total_value,
        },
      });

      let lineageRecorded = true;
      try {
        await updateQuote({ data: { id: copy.id, updates: { parent_quote_id: source.id } } });
      } catch (error) {
        lineageRecorded = false;
        console.error("Quote duplicated but parent link failed", error);
      }

      // The component reads Route.useLoaderData(), so invalidating the query alone would
      // repaint nothing: the cache entry has to be marked stale AND this route's loader has
      // to re-run. The filter keeps it to this route rather than every mounted loader.
      await queryClient.invalidateQueries({ queryKey: crmQueryKeys.quotes.lists() });
      await router.invalidate({ filter: (match) => match.routeId === "/quotes" });

      toast.success(
        lineageRecorded
          ? `Duplicated ${quoteTitle(source)} as a new draft.`
          : `Duplicated ${quoteTitle(source)}, but it could not be linked to the original.`,
      );

      await navigate({ to: "/quotes/$id", params: { id: copy.id } });
      duplicateKeys.current.delete(source.id);
    } catch (error) {
      toast.error(toSafeErrorMessage(error));
    } finally {
      duplicateLock.current = false;
      setDuplicatingId(null);
    }
  };

  const columns: ColumnDef<QuoteListItem>[] = [
    {
      id: "number",
      header: "Quote",
      priority: "primary",
      cell: (quote) => (
        <span className="block">
          <span className="block">{quoteTitle(quote)}</span>
          <span className="block text-xs font-normal text-muted-foreground">
            {formatCount(quote.line_items.length)} line items
          </span>
        </span>
      ),
    },
    {
      id: "status",
      header: "Status",
      priority: "primary",
      cell: (quote) => <StatusBadge value={quote.status} domain="quotes" />,
    },
    {
      id: "total_value",
      header: "Value",
      priority: "primary",
      numeric: true,
      cell: (quote) => formatCurrencyAmount(quote.total_value, quote.currency),
    },
    {
      id: "linked",
      header: "Linked record",
      priority: "secondary",
      cell: (quote) => {
        const linked = linkedRecord(quote);
        if (!linked) return <span className="text-muted-foreground">—</span>;
        // A link to a record this actor may not open is a guaranteed 403 — the same
        // dead-end BD-11 was filed for. Show the label, withhold the link.
        if (!linked.visible) return <span className="text-muted-foreground">{linked.label}</span>;
        const linkClass =
          "rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
        return linked.kind === "client" ? (
          <Link to="/clients/$id" params={{ id: linked.id }} className={linkClass}>
            {linked.label}
          </Link>
        ) : (
          <Link to="/leads/$id" params={{ id: linked.id }} className={linkClass}>
            {linked.label}
          </Link>
        );
      },
    },
    {
      id: "valid_until",
      header: "Valid until",
      priority: "secondary",
      cell: (quote) => formatDate(quote.valid_until),
    },
    {
      id: "created_at",
      header: "Created",
      priority: "tertiary",
      cell: (quote) => formatDate(quote.created_at),
    },
  ];

  /**
   * "Nothing here yet" and "your filter matched nothing" look identical on screen and need
   * opposite actions, so the workspace only claims to be empty when the server says the
   * whole result set is empty *and* nothing is narrowing it. An out-of-range page or a
   * search that matched nothing is a filtered empty, and its way out is Clear — which also
   * returns to page 1.
   */
  const hasActiveFilter = status !== ALL_STATUSES || activeQuery !== "" || Boolean(search.account);
  const isEmptyWorkspace = quotePage.total === 0 && !hasActiveFilter;

  return (
    <>
      <WorkspaceHeader
        context="Convert"
        title="Quotations"
        primaryAction={
          canCreateQuote && (
            <Button size="sm" asChild>
              <Link to="/quotes/new">
                <Plus aria-hidden="true" /> New quotation
              </Link>
            </Button>
          )
        }
      />

      <div className="space-y-6 px-4 py-6 md:px-6">
        <MetricStrip metrics={metrics} columns={4} />

        <Card className="min-w-0 space-y-2 p-3 shadow-none">
          {search.account && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setSearchParams({ account: undefined, page: 1 })}
            >
              Clear account filter
            </Button>
          )}
          <FilterToolbar
            search={{
              value: searchDraft,
              onChange: setSearchDraft,
              placeholder: "Search quotes by number or company",
            }}
            filters={[
              {
                id: "status",
                label: "Status",
                options: STATUS_OPTIONS,
                value: status,
                // Any status change starts a new result set, so page 1 or the user lands
                // on an out-of-range page and sees an empty workspace that has data.
                onChange: (nextStatus) => setSearchParams({ status: nextStatus, page: 1 }),
              },
            ]}
            onClear={clearFilters}
            resultCount={quotePage.total}
          />
        </Card>

        {rows.length === 0 ? (
          isEmptyWorkspace ? (
            <EmptyWorkspaceState
              icon={FileText}
              title="No quotes yet"
              description="A quote is created from an active lead or an existing client."
              action={
                canCreateQuote && (
                  <Button size="sm" variant="outline" asChild>
                    <Link to="/quotes/new">New quotation</Link>
                  </Button>
                )
              }
            />
          ) : (
            <FilteredEmptyState
              onClear={clearFilters}
              filterSummary={[
                status === ALL_STATUSES
                  ? null
                  : `Status: ${getStatusLabel("quotes", status).label}`,
                activeQuery ? `Search: "${activeQuery}"` : null,
                search.account ? "Selected account" : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            />
          )
        ) : (
          <ResponsiveRecordList
            breakpoint="container"
            caption="Quotations"
            columns={columns}
            rows={rows}
            rowKey={(quote) => quote.id}
            rowLabel={(quote) => quoteTitle(quote)}
            rowHref={(quote) => `/quotes/${quote.id}`}
            rowActions={(quote) => (
              <DropdownMenuItem
                disabled={
                  duplicatingId !== null ||
                  !!(quote as Quote & { sales_brief_id?: string }).sales_brief_id
                }
                onSelect={(event) => {
                  event.preventDefault();
                  void duplicateQuote(quote);
                }}
              >
                <Copy aria-hidden="true" className="mr-2 h-4 w-4" />
                {duplicatingId === quote.id ? "Duplicating…" : "Duplicate"}
              </DropdownMenuItem>
            )}
            renderCard={(quote) => (
              <div className="space-y-1">
                <p className="font-medium">{quoteTitle(quote)}</p>
                <p className="text-xs text-muted-foreground">
                  {formatCount(quote.line_items.length)} line items ·{" "}
                  {linkedRecord(quote)?.label ?? "No linked record"}
                </p>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <StatusBadge value={quote.status} domain="quotes" />
                  <span className="text-sm tabular-nums">
                    {formatCurrencyAmount(quote.total_value, quote.currency)}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  Valid until {formatDate(quote.valid_until)}
                </p>
              </div>
            )}
          />
        )}

        <ListPagination
          page={quotePage.page}
          limit={quotePage.limit}
          total={quotePage.total}
          onPageChange={(page) => setSearchParams({ page })}
        />
      </div>
    </>
  );
}
