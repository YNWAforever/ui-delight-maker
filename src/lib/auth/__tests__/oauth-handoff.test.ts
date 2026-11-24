// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  authorizationUrlFrom,
  oauthSignInBody,
  readOAuthQuery,
  resumeOAuthAuthorization,
} from "@/lib/auth/oauth-handoff";

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

describe("OAuth login hand-off", () => {
  it("treats the login page's whole query as the signed authorization request", () => {
    const query = "response_type=code&client_id=abc&scope=openid&sig=xyz%3D";
    window.history.replaceState({}, "", `/login?${query}`);
    expect(readOAuthQuery()).toBe(query);
  });

  it("ignores an ordinary login link", () => {
    window.history.replaceState({}, "", "/login?redirect=%2Fquotes");
    expect(readOAuthQuery()).toBeNull();
    window.history.replaceState({}, "", "/login");
    expect(readOAuthQuery()).toBeNull();
    expect(oauthSignInBody(null)).toEqual({});
  });

  it("adds the query to the sign-in body unchanged", () => {
    expect(oauthSignInBody("client_id=a&sig=b")).toEqual({ oauth_query: "client_id=a&sig=b" });
  });

  it("trusts only a string url in the sign-in response", () => {
    expect(authorizationUrlFrom({ url: "https://client.test/cb?code=x" })).toBe(
      "https://client.test/cb?code=x",
    );
    expect(authorizationUrlFrom({ url: "" })).toBeNull();
    expect(authorizationUrlFrom({ url: 42 })).toBeNull();
    expect(authorizationUrlFrom(null)).toBeNull();
  });

  it("resumes through the same-origin bridge", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ url: "https://client.test/cb?code=x" }), { status: 200 }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(resumeOAuthAuthorization("client_id=a&sig=b")).resolves.toBe(
      "https://client.test/cb?code=x",
    );
    const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/api/oauth/continue");
    expect(JSON.parse(String(init.body))).toEqual({ oauth_query: "client_id=a&sig=b" });
  });

  it("reports no URL when the bridge rejects or fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "nope" }), { status: 403 })),
    );
    await expect(resumeOAuthAuthorization("client_id=a")).resolves.toBeNull();

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    await expect(resumeOAuthAuthorization("client_id=a")).resolves.toBeNull();
  });
});
