import type { ClientSessionMove, ClientSessionStep } from "./client-sessions";

export const clientSessionRowLimit = 96;
export const clientSessionFrameLimit = 8;
const pageSize = 3;

type Frame = {
  options: string[];
  page: number;
  // Pin the selected parent so a child moved between projects cannot follow it.
  parent?: string;
};

export type ClientSessionState = {
  frames: Frame[];
  // Each membership is "reference:step", so a new step is eligible again.
  skipped: string[];
  focus: {
    reference: string;
    step: string;
    expectation?: ClientSessionStep["expectation"];
  } | null;
};

export type ClientSessionNode = {
  children: readonly string[];
  step: string | null;
  expandable: boolean;
};

export type ClientSessionIntent = {
  move: Exclude<ClientSessionMove, "verify">;
  position?: number;
};

type Turn = {
  state: ClientSessionState;
  page: string[];
  focus: string | null;
  notice?: string;
};

export function clientSessionPage({ options, page }: Frame) {
  return options.slice(page * pageSize, (page + 1) * pageSize);
}

function emptyState(): ClientSessionState {
  return { frames: [], skipped: [], focus: null };
}

function restart(notice: string): Turn {
  return { state: emptyState(), page: [], focus: null, notice };
}

const narrow = "Please narrow the name or use a more specific reference.";
const chooseAgain = "These choices changed. Please choose again.";
const unavailable = "This work is unavailable. Please choose again.";

export function reduceClientSession(
  previous: ClientSessionState | null,
  fresh: { matches: readonly string[]; nodes: Readonly<Record<string, ClientSessionNode>> },
  { move, position }: ClientSessionIntent,
): Turn {
  const { matches, nodes } = fresh;
  const known = (ref: string) => Object.hasOwn(nodes, ref);
  const valid = (refs: readonly string[]) =>
    new Set(refs).size === refs.length && refs.every(known);
  const state = emptyState();
  const { frames } = state;
  const skipped = new Set(move === "find" ? [] : previous?.skipped);
  const oldFocus = previous?.focus;

  function finish(focus: ClientSessionState["focus"], notice?: string): Turn {
    const refs = new Set(frames.flatMap((frame) => frame.options));
    state.skipped = [...skipped].filter((entry) => {
      const [ref, step] = entry.split(":");
      return refs.has(ref) && nodes[ref].step === step;
    });
    state.focus = focus;
    const page = focus || !frames.length ? [] : clientSessionPage(frames.at(-1)!);
    return { state, page, focus: focus?.reference ?? null, ...(notice && { notice }) };
  }

  function offer(reference: string): Turn {
    const node = nodes[reference];
    if (node.expandable && node.children.length) {
      if (node.children.length > clientSessionRowLimit) return restart(narrow);
      if (
        frames.length >= clientSessionFrameLimit ||
        !valid(node.children) ||
        frames.some(({ parent }) => parent && node.children.includes(parent)) ||
        node.children.includes(reference)
      ) {
        return restart(unavailable);
      }
      frames.push({ options: [...node.children], page: 0, parent: reference });
      return node.children.length === 1 ? offer(node.children[0]) : finish(null);
    }
    if (!node.step) return finish(null, unavailable);
    skipped.delete(reference + ":" + node.step);
    return finish({ reference, step: node.step });
  }

  if (move === "find") {
    if (matches.length > clientSessionRowLimit) return restart(narrow);
    if (!matches.length || !valid(matches)) return restart(unavailable);
    frames.push({ options: [...matches], page: 0 });
    return matches.length === 1 ? offer(matches[0]) : finish(null);
  }

  const last = previous?.frames.at(-1);
  if (!previous || !last) return restart(chooseAgain);

  // Resolve the old slot before dropping unavailable references or clamping pages.
  const originalPage = clientSessionPage(last);
  const selected = position && Number.isInteger(position) ? originalPage[position - 1] : undefined;
  for (const prior of previous.frames) {
    const { parent } = prior;
    if (
      parent &&
      (!frames.length ||
        !clientSessionPage(frames.at(-1)!).includes(parent) ||
        !nodes[parent].expandable)
    )
      return restart(unavailable);
    const current = parent ? nodes[parent].children : matches;
    const refresh = move === "refresh" && !oldFocus && prior === last;
    const options = refresh
      ? [...current]
      : prior.options.filter((id) => current.includes(id) && known(id));
    if (options.length > clientSessionRowLimit) return restart(narrow);
    if (!options.length || !valid(options)) return restart(unavailable);
    const anchor =
      prior === last
        ? (oldFocus?.reference ?? selected)
        : previous.frames[frames.length + 1].parent;
    const index = anchor ? options.indexOf(anchor) : -1;
    const page =
      index >= 0
        ? Math.floor(index / pageSize)
        : Math.min(prior.page, Math.floor((options.length - 1) / pageSize));
    frames.push({ ...prior, options, page: refresh ? 0 : page });
  }

  const frame = frames.at(-1)!;
  const more = (frame.page + 1) * pageSize < frame.options.length;
  if (move === "back") {
    if (frames.length > 1) frames.pop();
    else if (!oldFocus && frame.page > 0) frame.page--;
    return finish(null);
  }
  if (move === "more") {
    if (more) frame.page++;
    return finish(null);
  }
  if (move === "select") {
    if (oldFocus)
      return finish(null, "Refresh the choices and choose again before using a number.");
    if (!selected || !frame.options.includes(selected)) return finish(null, chooseAgain);
    return offer(selected);
  }
  if (!oldFocus) return finish(null);
  const { reference, step } = oldFocus;
  if (!frame.options.includes(reference)) return restart(unavailable);
  const current = nodes[reference].step;
  if (!current) return finish(null, unavailable);
  if (current !== step) {
    return finish(
      { reference, step: current },
      "The next step changed. Check the current details.",
    );
  }
  if (move !== "skip") return finish(oldFocus);

  skipped.add(reference + ":" + step);
  const page = clientSessionPage(frame);
  const next = page.find(
    (id) => originalPage.includes(id) && !skipped.has(id + ":" + nodes[id].step),
  );
  if (next) return offer(next);
  if (page.some((id) => !originalPage.includes(id))) return finish(null, chooseAgain);
  return finish(null, more ? "More choices are available." : "No other choices on this page.");
}

export function bindClientSessionAfterCheck(
  previous: ClientSessionState,
  focus: ClientSessionState["focus"],
): ClientSessionState {
  const frame = previous.frames.at(-1);
  if (
    !focus ||
    previous.focus?.reference !== focus.reference ||
    !frame ||
    !clientSessionPage(frame).includes(focus.reference)
  )
    return emptyState();
  // A specialist result may structurally contain more fields than the sealed state permits.
  const { reference, step } = focus;
  const offered =
    focus.expectation ?? (previous.focus.step === step ? previous.focus.expectation : undefined);
  const bound: NonNullable<ClientSessionState["focus"]> = { reference, step };
  if (offered) {
    const { review_id, version } = offered;
    bound.expectation = {
      ...(review_id !== undefined && { review_id }),
      ...(version !== undefined && { version }),
    };
  }
  return { ...previous, focus: bound };
}
