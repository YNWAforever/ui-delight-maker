import { describe, expect, it } from "vitest";

import { OAuthPageError, forwardOAuthPageAction } from "@/server/mcp/oauth-pages.server";

const CONFIG = {
  issuer: "https://probe.neonauth.example.test/neondb/auth",
  resource: "https://app.example.test/api/mcp",
  baseUrl: "https://app.example.test",
};

function stub(fetchImpl: (url: string, init: RequestInit) => Promise<Response>) {
  return { config: CONFIG, cookie: "session=abc", fetch: fetchImpl };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

describe("OAuth page transitions", () => {
  it("resumes a pending authorization with the selected flag", async () => {
    let seen: { url?: string; body?: unknown; headers?: HeadersInit } = {};
    const result = await forwardOAuthPageAction("continue", {
      body: { oauth_query: "client_id=a&state=b" },
      ...stub(async (url, init) => {
        seen = { url, body: JSON.parse(String(init.body)), headers: init.headers };
        return json({ redirect: true, url: "https://app.example.test/auth/consent?x=1" });
      }),
    });

    expect(result.url).toContain("/auth/consent");
    expect(seen.url).toBe(`${CONFIG.issuer}/oauth2/continue`);
    expect(seen.body).toEqual({ selected: true, oauth_query: "client_id=a&state=b" });
    expect(new Headers(seen.headers).get("cookie")).toBe("session=abc");
    expect(new Headers(seen.headers).get("origin")).toBe(CONFIG.baseUrl);
  });

  it("forwards an explicit denial for the consent decision", async () => {
    let body: unknown = null;
    await forwardOAuthPageAction("consent", {
      body: { accept: false, oauth_query: "client_id=a" },
      ...stub(async (_url, init) => {
        body = JSON.parse(String(init.body));
        return json({ redirect: true, url: "https://client.example.test/cb?error=access_denied" });
      }),
    });
    expect(body).toEqual({ accept: false, oauth_query: "client_id=a" });
  });

  it("treats a missing authorization query as a bad request", async () => {
    await expect(
      forwardOAuthPageAction("consent", { body: {}, ...stub(async () => json({})) }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("refuses to run when OAuth is not configured", async () => {
    await expect(
      forwardOAuthPageAction("consent", {
        body: { oauth_query: "a=b" },
        config: null,
        cookie: null,
        fetch: async () => json({}),
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("maps an upstream rejection to its status and a 5xx to 502", async () => {
    await expect(
      forwardOAuthPageAction("continue", {
        body: { oauth_query: "a=b" },
        ...stub(async () => json({ error: "nope" }, 403)),
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      forwardOAuthPageAction("continue", {
        body: { oauth_query: "a=b" },
        ...stub(async () => json({ error: "down" }, 503)),
      }),
    ).rejects.toMatchObject({ status: 502 });
  });

  it("fails when the upstream returns no redirect url", async () => {
    await expect(
      forwardOAuthPageAction("continue", {
        body: { oauth_query: "a=b" },
        ...stub(async () => json({ redirect: true })),
      }),
    ).rejects.toBeInstanceOf(OAuthPageError);
  });
});
