import { useCallback, useRef, type KeyboardEvent } from "react";

/**
 * Keyboard support for a hand-rolled `role="tablist"` (WAI-ARIA APG tabs pattern).
 *
 * Only the selected tab is in the Tab order (roving tabindex); Left/Right move between tabs
 * with wrap-around and Home/End jump to the ends. Selection follows focus (automatic
 * activation), which suits tabs whose panels render without a network wait.
 */
export function useRovingTabs<T extends string>(
  tabs: readonly T[],
  selected: T,
  onSelect: (tab: T) => void,
) {
  const tabRefs = useRef(new Map<T, HTMLButtonElement>());

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      const current = tabs.indexOf(selected);
      let next: number;
      switch (event.key) {
        case "ArrowRight":
          next = (current + 1) % tabs.length;
          break;
        case "ArrowLeft":
          next = (current - 1 + tabs.length) % tabs.length;
          break;
        case "Home":
          next = 0;
          break;
        case "End":
          next = tabs.length - 1;
          break;
        default:
          return;
      }
      event.preventDefault();
      const target = tabs[next];
      if (target !== selected) onSelect(target);
      tabRefs.current.get(target)?.focus();
    },
    [onSelect, selected, tabs],
  );

  const getTabProps = (tab: T) => ({
    ref: (element: HTMLButtonElement | null) => {
      if (element) tabRefs.current.set(tab, element);
      else tabRefs.current.delete(tab);
    },
    role: "tab" as const,
    "aria-selected": tab === selected,
    tabIndex: tab === selected ? 0 : -1,
    onKeyDown,
  });

  return { getTabProps };
}
