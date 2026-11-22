import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

import { COLUMN_PRIORITY_CLASS, type ColumnPriority } from "./column-priority";
import { MetricStrip, type MetricColumns } from "./metric-strip";

/**
 * Part of the workspace states in `states.tsx`, kept in its own module because the router's
 * default pending component renders it: whatever this file imports is in the entry chunk.
 */

/* -------------------------------------------------------------------------------------
 * LoadingSkeleton
 * ---------------------------------------------------------------------------------- */

export type LoadingSkeletonVariant = "metrics" | "table" | "cards" | "detail" | "panel";

export type LoadingSkeletonProps = {
  variant: LoadingSkeletonVariant;
  /** Named in the single sentence a screen reader hears, e.g. "leads". */
  label?: string;
  /** `table` body rows, `cards` cards, `detail`/`panel` sections. Ignored by `metrics`. */
  rows?: number;
  /** `metrics`: cards in the strip, clamped to 4. `table`: columns, unless `priorities`. */
  columns?: number;
  /**
   * `table` only, and the prop worth passing: the real table's own column priorities,
   * `columns.map((column) => column.priority)`. Without it the skeleton guesses, and a
   * wrong guess reserves a column at 375px that the loaded table then hides.
   */
  priorities?: ColumnPriority[];
  className?: string;
};

const DEFAULT_ROWS: Record<LoadingSkeletonVariant, number> = {
  metrics: 0,
  table: 5,
  cards: 4,
  detail: 3,
  panel: 3,
};

function clampMetricColumns(count: number): MetricColumns {
  if (count <= 1) return 1;
  if (count === 2) return 2;
  if (count === 3) return 3;
  return 4;
}

/**
 * The fallback when a caller does not hand over its real priorities. Two identity-ish
 * columns that survive a phone, one that appears at `md`, everything else at `lg` — the
 * shape most of these workspace tables actually use.
 */
function guessPriorities(count: number): ColumnPriority[] {
  return Array.from({ length: count }, (_, index) =>
    index < 2 ? "primary" : index === 2 ? "secondary" : "tertiary",
  );
}

/** Keys for lists that have no data yet and so have nothing better to key on. */
function indexes(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index);
}

/**
 * The metrics variant renders MetricStrip's own loading state rather than a copy of it.
 *
 * The point of a skeleton is that the box is exactly where the number lands, and the only
 * way to keep that true through a future change to the strip is to be the same component.
 * A hand-drawn imitation is correct on the day it is written and silently wrong afterwards,
 * which is worse than showing nothing.
 */
function MetricsSkeleton({ columns }: { columns: number }) {
  return <MetricStrip metrics={[]} isLoading columns={clampMetricColumns(columns)} />;
}

/**
 * Mirrors DataTableShell: the same bare `table` element and classes, the same primitives,
 * the same `px-3 py-2.5` cells, and the priority classes imported from it rather than
 * copied. Heights are the line boxes of the text they stand in for — `h-4` for the
 * `text-xs` header, `h-5` for `text-sm` body cells.
 */
function TableSkeleton({ rows, priorities }: { rows: number; priorities: ColumnPriority[] }) {
  return (
    <table className="w-full border-collapse text-left text-sm">
      <TableHeader>
        <TableRow className="bg-muted/70 hover:bg-muted/70">
          {priorities.map((priority, index) => (
            <TableHead
              key={index}
              scope="col"
              className={cn("px-3 py-2.5 text-xs", COLUMN_PRIORITY_CLASS[priority])}
            >
              <Skeleton className="h-4 w-20" />
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>

      <TableBody>
        {indexes(rows).map((row) => (
          <TableRow key={row}>
            {priorities.map((priority, index) => (
              <TableCell key={index} className={cn("px-3 py-2.5", COLUMN_PRIORITY_CLASS[priority])}>
                <Skeleton className="h-5 w-full" />
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </table>
  );
}

/** Mirrors the card surface of ResponsiveRecordList: the same `ul`, `li` and body classes. */
function CardsSkeleton({ rows }: { rows: number }) {
  return (
    <ul className="space-y-3">
      {indexes(rows).map((row) => (
        <li key={row} className="rounded-panel border border-border bg-card">
          <div className="flex items-start gap-3 p-4">
            <div className="min-w-0 flex-1 space-y-2 text-sm">
              <Skeleton className="h-5 w-40" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-24" />
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * A record page's body, not a whole record page: the header is deliberately not skeletoned,
 * because WorkspaceHeader's title comes from the route and resolves before the query does.
 * Drawing a grey box where a title we already have will appear is a shift for nothing.
 */
function DetailSkeleton({ rows }: { rows: number }) {
  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="space-y-6 lg:col-span-2">
        {indexes(rows).map((section) => (
          <Card key={section} className="space-y-3 p-5">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-5 w-full" />
            <Skeleton className="h-5 w-4/5" />
          </Card>
        ))}
      </div>
      <Card className="h-fit space-y-3 p-5">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-5 w-full" />
        <Skeleton className="h-5 w-2/3" />
      </Card>
    </div>
  );
}

/** Mirrors RecordSummaryPanel's section list: `space-y-6`, an xs label, `mt-2` content. */
function PanelSkeleton({ rows }: { rows: number }) {
  return (
    <div className="space-y-6">
      {indexes(rows).map((section) => (
        <div key={section}>
          <Skeleton className="h-4 w-24" />
          <div className="mt-2 space-y-2">
            <Skeleton className="h-5 w-full" />
            <Skeleton className="h-5 w-3/4" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * The placeholder that holds a workspace's shape while its query is in flight.
 *
 * Every variant reserves the dimensions of the thing it stands in for, because a skeleton
 * of the wrong size is worse than no skeleton at all: it moves the page twice instead of
 * once, and the second move lands under the reader's cursor.
 *
 * Assistive technology hears one sentence, not the boxes. The boxes are `aria-hidden` and
 * the wrapper is a polite `status` with `aria-busy`, so a screen-reader user is told
 * "Loading leads" once rather than walked through forty empty cells.
 */
export function LoadingSkeleton({
  variant,
  label = "content",
  rows,
  columns,
  priorities,
  className,
}: LoadingSkeletonProps) {
  const rowCount = rows ?? DEFAULT_ROWS[variant];
  const columnPriorities = priorities ?? guessPriorities(columns ?? 4);

  return (
    <div className={className} role="status" aria-busy="true" aria-live="polite">
      <span className="sr-only">Loading {label}…</span>
      <div aria-hidden="true">
        {variant === "metrics" && <MetricsSkeleton columns={columns ?? 4} />}
        {variant === "table" && <TableSkeleton rows={rowCount} priorities={columnPriorities} />}
        {variant === "cards" && <CardsSkeleton rows={rowCount} />}
        {variant === "detail" && <DetailSkeleton rows={rowCount} />}
        {variant === "panel" && <PanelSkeleton rows={rowCount} />}
      </div>
    </div>
  );
}
