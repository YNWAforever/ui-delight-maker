/**
 * Column priorities live apart from `DataTableShell` so the router's default pending skeleton
 * can reserve the same columns without pulling the table, its row menu and Radix into the
 * entry chunk every page loads.
 */
export type ColumnPriority = "primary" | "secondary" | "tertiary";

/**
 * Shared with `DataTableShell` because `LoadingSkeleton` has to reserve exactly the columns this table will
 * end up showing at every breakpoint. A second copy of these classes in the skeleton
 * would drift the first time a priority changes, and the symptom would be a column
 * appearing or vanishing on load — the layout shift the skeleton exists to prevent.
 */
export const COLUMN_PRIORITY_CLASS: Record<ColumnPriority, string> = {
  primary: "",
  secondary: "hidden md:table-cell",
  tertiary: "hidden lg:table-cell",
};
