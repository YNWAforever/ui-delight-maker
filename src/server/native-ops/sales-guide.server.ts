import type { SalesAction } from "@/lib/sales-actions";
import type { GuideMove } from "@/lib/sales-guide";

export type { GuideMove } from "@/lib/sales-guide";
export type GuideIntent = { move: GuideMove; position?: number };
export type GuideRow = { action: SalesAction; step: string };
export type GuideState = {
  seen: [reference: string, step: string][];
  skipped: string[];
  batch: (string | null)[];
  focus: string | null;
  backThrough: string | null;
  stalePositions: boolean;
};
export type GuideTurn = {
  items: SalesAction[];
  focus: number | null;
  unseen: number;
  set_aside: number;
  waiting: number;
  sales_total: number;
  moves: GuideMove[];
  notice?: string;
};
export type GuideSelection = { turn: GuideTurn; state: GuideState };

const batchSize = 3;
const reference = (row: GuideRow) => row.action.reference;

/** The expiry set contains owner-scoped consultation references with current expiry evidence. */
function changeNotice(
  previous: GuideState | null,
  current: ReadonlyMap<string, GuideRow>,
  expiredGroups: ReadonlySet<string>,
): string[] {
  if (!previous) return [];
  const changes = previous.seen.filter(([ref, step]) => {
    const row = current.get(ref);
    return row?.action.group !== "my_actions" || row.step !== step;
  });
  const notices: string[] = [];
  const focused = changes.find(([ref]) => ref === previous.focus);
  const others = changes.filter(([ref]) => ref !== previous.focus);
  if (focused) {
    const [ref] = focused;
    const row = current.get(ref);
    if (row?.action.group === "waiting_on_others") {
      notices.push("Your selected action is now waiting on others.");
    } else if (row) {
      notices.push("Your selected action has changed. Check the current step.");
    } else if (expiredGroups.has(ref)) {
      notices.push("Your campaign access expired, so consultation follow-up has paused.");
    } else {
      notices.push("Your selected action is no longer available.");
    }
  }
  const expired = others.some(([ref]) => !current.has(ref) && expiredGroups.has(ref));
  if (expired) {
    notices.push("Your campaign access expired, so consultation follow-up has paused.");
  }
  if (others.some(([ref]) => current.has(ref) || !expiredGroups.has(ref))) {
    notices.push("Other previously shown work has changed or is no longer available.");
  }
  return [...new Set(notices)];
}

/** Navigate a complete, already ranked and owner-scoped Sales snapshot without modifying it. */
export function selectGuideTurn(
  rows: readonly GuideRow[],
  previous: GuideState | null,
  intent: GuideIntent,
  expiredGroups: ReadonlySet<string>,
): GuideSelection {
  if (intent.move === "start") previous = null;
  const sales = rows.filter((row) => row.action.group === "my_actions");
  const current = new Map(rows.map((row) => [reference(row), row]));
  const seen = new Map(
    previous?.seen.filter(([ref, step]) => {
      const row = current.get(ref);
      return row?.action.group === "my_actions" && row.step === step;
    }),
  );
  const skipped = new Set(previous?.skipped.filter((ref) => seen.has(ref)));
  // Reconcile each slot independently so a disappeared item cannot shift later ordinals.
  let batch = previous?.batch.map((ref) => (ref && seen.has(ref) ? ref : null)) ?? [];
  let focus = previous?.focus && seen.has(previous.focus) ? previous.focus : null;
  let backThrough =
    previous?.backThrough && seen.has(previous.backThrough) ? previous.backThrough : null;
  // An automatic offer may keep the batch for skips, but it is never a numbered list.
  let stalePositions = previous?.stalePositions ?? false;
  let displayed: GuideRow[] = [];
  const notices = changeNotice(previous, current, expiredGroups);
  const available = sales.filter((row) => !skipped.has(reference(row)));

  function list(candidates: GuideRow[], chooseFocus = true) {
    backThrough = null;
    displayed = candidates.slice(0, batchSize);
    batch = displayed.map(reference);
    focus = chooseFocus
      ? (displayed.find((row) => !skipped.has(reference(row)))?.action.reference ?? null)
      : null;
  }

  function offer(row: GuideRow | undefined) {
    displayed = row ? [row] : [];
    focus = row ? reference(row) : null;
    if (focus && !batch.includes(focus)) {
      batch = [focus];
      backThrough = null;
    }
  }

  function offerFromBatch() {
    offer(sales.find((row) => batch.includes(reference(row)) && !skipped.has(reference(row))));
  }

  if (!previous) {
    list(sales, intent.move !== "select");
    if (intent.move === "select") notices.push("Please choose again from the current priorities.");
  } else {
    switch (intent.move) {
      case "refresh":
        stalePositions = false;
        list(available);
        break;
      case "select": {
        if (stalePositions) {
          notices.push("Refresh your priorities and choose again before using a number.");
          if (focus) offer(current.get(focus));
          break;
        }
        const position = intent.position;
        const selected =
          position !== undefined && Number.isInteger(position) && position >= 1
            ? batch[position - 1]
            : null;
        const row = selected ? current.get(selected) : undefined;
        if (row) {
          skipped.delete(reference(row));
          offer(row);
        } else {
          notices.push("Please choose again from the current priorities.");
          list(available, false);
        }
        break;
      }
      case "skip":
        if (focus) skipped.add(focus);
        offerFromBatch();
        break;
      case "more":
        stalePositions = false;
        list(available.filter((row) => !seen.has(reference(row))));
        break;
      case "back": {
        stalePositions = false;
        const shown = sales.filter((row) => seen.has(reference(row)));
        const after = shown.findIndex((row) => reference(row) === previous.backThrough) + 1;
        // Once the earlier work is exhausted, another back request revisits its first page.
        list(shown.slice(after < shown.length ? after : 0));
        backThrough = displayed.at(-1)?.action.reference ?? null;
        break;
      }
      case "recheck":
        if (focus) {
          offer(current.get(focus));
        } else if (previous.focus) {
          notices.push("Please choose again before continuing.");
          list(
            available.filter((row) => batch.includes(reference(row))),
            false,
          );
        }
        break;
      case "advance":
        stalePositions = true;
        // Verification happens outside the guide. A new commercial step is eligible,
        // but a callback on the just-verified task is deferred to a subsequent read.
        offer(
          available.find((row) => {
            if (reference(row) !== previous.focus) return true;
            return !seen.has(reference(row)) && row.action.kind !== "task";
          }),
        );
        break;
    }
  }

  for (const row of displayed) seen.set(reference(row), row.step);
  const focusIndex = focus ? displayed.findIndex((row) => reference(row) === focus) : -1;
  const items = displayed.map((row, index) => {
    const { link, ...action } = row.action;
    return index === focusIndex && link?.audience === "you" ? { ...action, link } : action;
  });
  const unseen = sales.length - seen.size;
  const moves: GuideMove[] = ["start", "refresh"];
  if (!stalePositions && batch.some((ref) => ref !== null)) moves.push("select");
  if (focusIndex >= 0) moves.push("skip", "recheck", "advance");
  if (unseen > 0) moves.push("more");
  if (seen.size > 0) moves.push("back");
  return {
    turn: {
      items,
      focus: focusIndex < 0 ? null : focusIndex + 1,
      unseen,
      set_aside: skipped.size,
      waiting: rows.length - sales.length,
      sales_total: sales.length,
      moves,
      ...(notices.length && { notice: notices.join(" ") }),
    },
    state: {
      seen: [...seen],
      skipped: [...skipped],
      batch,
      focus,
      backThrough,
      stalePositions,
    },
  };
}
