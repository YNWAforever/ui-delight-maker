// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

const { getInvitationLandingStateMock, acceptUserInvitationMock, redirectMock } = vi.hoisted(
  () => ({
    getInvitationLandingStateMock: vi.fn(),
    acceptUserInvitationMock: vi.fn(),
    redirectMock: vi.fn((options: unknown) => ({ ...(options as object), isRedirect: true })),
  }),
);

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: (path: string) => (options: object) => ({
    path,
    options,
    useLoaderData: vi.fn(),
    useParams: vi.fn(),
  }),
  Link: () => null,
  redirect: redirectMock,
}));

vi.mock("@/server-functions/admin-invitations", () => ({
  getInvitationLandingState: getInvitationLandingStateMock,
  acceptUserInvitation: acceptUserInvitationMock,
}));

import { Route as InvitationRoute } from "../invite.$token";
import { Route as InvitationCompletionRoute } from "../invite.$token.complete";

describe("invitation activation routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getInvitationLandingStateMock.mockResolvedValue({
      state: "ready",
      preview: {
        email: "person@example.com",
        intendedRole: "sales",
        expiresAt: "2026-07-23T00:00:00.000Z",
        status: "pending",
      },
    });
    acceptUserInvitationMock.mockResolvedValue({
      id: "profile-1",
      status: "active",
    });
  });

  it("loads a safe preview and converts invalid tokens into a non-sensitive state", async () => {
    const loader = InvitationRoute.options.loader as unknown as (context: {
      params: { token: string };
    }) => Promise<unknown>;

    await expect(loader({ params: { token: "raw-token" } })).resolves.toEqual({
      state: "ready",
      preview: {
        email: "person@example.com",
        intendedRole: "sales",
        expiresAt: "2026-07-23T00:00:00.000Z",
        status: "pending",
      },
    });

    getInvitationLandingStateMock.mockRejectedValueOnce(new Error("database detail"));
    await expect(loader({ params: { token: "bad-token" } })).resolves.toEqual({
      state: "unavailable",
    });
  });

  it.each(["expired", "used"] as const)("keeps %s invitation copy distinct", async (state) => {
    const loader = InvitationRoute.options.loader as unknown as (context: {
      params: { token: string };
    }) => Promise<unknown>;
    getInvitationLandingStateMock.mockResolvedValueOnce({ state });
    await expect(loader({ params: { token: "raw-token" } })).resolves.toEqual({ state });
  });

  it("returns legacy completion links to the activation page without accepting them on GET", () => {
    const loader = InvitationCompletionRoute.options.loader as unknown as (context: {
      params: { token: string };
    }) => never;

    expect(() => loader({ params: { token: "raw-token" } })).toThrow(
      expect.objectContaining({
        to: "/invite/$token",
        params: { token: "raw-token" },
        isRedirect: true,
      }),
    );
    expect(acceptUserInvitationMock).not.toHaveBeenCalled();
  });
});
