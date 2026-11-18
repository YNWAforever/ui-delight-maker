// @vitest-environment jsdom
import type { ComponentType, ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

const emptyPage = { items: [], total: 0, page: 1, limit: 25 };
const setSearch = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    fullPath: "/quotes/new",
    useSearch: () => ({}),
    useLoaderData: () => ({
      bootstrap: {
        leads: emptyPage,
        clients: emptyPage,
        products: emptyPage,
        pricingTemplates: [],
        quoteTemplates: [],
        pdfTemplates: [],
      },
      defaultValidUntil: "2026-12-31",
    }),
    useRouteContext: () => ({ capabilities: ["quotes.create"] }),
  }),
  useNavigate: () => vi.fn(),
  useRouter: () => ({ invalidate: vi.fn() }),
  Link: ({ children }: { children?: ReactNode }) => <a>{children}</a>,
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/hooks/use-quote-reference-data", () => ({
  useQuoteReferenceData: () => ({
    data: emptyPage,
    search: "",
    setSearch,
    page: 1,
    setPage: vi.fn(),
    isFetching: false,
  }),
}));
vi.mock("@/server-functions/clients", () => ({ getClient: vi.fn() }));
vi.mock("@/server-functions/leads", () => ({ getLead: vi.fn() }));
vi.mock("@/server-functions/quotes", () => ({
  createQuote: vi.fn(),
  requestQuoteApproval: vi.fn(),
}));
vi.mock("@/server-functions/quote-workspace", () => ({ getQuoteCreateBootstrap: vi.fn() }));
vi.mock("@/components/sales", () => ({
  WorkspaceHeader: () => <header />,
  ErrorState: () => null,
  StickyActionBar: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

import { Route } from "../quotes.new";

afterEach(cleanup);

describe("quote builder reference search fields", () => {
  it("names the lead and client search inputs for assistive technology", async () => {
    const actor = userEvent.setup();
    const Component = Route.options.component as ComponentType;
    render(<Component />);

    expect(screen.getByLabelText("Search leads").tagName).toBe("INPUT");
    await actor.click(screen.getByRole("button", { name: "From client" }));
    expect(screen.getByLabelText("Search clients").tagName).toBe("INPUT");
  });
});
