import { describe, expect, it } from "vitest";
import { businessDayAfter, capFollowUpDate } from "../guided-quotation-followthrough";

describe("guided quotation follow-through dates", () => {
  it("adds two business days without counting the send date", () => {
    expect(businessDayAfter("2026-12-15", 2)).toBe("2026-12-17");
    expect(businessDayAfter("2026-12-18", 2)).toBe("2026-12-22");
    expect(businessDayAfter("2026-12-20", 2)).toBe("2026-12-22");
  });
  it("caps the follow-up at quotation validity", () => {
    expect(capFollowUpDate("2026-12-22", "2026-12-31")).toBe("2026-12-22");
    expect(capFollowUpDate("2027-01-04", "2026-12-31")).toBe("2026-12-31");
  });
});
