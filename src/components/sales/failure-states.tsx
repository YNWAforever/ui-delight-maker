import type { ReactNode } from "react";
import { AlertTriangle, History, Lock, RefreshCw, WifiOff, type LucideIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { toSafeErrorMessage, type SafeErrorKind } from "@/lib/errors";
import { cn } from "@/lib/utils";

import { MEDALLION_CLASS, SURFACE_CLASS } from "./state-surface";

/**
 * Part of the workspace states in `states.tsx`, kept in its own module because the router's
 * default error component renders these: whatever this file imports is in the entry chunk.
 */

/* -------------------------------------------------------------------------------------
 * PermissionDeniedState
 * ---------------------------------------------------------------------------------- */

export type PermissionDeniedStateProps = {
  /**
   * The workspace, in the words the navigation uses for it, e.g. "Approvals".
   *
   * Filtered before it is rendered — see `toSafeWorkspaceName`. A capability string here
   * is a mistake, not a label, and it is treated as one.
   */
  what: string;
  /** Somewhere this user can actually go. */
  action?: ReactNode;
  className?: string;
};

/** Rendered in place of anything that does not read like a workspace's name. */
const GENERIC_WORKSPACE = "this workspace";

/**
 * The longest a navigation label plausibly gets. Past this it is not a name.
 */
const MAX_WORKSPACE_NAME_LENGTH = 40;

/**
 * Identifier punctuation and camelCase — `leads.view`, `quotes:approve`, `admin_users`,
 * `leadsView`. Every capability, role and table name in this codebase has one of these
 * shapes; no label in the navigation has any of them.
 */
const IDENTIFIER_SHAPE = /[._:/\\]|[a-z][A-Z]/;

/**
 * A workspace name a person would say out loud, or a neutral stand-in.
 *
 * The doc below promises that no capability string reaches the screen, and `what: string`
 * cannot carry that promise — the same gap `ErrorState` closes by filtering its own props
 * rather than trusting call sites. Without this, `what={capability}` at one route prints
 * "You do not have access to leads.view", which is the exact leak the component exists to
 * prevent, handed to the reader in the component's own voice.
 */
function toSafeWorkspaceName(what: string): string {
  const trimmed = what.trim();
  if (trimmed === "" || trimmed.length > MAX_WORKSPACE_NAME_LENGTH) return GENERIC_WORKSPACE;
  return IDENTIFIER_SHAPE.test(trimmed) ? GENERIC_WORKSPACE : trimmed;
}

/**
 * This user cannot see this workspace.
 *
 * It names the workspace and nothing else. No capability string, no role, no group: an
 * authorization model is not something to teach a person through an error message, and
 * printing `leads.view` on screen tells an unauthorised reader exactly which capability to
 * go and ask for by name. What is left is the part that helps — what they cannot see, and
 * that a person rather than a retry button is what unblocks it.
 */
export function PermissionDeniedState({ what, action, className }: PermissionDeniedStateProps) {
  const name = toSafeWorkspaceName(what);

  return (
    <div className={cn(SURFACE_CLASS, className)}>
      <div className={MEDALLION_CLASS}>
        <Lock className="h-5 w-5" aria-hidden="true" />
      </div>
      <p className="mt-3 text-sm font-medium">You do not have access to {name}</p>
      <p className="mt-1 max-w-sm text-xs text-muted-foreground">
        Ask whoever set up your account to give you access to {name}.
      </p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/* -------------------------------------------------------------------------------------
 * ErrorState
 * ---------------------------------------------------------------------------------- */

/** The failures a workspace can render. A subset of `SafeErrorKind` by construction. */
export type ErrorStateKind = Extract<SafeErrorKind, "server" | "offline" | "stale">;

export type ErrorStateProps = {
  kind: ErrorStateKind;
  onRetry: () => void;
  /** Overrides the default heading. Still filtered — see the note in the body. */
  title?: string;
  /** Human-written copy. Still filtered, because "safe" is not enforceable at a type. */
  description?: string;
  /** The caught value, of any shape. Never rendered as it arrived. */
  error?: unknown;
  /** Accessible and visible name of the retry control. */
  retryLabel?: string;
  className?: string;
};

const KIND_TITLE: Record<ErrorStateKind, string> = {
  server: "This did not load",
  offline: "You appear to be offline",
  stale: "This view is out of date",
};

const KIND_ICON: Record<ErrorStateKind, LucideIcon> = {
  server: AlertTriangle,
  offline: WifiOff,
  stale: History,
};

/**
 * Something failed, and the user needs to know what to do about it.
 *
 * Every string that reaches the screen goes through `toSafeErrorMessage`, including the
 * ones a caller passed as `title` and `description`. That looks like distrust of our own
 * call sites, and it is: `description: string` cannot express "and this one is safe", so
 * the only place that guarantee can live is here. A caller who forwards `error.message`
 * into `description` — the exact mistake this component exists to make impossible — gets
 * the generic sentence instead of a Postgres error quoting the failing query at the user.
 *
 * The kind is stated in words, never by the icon or a colour alone, because "offline" and
 * "the server failed" call for completely different things from the reader.
 */
export function ErrorState({
  kind,
  onRetry,
  title,
  description,
  error,
  retryLabel = "Try again",
  className,
}: ErrorStateProps) {
  const Icon = KIND_ICON[kind];
  const heading = title ? toSafeErrorMessage(title, kind) : KIND_TITLE[kind];
  // `toSafeErrorMessage(undefined, kind)` is the generic sentence for this kind, so an
  // ErrorState given neither a description nor an error still says something actionable.
  const body = description
    ? toSafeErrorMessage(description, kind)
    : toSafeErrorMessage(error, kind);

  return (
    <div className={cn(SURFACE_CLASS, className)} role="alert">
      <div className={MEDALLION_CLASS}>
        <Icon className="h-5 w-5" aria-hidden="true" />
      </div>
      <p className="mt-3 text-sm font-medium">{heading}</p>
      <p className="mt-1 max-w-sm text-xs text-muted-foreground">{body}</p>
      <div className="mt-4">
        <Button type="button" variant="outline" size="sm" onClick={onRetry} aria-label={retryLabel}>
          <RefreshCw className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
          {retryLabel}
        </Button>
      </div>
    </div>
  );
}
