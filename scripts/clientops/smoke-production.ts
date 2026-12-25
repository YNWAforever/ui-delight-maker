/**
 * Post-release production smoke.
 *
 * Checks the things a release can silently break without a login: the served commit, the strict
 * nonce CSP (including that the nonce rotates per response), the hardened headers, and that the
 * signed-out area still redirects. No credentials are used and no POST is sent.
 *
 * Usage:
 *   bun scripts/clientops/smoke-production.ts --expect <40-hex> [--base https://?因
 */
import { PRODUCTION_ORIGIN } from "./release-production";

export class SmokeError extends Error {}

export type SmokeConfig = { baseUrl: string; expectedSha: string };

export type SmokeIo = {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  log: (message: string) => void;
};

type Check = { name: string; ok: boolean; detail?: string };

export function readSmokeConfig(
  env: Record<string, string | undefined>,
  argv: string[],
): SmokeConfig {
  const flag = (name: string) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const expectedSha = (flag("--expect") ?? env.CLIENTOPS_EXPECT_SHA ?? "").trim().toLowerCase();
  const baseUrl = (flag("--base") ?? env.CLIENTOPS_SMOKE_BASE ?? PRODUCTION_ORIGIN).replace(
    /\/$/,
    "",
  );

  if (!/^[0-9a-f]{40}$/.test(expectedSha)) {
    throw new SmokeError("an expected 40-character commit sha is required (--expect)");
  }
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "https:") throw new Error("https required");
  } catch {
    throw new SmokeError("--base must be an https origin");
  }
  return { baseUrl, expectedSha };
}

function nonceOf(policy: string | null) {
  return policy?.match(/'nonce-([^']+)'/)?.[1] ?? null;
}

export async function runSmoke(io: SmokeIo, config: SmokeConfig): Promise<Check[]> {
  const checks: Check[] = [];
  const record = (name: string, ok: boolean, detail?: string) => {
    checks.push({ name, ok, detail });
    io.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? `: ${detail}` : ""}`);
  };

  const build = await io.fetch(`${config.baseUrl}/api/build`, {
    cache: "no-store",
    redirect: "manual",
  });
  const buildBody = (await build.json().catch(() => null)) as { commitSha?: string } | null;
  record(
    "served commit",
    build.status === 200 && buildBody?.commitSha === config.expectedSha,
    `got ${buildBody?.commitSha ?? `HTTP ${build.status}`}`,
  );

  const first = await io.fetch(`${config.baseUrl}/login/sign-in`, { redirect: "manual" });
  const second = await io.fetch(`${config.baseUrl}/login/sign-in`, { redirect: "manual" });
  const firstPolicy = first.headers.get("content-security-policy");
  const secondPolicy = second.headers.get("content-security-policy");
  const firstNonce = nonceOf(firstPolicy);
  const secondNonce = nonceOf(secondPolicy);

  record(
    "login responds",
    first.status === 200 && second.status === 200,
    `HTTP ${first.status}/${second.status}`,
  );
  record("csp nonce present", Boolean(firstNonce) && Boolean(secondNonce));
  record("csp nonce rotates", Boolean(firstNonce) && firstNonce !== secondNonce);
  record("no unsafe-eval", !/unsafe-eval/.test(firstPolicy ?? ""));
  record(
    "permissions policy hardened",
    /camera=\(\)/.test(first.headers.get("permissions-policy") ?? ""),
  );

  const expectedOrigin = new URL(config.baseUrl).origin;
  for (const path of ["/quotes", "/job-sheets", "/admin"]) {
    // Routes first canonicalise to their own URL (adding default query) and then redirect to
    // /login, so a single manual hop would mistake the canonicalisation for a broken guard.
    let url = `${config.baseUrl}${path}`;
    let status = 0;
    let settled = false;
    for (let hop = 0; hop < 4; hop += 1) {
      const response = await io.fetch(url, { redirect: "manual" });
      status = response.status;
      const next = response.headers.get("location");
      if (status < 300 || status >= 400 || !next) {
        settled = true;
        break;
      }
      const destination = new URL(next, url);
      if (destination.origin !== expectedOrigin) break;
      url = destination.toString();
    }
    const pathname = new URL(url).pathname.replace(/\/$/, "");
    record(
      `signed-out redirect ${path}`,
      settled && status === 200 && (pathname === "/login" || pathname === "/login/sign-in"),
      `ended at ${status} ${url}`,
    );
  }

  return checks;
}

const isEntryPoint = (import.meta as { main?: boolean }).main === true;
if (isEntryPoint) {
  const config = readSmokeConfig(process.env, process.argv.slice(2));
  runSmoke({ fetch, log: (message) => console.log(message) }, config)
    .then((checks) => {
      const failed = checks.filter((check) => !check.ok);
      console.log(JSON.stringify({ failed: failed.length, checks }));
      if (failed.length) process.exitCode = 1;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
