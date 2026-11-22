// @vitest-environment jsdom
import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { OrganizationUnitDialog } from "../organization-unit-dialog";
import { PermissionOverrideDialog } from "../permission-override-dialog";

vi.mock("@/server-functions/assignable-profiles", () => ({
  listAssignableProfilesFn: vi.fn().mockResolvedValue({ items: [], nextCursor: null, total: 0 }),
  resolveAssignableProfileFn: vi.fn().mockResolvedValue(null),
}));

afterEach(cleanup);

function Harness({ kind }: { kind: "override" | "unit" }) {
  const [open, setOpen] = useState(false);
  return (
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <button onClick={() => setOpen(true)}>Open {kind}</button>
      <button>Outside action</button>
      {kind === "override" ? (
        <PermissionOverrideDialog
          open={open}
          profileId="profile-1"
          profileName="Ada Wong"
          canCreateOverride
          onOpenChange={setOpen}
          onSubmit={vi.fn()}
        />
      ) : open ? (
        <OrganizationUnitDialog
          open
          kind="team"
          users={[]}
          onOpenChange={setOpen}
          onSubmit={vi.fn()}
        />
      ) : null}
    </QueryClientProvider>
  );
}

describe.each([
  ["override", "Ada Wong"],
  ["unit", "Create working team"],
] as const)("%s dialog keyboard", (kind, title) => {
  it("names the dialog, moves focus inside, traps Tab and returns focus on Escape", async () => {
    const actor = userEvent.setup();
    render(<Harness kind={kind} />);
    const trigger = screen.getByRole("button", { name: "Open " + kind });
    await actor.click(trigger);

    const dialog = screen.getByRole("dialog", { name: title });
    expect(dialog.getAttribute("aria-modal") ?? "true").toBe("true");
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    for (let index = 0; index < 20; index++) {
      await actor.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    for (let index = 0; index < 20; index++) {
      await actor.tab({ shift: true });
      expect(dialog.contains(document.activeElement)).toBe(true);
    }

    await actor.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
