import { expect, it } from "vitest";
import { briefingDay, rankBriefing, type Signal } from "../sales-briefing";

const signal = (i: number): Signal => ({
  key: "task-" + i,
  priority: 2,
  created: "2026-12-01T07:00:00Z",
  due: "2026-12-13",
  group: "my_actions",
  kind: "task",
  label: "Task " + i,
  reason: "Due today",
  next: "Check the task.",
  owner: "You",
});
it("uses the user's calendar date and midnight on the previous weekday including weekends", () => {
  expect(briefingDay("2026-12-13T16:00:00Z", "Asia/Hong_Kong")).toMatchObject({
    date: "2026-12-14",
    since: "2026-12-11",
  });
  expect(briefingDay("2026-12-13T15:59:59Z", "Asia/Hong_Kong")).toMatchObject({
    date: "2026-12-13",
    since: "2026-12-11",
  });
  expect(briefingDay("2026-12-12T19:00:00Z", "Invalid/TZ")).toEqual({
    zone: "Asia/Singapore",
    date: "2026-12-13",
    since: "2026-12-11",
  });
  expect(briefingDay("2026-03-09T04:00:00Z", "America/New_York")).toMatchObject({
    date: "2026-03-09",
    since: "2026-03-06",
  });
});
it("deduplicates the whole set before sorting and slicing five, keeping independent same-client actions", () => {
  const rows = Array.from({ length: 52 }, (_, i) => signal(i));
  rows.push(
    { ...signal(50), priority: 1, due: "2026-12-02" },
    { ...signal(51), priority: 1, due: "2026-12-01", group: "waiting_on_others" },
  );
  rows.push({ ...signal(2), key: "review-2", label: "Task 2", priority: 3 });
  const ranked = rankBriefing(rows);
  expect(ranked).toHaveLength(53);
  expect(ranked.slice(0, 2).map((s) => s.key)).toEqual(["task-51", "task-50"]);
  expect(ranked.filter((r) => r.label === "Task 2")).toHaveLength(2);
  expect(rankBriefing([...rows].reverse())).toEqual(ranked);
});
it("breaks ties by earliest due date, oldest evidence, stable key and places undated work last", () => {
  expect(
    rankBriefing([
      { ...signal(1), due: null },
      { ...signal(2), created: "2026-11-20T10:00:00Z" },
      signal(3),
      signal(4),
    ]).map((s) => s.key),
  ).toEqual(["task-2", "task-3", "task-4", "task-1"]);
});
