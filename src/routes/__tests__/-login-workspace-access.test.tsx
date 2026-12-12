import { describe, expect, it, vi } from "vitest";

const { getCurrentWorkspaceAccessMock, redirectMock } = vi.hoisted(() => ({
  getCurrentWorkspaceAccessMock: vi.fn(),
  redirectMock: vi.fn((options: unknown) => ({ ...(options as object), isRedirect: true })),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: (path: string) => (options: object) => ({ path, options }),
  redirect: redirectMock,
  useRouterState: vi.fn(),
}));
vi.mock("@/server-functions/auth", () => ({
  getCurrentWorkspaceAccess: getCurrentWorkspaceAccessMock,
}));
vi.mock("@/components/auth/login-auth-page", () => ({
  LoginAuthPage: () => null,
}));

import { Route as LoginRoute } from "../login";
import { Route as LoginAuthPathRoute } from "../login.$authPath";

function load(
  route: typeof LoginRoute | typeof LoginAuthPathRoute,
  pathname: string,
  searchStr = "",
) {
  const loader = route.options.loader as (ctx: {
    location: { pathname: string; searchStr: string };
  }) => Promise<unknown>;
  return loader({ location: { pathname, searchStr } });
}

describe("login workspace access loaders", () => {
  it.each([
    ["plain login", LoginRoute],
    ["auth path", LoginAuthPathRoute],
  ])(
    "shows a signed-in no-profile state on %s instead of redirecting back to login",
    async (_, route) => {
      getCurrentWorkspaceAccessMock.mockResolvedValueOnce({ state: "no_profile" });
      await expect(load(route, "/login")).resolves.toEqual({
        state: "no_profile",
      });
      expect(redirectMock).not.toHaveBeenCalled();
      expect(getCurrentWorkspaceAccessMock).toHaveBeenCalledWith();
    },
  );

  it.each([
    [LoginRoute, "/login"],
    [LoginRoute, "/login/sign-in"],
    [LoginAuthPathRoute, "/login/sign-in"],
  ] as const)(
    "lets the pending OAuth request reach the signed-in handoff on %s %s",
    async (route, path) => {
      getCurrentWorkspaceAccessMock.mockResolvedValueOnce({ state: "active" });
      await expect(load(route, path, "?client_id=app&state=x%2By&sig=abc%3D")).resolves.toEqual({
        state: "active",
      });
    },
  );

  it.each([
    [LoginRoute, "/login", ""],
    [LoginRoute, "/login", "?client_id=app"],
    [LoginRoute, "/login", "?client_id=app&sig="],
    [LoginAuthPathRoute, "/login/sign-in", "?redirectTo=%2Fleads"],
    [LoginAuthPathRoute, "/login/reset-password", "?client_id=app&sig=abc"],
  ] as const)("keeps ordinary signed-in redirects on %s %s", async (route, path, search) => {
    getCurrentWorkspaceAccessMock.mockResolvedValueOnce({ state: "active" });
    await expect(load(route, path, search)).rejects.toMatchObject({ to: "/", isRedirect: true });
  });
});
