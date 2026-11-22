import type { ReactNode } from "react";
import { Inbox, RefreshCw, SearchX, type LucideIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useClientNow } from "@/hooks/use-client-now";
import { formatDate, relativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";

import { MEDALLION_CLASS, SURFACE_CLASS } from "./state-surface";

/**
 * The states a workspace can be in besides "showing data": loading, empty, filtered to
 * nothing, not permitted, and failed — plus the freshness marker that says how old the
 * data on screen is.
 *
 * They live in one file because they are one decision, not five. A route picks exactly one
 * of them, and the copy only works if each is written against the others: "no records
 * exist" and "your filter matched nothing" look identical on screen and need opposite
 * actions, so they are written side by side or they drift.
 */

/*
 * LoadingSkeleton, PermissionDeniedState and ErrorState live in their own modules because the
 * router's default pending and error components render them, which puts everything their
 * module imports in the entry chunk. They are re-exported here so this stays the one place a
 * route imports its states from.
 */
export {
  LoadingSkeleton,
  type LoadingSkeletonProps,
  type LoadingSkeletonVariant,
} from "./loading-skeleton";
export {
  ErrorState,
  PermissionDeniedState,
  type ErrorStateKind,
  type ErrorStateProps,
  type PermissionDeniedStateProps,
} from "./failure-states";

/* -------------------------------------------------------------------------------------
 * Empty states
 * ---------------------------------------------------------------------------------- */

export type EmptyWorkspaceStateProps = {
  icon?: LucideIcon;
  /** What is not here, as a fact. Not an apology. */
  title: string;
  /** One sentence: what would put something here. */
  description?: string;
  /** The action that creates the first record. Omit when the user cannot create one. */
  action?: ReactNode;
  className?: string;
};

/**
 * Nothing exists here yet.
 *
 * This supersedes `components/empty-state.tsx` and `sales/work-surface-empty.tsx`, which
 * were the same component drawn twice with different padding. Both now delegate here
 * instead of a third variant being added beside them: their prop shapes are unchanged, so
 * none of the thirteen existing call sites move, and there is one set of classes to keep
 * consistent rather than three.
 *
 * The distinction from `FilteredEmptyState` is the reason both exist. This one says the
 * workspace has no records, and its action creates one. That one says records exist but
 * the filter hid them, and its action clears the filter. Offering "New lead" to someone
 * whose only mistake was a stale status filter sends them off to create a duplicate of a
 * record they already have.
 */
export function EmptyWorkspaceState({
  icon: Icon = Inbox,
  title,
  description,
  action,
  className,
}: EmptyWorkspaceStateProps) {
  return (
    <div className={cn(SURFACE_CLASS, className)}>
      <div className={MEDALLION_CLASS}>
        <Icon className="h-5 w-5" aria-hidden="true" />
      </div>
      <p className="mt-3 text-sm font-medium">{title}</p>
      {description && <p className="mt-1 max-w-sm text-xs text-muted-foreground">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export type FilteredEmptyStateProps = {
  /** Resets the filters this surface owns. Required: the state exists to offer the way out. */
  onClear: () => void;
  /** The active filters in one line, e.g. "Status: Draft · Owner: You". */
  filterSummary?: string;
  title?: string;
  description?: string;
  /** Wording of the reset control, when "Clear filters" is wrong for the surface. */
  clearLabel?: string;
  className?: string;
};

/**
 * Records exist; this filter matched none of them.
 *
 * Deliberately never says "No leads yet". The user has narrowed a list that has data in
 * it, and the only useful action is the one that widens it again — so the button clears
 * the filter rather than creating a record.
 */
export function FilteredEmptyState({
  onClear,
  filterSummary,
  title = "No results match these filters",
  description = "Widen or clear the filters to see the rest of this workspace.",
  clearLabel = "Clear filters",
  className,
}: FilteredEmptyStateProps) {
  return (
    <div className={cn(SURFACE_CLASS, className)}>
      <div className={MEDALLION_CLASS}>
        <SearchX className="h-5 w-5" aria-hidden="true" />
      </div>
      <p className="mt-3 text-sm font-medium">{title}</p>
      <p className="mt-1 max-w-sm text-xs text-muted-foreground">{description}</p>
      {filterSummary && (
        <p className="mt-2 max-w-sm text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Filters:</span> {filterSummary}
        </p>
      )}
      <div className="mt-4">
        <Button type="button" variant="outline" size="sm" onClick={onClear}>
          {clearLabel}
        </Button>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------------------
 * StaleDataIndicator
 * ---------------------------------------------------------------------------------- */

export type StaleDataIndicatorProps = {
  /** ISO timestamp of the data currently on screen. */
  updatedAt: string;
  isRefetching?: boolean;
  /** Age past which the data is called out as out of date. Default five minutes. */
  staleAfterMs?: number;
  className?: string;
};

const DEFAULT_STALE_AFTER_MS = 5 * 60_000;

/**
 * How old the numbers on screen are.
 *
 * Hydration-safe by the route MetricStrip already takes, not a second one: `useClientNow`
 * returns null on the server and on the first client render, so both emit the absolute
 * date and only the mounted client swaps in "2m ago". Reading the clock during render
 * would make the server and the client disagree on every timestamp in the app.
 *
 * That null also settles the staleness question. Age cannot be computed without a clock,
 * so before mount the data is dated rather than judged — a server render that guessed
 * would announce "Out of date" on a page that had only just loaded.
 */
export function StaleDataIndicator({
  updatedAt,
  isRefetching = false,
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
  className,
}: StaleDataIndicatorProps) {
  const now = useClientNow();
  // Server and first client render must match. A client query that refetches on mount reports
  // isFetching on its very first render, which the server never sees, so "Refreshing…" there
  // replaced "Updated …" and broke hydration (UX-23). It is shown from mount onwards.
  const refreshing = now !== null && isRefetching;
  const timestamp = new Date(updatedAt).getTime();
  const isStale =
    now !== null && !Number.isNaN(timestamp) && now - timestamp > staleAfterMs && !refreshing;

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 text-xs",
        isStale ? "text-tone-warning-fg" : "text-muted-foreground",
        className,
      )}
    >
      <RefreshCw
        className={cn("h-3 w-3 shrink-0", refreshing && "animate-spin")}
        aria-hidden="true"
      />
      {refreshing ? (
        <span>Refreshing…</span>
      ) : (
        <span>
          {/* The state is a word, not the amber. "Out of date" is what a reader who cannot
              see the colour — or who is holding a printout — needs to be told. */}
          {isStale && <span className="font-medium">Out of date · </span>}
          Updated{" "}
          {/* Pages pass their query's fetch time, which the server and the browser each
              record for themselves, so this one element may legitimately differ at hydration. */}
          <time dateTime={updatedAt} suppressHydrationWarning>
            {now === null ? formatDate(updatedAt) : relativeTime(updatedAt, now)}
          </time>
        </span>
      )}
      {/* Announced only when the refetch flag flips, so the 30s clock tick stays silent. */}
      <span role="status" className="sr-only">
        {refreshing ? "Refreshing" : ""}
      </span>
    </span>
  );
}
