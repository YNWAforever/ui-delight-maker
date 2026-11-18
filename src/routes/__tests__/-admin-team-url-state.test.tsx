import { describe, expect, it } from "vitest";
import { adminOrganizationSearchSchema } from "@/lib/admin/schemas";

describe("admin organization URL state", () => {
  it("normalizes unit kind, tab, query, status, and selection", () => {
    const parsed = adminOrganizationSearchSchema.parse({
      kind: "team",
      tab: "members",
      q: "  Growth ",
      status: "archived",
      unit: "team-1",
    });

    expect(parsed.kind).toBe("team");
    expect(parsed.tab).toBe("members");
    expect(parsed.q).toBe("Growth");
    expect(parsed.status).toBe("archived");
    expect(parsed.unit).toBe("team-1");
  });
});
