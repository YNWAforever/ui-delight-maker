import { describe, expect, it } from "vitest";

import { pageWindow } from "../pagination";

describe("pageWindow", () => {
  it("clamps page numbers and reports whether more rows exist", () => {
    expect(pageWindow(0, 4, 25)).toEqual({ page: 1, start: 0, end: 25, hasMore: false });
    expect(pageWindow(25, 1, 25)).toEqual({ page: 1, start: 0, end: 25, hasMore: false });
    expect(pageWindow(26, 1, 25)).toEqual({ page: 1, start: 0, end: 25, hasMore: true });
    expect(pageWindow(26, 2, 25)).toEqual({ page: 2, start: 25, end: 50, hasMore: false });
    expect(pageWindow(60, 99, 25)).toEqual({ page: 3, start: 50, end: 75, hasMore: false });
    expect(pageWindow(60, Number.NaN, 25).page).toBe(1);
  });
});
