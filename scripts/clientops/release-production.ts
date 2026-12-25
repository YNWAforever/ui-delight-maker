/**
 * Production release driver.
 *
 * Encodes the manual procedure that released `0e0074a` and `f75ab0a`: clear the production
 * build hold, rebuild the git-sourced deployment for the reviewed commit, wait for the public
 * `/api/build` hash to match, then restore the hold — always, including on failure.
 *
 * Scope is deliberately narrow: this script does not migrate, seed, or upload local files. The
 * database work is a separate approved operation, and the build stays source-only.
 *
 * Usage, from a clean checkout of the reviewed commit and an authenticated Vercel CLI:
 *   CLIENTOPS_RELEASE_SHA=<40-hex> \
 *   CLIENTOPS_RELEASE_DEPLOYMENT=dpl_… \
 *   bun scripts/clientops/release-production.ts [--dry-run]
 *
 * Every step prints, and the last line is one JSON object for the release ticket.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const PROJECT_ID = "prj_28RsIf31nvcD0YS3UIQqdnvJlHki";
export const PRODUCTION_ORIGIN = "https://ui-delight-maker.vercel.app";
export const SCOPE = "ynwaforevers-projects";
export const HOLD_COMMAND = 'if [ "$VERCEL_ENV" = "production" ]; then exit 0; else exit 1; fi';

export type ReleaseConfig = { sha: string; deploymentId: string; dryRun: boolean };

export type ReleaseIo = {
  /** Run a CLI command and return stdout; must throw on a non-zero exit. */
  exec: (command: string, args: string[]) => string;
  /** GET a public JSON endpoint (used only for `/api/build`). */
  fetchJson: (url: string) => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Write a temporary JSON body and return its path; `cleanup` removes it. */
  writeTemp: (contents: string) => { path: string; cleanup: () => void };
};

export class ReleaseError extends Error {}

const VERCEL = "vercel";
const scopeArgs = ["--scope", SCOPE, "--non-interactive"];

export function readReleaseConfig(
  env: Record<string, string | undefined>,
  argv: string[],
): ReleaseConfig {
  const sha = (env.CLIENTOPS_RELEASE_SHA ?? "").trim().toLowerCase();
  const deploymentId = (env.CLIENTOPS_RELEASE_DEPLOYMENT ?? "").trim();

  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new ReleaseError("CLIENTOPS_RELEASE_SHA must be a full 40-character commit sha");
  }
  if (!/^dpl_[A-Za-z0-9]+$/.test(deploymentId)) {
    throw new ReleaseError("CLIENTOPS_RELEASE_DEPLOYMENT must be a Vercel deployment id");
  }
  return { sha, deploymentId, dryRun: argv.includes("--dry-run") };
}

export function assertReviewedTree(io: ReleaseIo, sha: string) {
  const head = io.exec("git", ["rev-parse", "HEAD"]).trim();
  if (head !== sha) {
    throw new ReleaseError(
      `HEAD is ${head.slice(0, 7)}, expected the reviewed commit ${sha.slice(0, 7)}`,
    );
  }
  if (io.exec("git", ["status", "--porcelain"]).trim()) {
    throw new ReleaseError("working tree is dirty; release only from a clean reviewed commit");
  }
}

export function assertRebuildTarget(deployment: unknown, sha: string) {
  const record = deployment as {
    id?: string;
    projectId?: string;
    meta?: { githubCommitSha?: string };
  };
  if (!record?.id || record.projectId !== PROJECT_ID) {
    throw new ReleaseError("deployment does not belong to the production project");
  }
  if (record.meta?.githubCommitSha !== sha) {
    throw new ReleaseError("deployment commit does not match the reviewed sha");
  }
}

export function assertHold(project: unknown) {
  const record = project as { id?: string; commandForIgnoringBuildStep?: string | null };
  if (record?.id !== PROJECT_ID) {
    throw new ReleaseError("project metadata does not match the production project");
  }
  if (record.commandForIgnoringBuildStep !== HOLD_COMMAND) {
    throw new ReleaseError("the production build hold is not in its expected state");
  }
}

export function servedSha(payload: unknown) {
  const record = payload as { commitSha?: unknown };
  return typeof record?.commitSha === "string" ? record.commitSha : null;
}

export async function waitForServedSha(
  io: ReleaseIo,
  expected: string,
  { attempts = 30, intervalMs = 3000 } = {},
): Promise<string> {
  let last: string | null = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      last = servedSha(await io.fetchJson(`${PRODUCTION_ORIGIN}/api/build?verify=${io.now()}`));
    } catch {
      last = null;
    }
    if (last === expected) return last;
    if (attempt < attempts - 1) await io.sleep(intervalMs);
  }
  throw new ReleaseError(
    `production never served ${expected.slice(0, 7)} (last seen: ${last ?? "unreachable"})`,
  );
}

export type ReleaseResult = {
  dryRun: boolean;
  sha: string;
  deploymentId: string;
  holdCleared: boolean;
  redeployed: boolean;
  servedSha: string | null;
  holdRestored: boolean;
  smokePassed: boolean;
};

function setHold(io: ReleaseIo, command: string) {
  const body = io.writeTemp(JSON.stringify({ commandForIgnoringBuildStep: command }));
  try {
    io.exec(VERCEL, [
      "api",
      `/v9/projects/${PROJECT_ID}`,
      "--method",
      "PATCH",
      "--input",
      body.path,
      "--raw",
      "--silent",
      ...scopeArgs,
    ]);
  } finally {
    body.cleanup();
  }
}

export async function runRelease(io: ReleaseIo, config: ReleaseConfig): Promise<ReleaseResult> {
  const { sha, deploymentId, dryRun } = config;
  assertReviewedTree(io, sha);

  const deployment = await io.fetchJson(`vercel:deployments/${deploymentId}`);
  assertRebuildTarget(deployment, sha);
  const project = await io.fetchJson(`vercel:projects/${PROJECT_ID}`);
  assertHold(project);

  const result: ReleaseResult = {
    dryRun,
    sha,
    deploymentId,
    holdCleared: false,
    redeployed: false,
    servedSha: null,
    holdRestored: false,
    smokePassed: false,
  };

  if (dryRun) {
    console.log(
      JSON.stringify({
        ...result,
        plan: [
          "clear hold",
          "redeploy git source",
          "verify /api/build",
          "run smoke",
          "restore hold",
        ],
      }),
    );
    return result;
  }

  let failure: { error: unknown } | undefined;
  try {
    setHold(io, "");
    result.holdCleared = true;
    io.exec(VERCEL, ["redeploy", deploymentId, "--target", "production", ...scopeArgs]);
    result.redeployed = true;
    result.servedSha = await waitForServedSha(io, sha);
    // A release is not done when the hash matches: the strict headers, the rotating nonce and the
    // signed-out guards must still hold. Failing here rolls the report back to "failed" and the
    // hold is restored in `finally`, so a broken deployment is never left unguarded.
    io.exec("bun", [
      "scripts/clientops/smoke-production.ts",
      "--expect",
      sha,
      "--base",
      PRODUCTION_ORIGIN,
    ]);
    result.smokePassed = true;
  } catch (error) {
    failure = { error };
  } finally {
    try {
      setHold(io, HOLD_COMMAND);
      result.holdRestored = true;
    } catch (error) {
      failure ??= { error };
    }
    console.log(JSON.stringify(result));
  }
  if (failure) {
    console.error(
      result.holdRestored
        ? "release failed; the hold was restored"
        : "release failed; verify the production build hold immediately",
    );
    throw failure.error;
  }

  return result;
}

export function createReleaseIo(): ReleaseIo {
  return {
    exec: (command, args) =>
      execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }),
    fetchJson: (url) => {
      const target = url.startsWith("vercel:")
        ? `https://api.vercel.com/${url.slice("vercel:".length)}`
        : url;
      if (target.startsWith("https://api.vercel.com/")) {
        // Operator-authenticated data comes from the CLI, never from a token in this process.
        const json = execFileSync(
          VERCEL,
          ["api", new URL(target).pathname, "--raw", ...scopeArgs],
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "inherit"],
          },
        );
        return Promise.resolve(JSON.parse(json));
      }
      return fetch(target, { cache: "no-store", redirect: "error" }).then((response) => {
        if (!response.ok) throw new ReleaseError(`request failed with ${response.status}`);
        return response.json();
      });
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    writeTemp: (contents) => {
      const directory = mkdtempSync(join(tmpdir(), "clientops-release-"));
      const path = join(directory, "body.json");
      writeFileSync(path, contents, { mode: 0o600 });
      return { path, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
    },
  };
}

const isEntryPoint = (import.meta as { main?: boolean }).main === true;
if (isEntryPoint) {
  const config = readReleaseConfig(process.env, process.argv.slice(2));
  runRelease(createReleaseIo(), config).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
