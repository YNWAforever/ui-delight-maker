// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { searchWorkspaceMock, navigateMock } = vi.hoisted(() => ({
  searchWorkspaceMock: vi.fn(),
  navigateMock: vi.fn(),
}));

vi.mock("@/server-functions/search", () => ({ searchWorkspace: searchWorkspaceMock }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigateMock }));

import { GlobalSearch } from "../global-search";

afterEach(() => cleanup());

describe("GlobalSearch", () => {
  it("searches only after three meaningful characters", async () => {
    searchWorkspaceMock.mockResolvedValue([]);
    render(<GlobalSearch />);
    const input = screen.getByRole("combobox", { name: "Search workspace" });

    await userEvent.type(input, "Ac");
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(searchWorkspaceMock).not.toHaveBeenCalled();

    await userEvent.type(input, "me");
    await waitFor(() => expect(searchWorkspaceMock).toHaveBeenCalledTimes(1));
    expect(searchWorkspaceMock).toHaveBeenCalledWith({ data: { query: "Acme", limit: 20 } });
  });
});

describe("GlobalSearch combobox semantics", () => {
  const results = [
    { type: "lead", id: "1", title: "Acme Lead", subtitle: "Lead", href: "/leads/1" },
    { type: "client", id: "2", title: "Acme Client", subtitle: "Client", href: "/clients/2" },
  ];

  it("exposes a combobox whose active descendant follows the arrow keys", async () => {
    searchWorkspaceMock.mockResolvedValue(results);
    const actor = userEvent.setup();
    render(<GlobalSearch />);
    const input = screen.getByRole("combobox", { name: "Search workspace" });
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(input.getAttribute("aria-autocomplete")).toBe("list");

    await actor.type(input, "Acme");
    const listbox = await screen.findByRole("listbox", { name: "Search results" });
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-controls")).toBe(listbox.id);

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(input.getAttribute("aria-activedescendant")).toBe(options[0].id);
    expect(options[0].getAttribute("aria-selected")).toBe("true");

    await actor.keyboard("{ArrowDown}");
    expect(input.getAttribute("aria-activedescendant")).toBe(options[1].id);
    expect(options[1].getAttribute("aria-selected")).toBe("true");
    expect(options[0].getAttribute("aria-selected")).toBe("false");
    expect(document.activeElement).toBe(input);

    await actor.keyboard("{ArrowUp}");
    expect(input.getAttribute("aria-activedescendant")).toBe(options[0].id);

    await actor.keyboard("{Escape}");
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("announces an empty result set in a status region", async () => {
    searchWorkspaceMock.mockResolvedValue([]);
    const actor = userEvent.setup();
    render(<GlobalSearch />);
    await actor.type(screen.getByRole("combobox", { name: "Search workspace" }), "Nothing");
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain('No results for "Nothing"'),
    );
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("expands the mobile panel, focuses the field and returns focus on Escape", async () => {
    searchWorkspaceMock.mockResolvedValue([]);
    const actor = userEvent.setup();
    render(<GlobalSearch iconOnly />);
    const toggle = screen.getByRole("button", { name: "Search" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    await actor.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const input = screen.getByRole("combobox", { name: "Search workspace" });
    const controlled = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
    expect(controlled?.contains(input)).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(input));

    await actor.keyboard("{Escape}");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
  });
});
