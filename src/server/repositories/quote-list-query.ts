import { buildFilters } from "@/server/db/query-builders";
import type { QuoteFilters } from "@/server/repositories/quotes";
import { escapeLikePattern } from "@/lib/sql-like";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import {
  buildVisibilityScope,
  type VisibleResourceType,
} from "@/server/auth/visibility-scope.server";

/**
 * Whether this actor's CAPABILITY (not any single row's ownership) lets a search term match
 * against each record type's company name — a target-independent, page-level answer, which is
 * the right question for a search predicate. Resolved by the caller, never here: repositories
 * in this codebase do no authorization, which is also what keeps `listQuotesPage` directly
 * callable by ROUTE_LOADER_CONTRACT.
 *
 * This used to also gate whether the joins ran at all and what `linked_company_name` selected —
 * a page-level, all-or-nothing redaction. It no longer does either: the join and the selected
 * name are now unconditional (see `QuoteListQueryParts`), because redaction moved to being a
 * per-row decision made after this query returns, against each row's own linked record, in
 * `src/server-functions/quotes.ts`. A per-row decision cannot be expressed by shaping the SQL a
 * single page-wide way.
 *
 * What SQL-level scoping is still needed, and still lives here: an actor who lacks a capability
 * outright (not "lacks it for this one row" — lacks it for every row of that type) must not be
 * able to use the search box to learn whether a company by a given name exists. Without this,
 * `search: "Acme"` would return a nonzero row/tile count for a lead the actor may never be
 * shown the name of, revealing the lead's existence through a field that is never rendered.
 * Per-row ownership denial does not carry the same oracle risk: a row that a search matches but
 * the actor turns out not to own is still shown to them (redacted), which a plain page browse
 * would have revealed anyway — so only the capability-level, not-a-single-row-visible case is
 * scoped here.
 */
export type QuoteListSearchScope = { leads: boolean; clients: boolean };

export type QuoteListQueryParts = {
  /**
   * Join clauses, appended directly after `from quotes q`. Always both, unconditionally: the
   * linked ids (`q.lead_id`, `q.client_id`) already sit on `quotes` itself, so nothing about
   * whether an actor may see a linked record's name depends on whether the join runs — only on
   * what happens to the selected name afterward, per row.
   */
  joins: string;
  /**
   * The expression selected as `linked_company_name`. Always a real `coalesce(...)` — never
   * `"null::text"` — for the same reason the joins are unconditional: a page-level "nobody gets
   * a name" shape cannot express "this row's reader may not see this row's name."
   */
  companyNameExpression: string;
  /** " where ..." or "". */
  where: string;
  values: unknown[];
};

/**
 * Trim, cap, and escape the LIKE metacharacters. The work itself lives in `escapeLikePattern`
 * so every user-text search in the repository layer agrees on the rules; this wrapper only owns
 * the quote-list contract around it: a blank search is null rather than `ilike '%%'`, and a
 * non-blank one is a contains match.
 */
function normalizeSearch(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  return `%${escapeLikePattern(trimmed)}%`;
}

/**
 * The joins, the selected name and the predicate, built once.
 *
 * The row query and the aggregate query both consume this. If they built their own, the
 * tiles could report a total over a different set than the rows beneath them.
 */
export function buildQuoteListQuery(input: {
  filters: QuoteFilters;
  search?: string;
  searchScope: QuoteListSearchScope;
  accountContext?: RequestAuthorization;
}): QuoteListQueryParts {
  const { filters, search, searchScope, accountContext } = input;

  // Qualified: `leads` also has a `status` column, so an unqualified name is ambiguous the
  // moment the join exists.
  const base = buildFilters([
    ["q.status", filters.status],
    ["q.lead_id", filters.lead_id],
    ["q.client_id", filters.client_id],
    ["q.contact_id", filters.contact_id],
    ["q.account_id", filters.account_id],
    ["q.deal_id", filters.deal_id],
  ]);

  // Unconditional: the ids these joins resolve (`q.lead_id`, `q.client_id`) are already columns
  // on `quotes`, so a reader denied the linked record's *name* never needed the join withheld —
  // only the name itself, decided per row after this query returns. Clients first in the
  // `coalesce`, matching `linkedRecord` in src/routes/quotes.tsx, which treats a client as
  // winning over a lead when a quote carries both.
  const joins = " left join clients c on c.id = q.client_id left join leads l on l.id = q.lead_id";
  const companyNameExpression = "coalesce(c.company_name, l.company_name)";

  const values: unknown[] = [...base.values];
  let where = base.sql;
  const visible =
    filters.account_id && accountContext
      ? (resource: VisibleResourceType, alias: string) => {
          const predicate = buildVisibilityScope(accountContext, resource, alias);
          const offset = values.length;
          values.push(...predicate.values);
          return predicate.sql.replace(
            /\$(\d+)/g,
            (_, index: string) => `$${offset + Number(index)}`,
          );
        }
      : undefined;

  const pattern = normalizeSearch(search);
  if (pattern) {
    const parameter = `$${values.push(pattern)}`;
    const matches = [`coalesce(q.number, '') ilike ${parameter}`];
    const companyMatch = (resource: "client" | "lead", alias: "c" | "l") => {
      const match = `coalesce(${alias}.company_name, '') ilike ${parameter}`;
      return visible ? `(${match} and ${visible(resource, alias)})` : match;
    };
    if (searchScope.clients) matches.push(companyMatch("client", "c"));
    if (searchScope.leads) matches.push(companyMatch("lead", "l"));
    where += `${where ? " and " : " where "}(${matches.join(" or ")})`;
  }

  if (visible) {
    where += ` and ${visible("quote", "q")} and exists (
      select 1 from accounts a where a.id = q.account_id and ${visible("account", "a")}
    )`;
  }

  return { joins, companyNameExpression, where, values };
}
