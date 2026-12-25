import { describe, expect, it } from "vitest";

import { SmokeError, readSmokeConfig, runSmoke, type SmokeIo } from "../smoke-production";

const SHA = "f75ab0a7e2228a471a0416531390d5fe23786e61";

function headers(values: Record<string, string>) {
  return new Headers(values);
}

function loginResponse(nonce: string, extra: Record<string, string> = {}) {
  return new Response("ok", {
    status: 200,
    headers: headers({
      "content-security-policy": `default-src 'self'; script-src 'self' 'nonce-${nonce}'; frame-ancestors 'none'`,
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
      ...extra,
    }),
  });
}

function redirectResponse(location: string) {
  return new Response(null, { status: 307, headers: headers({ location }) });
}

function makeIo(overrides: Partial<SmokeIo> = {}) {
  const requested: string[] = [];
  let logins = 0;
  const io: SmokeIo = {
    fetch: async (url) => {
      requested.push(url);
      if (url.endsWith("/api/build")) {
        return new Response(JSON.stringify({ commitSha: SHA }), { status: 200 });
      }
      if (url.endsWith("/login/sign-in")) {
        logins += 1;
        return loginResponse(`nonce-${logins}`);
      }
      if (new URL(url).pathname.startsWith("/login")) {
        return new Response("ok", { status: 200 });
      }
      const next = new URL(url).searchParams.get("next") ?? new URL(url).pathname;
      return redirectResponse(`https://app.test/login?next=${encodeURIComponent(next)}`);
    },
    log: () => {},
    ...overrides,
  };
  return { io, requested };
}

describe("smoke configuration", () => {
  it("requires a sha and an https origin", () => {
    expect(() => readSmokeConfig({}, [])).toThrow(SmokeError);
    expect(() => readSmokeConfig({}, ["--expect", SHA, "--base", "http://insecure.test"])).toThrow(
      SmokeError,
    );
  });

  it("reads flags ahead of environment defaults", () => {
    const config = readSmokeConfig(
      { CLIENTOPS_SMOKE_BASE: "https://env.test", CLIENTOPS_EXPECT_SHA: "0".repeat(40) },
      ["--expect", SHA, "--base", "https://flag.test/"],
    );
    expect(config).toEqual({ baseUrl: "https://flag.test", expectedSha: SHA });
  });
});

describe("production smoke", () => {
  it("passes a healthy deployment", async () => {
    const { io, requested } = makeIo();
    const checks = await runSmoke(io, { baseUrl: "https://app.test", expectedSha: SHA });

    expect(checks.every((check) => check.ok)).toBe(true);
    expect(requested).toEqual([
      "https://app.test/api/build",
      "https://app.test/login/sign-in",
      "https://app.test/login/sign-in",
      "https://app.test/quotes",
      "https://app.test/login?next=%2Fquotes",
      "https://app.test/job-sheets",
      "https://app.test/login?next=%2Fjob-sheets",
      "https://app.test/admin",
      "https://app.test/login?next=%2Fadmin",
    ]);
  });

  it("fails when the served commit differs", async () => {
    const { io } = makeIo({
      fetch: async (url) =>
        url.endsWith("/api/build")
          ? new Response(JSON.stringify({ commitSha: "0".repeat(40) }), { status: 200 })
          : url.endsWith("/login/sign-in")
            ? loginResponse(`n-${Math.random()}`)
            : redirectResponse("https://example.test/login"),
    });
    const checks = await runSmoke(io, { baseUrl: "https://app.test", expectedSha: SHA });
    expect(checks.find((check) => check.name === "served commit")?.ok).toBe(false);
  });

  it("fails when the nonce does not rotate", async () => {
    const { io } = makeIo({
      fetch: async (url) =>
        url.endsWith("/api/build")
          ? new Response(JSON.stringify({ commitSha: SHA }), { status: 200 })
          : url.endsWith("/login/sign-in")
            ? loginResponse("fixed")
            : redirectResponse("https://example.test/login"),
    });
    const checks = await runSmoke(io, { baseUrl: "https://app.test", expectedSha: SHA });
    expect(checks.find((check) => check.name === "csp nonce rotates")?.ok).toBe(false);
  });

  it("fails when the policy weakens or a redirect leaves login", async () => {
    const { io } = makeIo({
      fetch: async (url) => {
        if (url.endsWith("/api/build")) {
          return new Response(JSON.stringify({ commitSha: SHA }), { status: 200 });
        }
        if (url.endsWith("/login/sign-in")) {
          return loginResponse(`n-${Math.random()}`, {
            "content-security-policy":
              "default-src 'self'; script-src 'self' 'unsafe-eval'; frame-ancestors 'none'",
          });
        }
        return redirectResponse("https://elsewhere.test/home");
      },
    });
    const checks = await runSmoke(io, { baseUrl: "https://app.test", expectedSha: SHA });
    expect(checks.find((check) => check.name === "no unsafe-eval")?.ok).toBe(false);
    expect(checks.find((check) => check.name === "signed-out redirect /quotes")?.ok).toBe(false);
  });

  it("fails when the second login response is not a successful page", async () => {
    let logins = 0;
    const { io } = makeIo({
      fetch: async (url) => {
        if (url.endsWith("/api/build")) {
          return new Response(JSON.stringify({ commitSha: SHA }), { status: 200 });
        }
        if (url.endsWith("/login/sign-in")) {
          logins += 1;
          return logins === 1 ? loginResponse("nonce-1") : new Response("nope", { status: 500 });
        }
        if (new URL(url).pathname.startsWith("/login")) return new Response("ok", { status: 200 });
        return redirectResponse("https://app.test/login");
      },
    });
    const checks = await runSmoke(io, { baseUrl: "https://app.test", expectedSha: SHA });
    expect(checks.find((check) => check.name === "login responds")?.ok).toBe(false);
  });

  it("fails when a signed-out redirect leaves the deployment or never settles", async () => {
    const foreign = makeIo({
      fetch: async (url) => {
        if (url.endsWith("/api/build")) {
          return new Response(JSON.stringify({ commitSha: SHA }), { status: 200 });
        }
        if (url.endsWith("/login/sign-in")) return loginResponse(`n-${Math.random()}`);
        if (url.startsWith("https://elsewhere.test/")) return new Response("ok", { status: 200 });
        return redirectResponse("https://elsewhere.test/login");
      },
    });
    const foreignChecks = await runSmoke(foreign.io, {
      baseUrl: "https://app.test",
      expectedSha: SHA,
    });
    expect(foreignChecks.find((check) => check.name === "signed-out redirect /quotes")?.ok).toBe(
      false,
    );

    const looping = makeIo({
      fetch: async (url) => {
        if (url.endsWith("/api/build")) {
          return new Response(JSON.stringify({ commitSha: SHA }), { status: 200 });
        }
        if (url.endsWith("/login/sign-in")) return loginResponse(`n-${Math.random()}`);
        return redirectResponse("https://app.test/login?loop=1");
      },
    });
    const loopChecks = await runSmoke(looping.io, {
      baseUrl: "https://app.test",
      expectedSha: SHA,
    });
    expect(loopChecks.find((check) => check.name === "signed-out redirect /quotes")?.ok).toBe(
      false,
    );
  });

  it("rejects a login lookalike and stops before following an off-site hop", async () => {
    const { io } = makeIo();
    const fetchPage = io.fetch;
    const requested: string[] = [];
    io.fetch = async (url, init) => {
      requested.push(url);
      if (url.endsWith("/quotes")) return redirectResponse("/login-error");
      if (url.endsWith("/admin")) return redirectResponse("https://other.test/hop");
      if (url.endsWith("/hop")) return redirectResponse("https://app.test/login");
      return fetchPage(url, init);
    };
    const checks = await runSmoke(io, { baseUrl: "https://app.test", expectedSha: SHA });
    expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual([
      "signed-out redirect /quotes",
      "signed-out redirect /admin",
    ]);
    expect(requested).not.toContain("https://other.test/hop");
  });
});
