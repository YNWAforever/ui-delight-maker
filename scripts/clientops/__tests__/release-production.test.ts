import { describe, expect, it } from "vitest";

import {
  HOLD_COMMAND,
  PROJECT_ID,
  ReleaseError,
  assertHold,
  assertRebuildTarget,
  assertReviewedTree,
  readReleaseConfig,
  runRelease,
  waitForServedSha,
  type ReleaseIo,
} from "../release-production";

const SHA = "f75ab0a7e2228a471a0416531390d5fe23786e61";
const DEPLOYMENT = "dpl_5Z85FT2mLExtUxRn2AZGVPEENmpJ";

function makeIo(overrides: Partial<ReleaseIo> & { head?: string; dirty?: string } = {}) {
  const calls: { command: string; args: string[] }[] = [];
  const cleanupCalls: number[] = [];
  const io: ReleaseIo = {
    exec: (command, args) => {
      calls.push({ command, args });
      if (command === "git" && args[0] === "rev-parse") return overrides.head ?? SHA;
      if (command === "git" && args[0] === "status") return overrides.dirty ?? "";
      return "";
    },
    fetchJson: async (url) => {
      if (url.startsWith("vercel:deployments/")) {
        return { id: DEPLOYMENT, projectId: PROJECT_ID, meta: { githubCommitSha: SHA } };
      }
      if (url.startsWith("vercel:projects/")) {
        return { id: PROJECT_ID, commandForIgnoringBuildStep: HOLD_COMMAND };
      }
      return { commitSha: SHA };
    },
    sleep: async () => {},
    now: () => 1,
    writeTemp: (contents) => ({
      path: `/tmp/body-${cleanupCalls.length}.json`,
      cleanup: () => cleanupCalls.push(contents.length),
    }),
    ...overrides,
  };
  return { io, calls, cleanupCalls };
}

const mutations = (calls: { command: string; args: string[] }[]) =>
  calls.filter((call) => call.command === "vercel" && call.args[0] !== "api?read");

describe("release configuration", () => {
  it("requires a full sha and a deployment id", () => {
    expect(() => readReleaseConfig({}, [])).toThrow(ReleaseError);
    expect(() => readReleaseConfig({ CLIENTOPS_RELEASE_SHA: "abc" }, [])).toThrow(ReleaseError);
    expect(() =>
      readReleaseConfig({ CLIENTOPS_RELEASE_SHA: SHA, CLIENTOPS_RELEASE_DEPLOYMENT: "nope" }, []),
    ).toThrow(ReleaseError);
  });

  it("accepts a reviewed sha with the dry-run flag", () => {
    const config = readReleaseConfig(
      { CLIENTOPS_RELEASE_SHA: SHA.toUpperCase(), CLIENTOPS_RELEASE_DEPLOYMENT: DEPLOYMENT },
      ["--dry-run"],
    );
    expect(config).toEqual({ sha: SHA, deploymentId: DEPLOYMENT, dryRun: true });
  });
});

describe("release preconditions", () => {
  it("rejects a different HEAD", () => {
    const { io } = makeIo({ head: "0".repeat(40) });
    expect(() => assertReviewedTree(io, SHA)).toThrow(/expected the reviewed commit/);
  });

  it("rejects a dirty tree", () => {
    const { io } = makeIo({ dirty: " M package.json" });
    expect(() => assertReviewedTree(io, SHA)).toThrow(/dirty/);
  });

  it("rejects a deployment for another commit or project", () => {
    expect(() =>
      assertRebuildTarget(
        { id: DEPLOYMENT, projectId: PROJECT_ID, meta: { githubCommitSha: "0".repeat(40) } },
        SHA,
      ),
    ).toThrow(/commit/);
    expect(() =>
      assertRebuildTarget(
        { id: DEPLOYMENT, projectId: "prj_other", meta: { githubCommitSha: SHA } },
        SHA,
      ),
    ).toThrow(/production project/);
  });

  it("requires the exact hold command", () => {
    expect(() => assertHold({ id: PROJECT_ID, commandForIgnoringBuildStep: "" })).toThrow(/hold/);
    expect(() =>
      assertHold({ id: PROJECT_ID, commandForIgnoringBuildStep: HOLD_COMMAND }),
    ).not.toThrow();
  });
});

describe("release execution", () => {
  it("does not mutate anything in a dry run", async () => {
    const { io, calls } = makeIo();
    const result = await runRelease(io, { sha: SHA, deploymentId: DEPLOYMENT, dryRun: true });

    expect(result).toMatchObject({ dryRun: true, holdCleared: false, redeployed: false });
    expect(mutations(calls)).toHaveLength(0);
  });

  it("clears the hold, redeploys, waits for the hash and restores the hold", async () => {
    const { io, calls, cleanupCalls } = makeIo();
    const result = await runRelease(io, { sha: SHA, deploymentId: DEPLOYMENT, dryRun: false });

    expect(result).toMatchObject({
      holdCleared: true,
      redeployed: true,
      servedSha: SHA,
      holdRestored: true,
      smokePassed: true,
    });
    const redeploy = calls.find((call) => call.command === "vercel" && call.args[0] === "redeploy");
    expect(redeploy?.args).toEqual([
      "redeploy",
      DEPLOYMENT,
      "--target",
      "production",
      "--scope",
      "ynwaforevers-projects",
      "--non-interactive",
    ]);
    // The smoke check runs against the served commit before the release reports success.
    const smoke = calls.find(
      (call) => call.command === "bun" && call.args[0] === "scripts/clientops/smoke-production.ts",
    );
    expect(smoke?.args).toEqual([
      "scripts/clientops/smoke-production.ts",
      "--expect",
      SHA,
      "--base",
      "https://ui-delight-maker.vercel.app",
    ]);
    // two hold writes, both cleaned up
    expect(cleanupCalls).toHaveLength(2);
  });

  it("fails the release and restores the hold when the smoke check fails", async () => {
    const { io, calls } = makeIo({
      exec: (command, args) => {
        if (command === "bun") throw new Error("smoke failed: CSP nonce did not rotate");
        if (command === "git" && args[0] === "rev-parse") return SHA;
        if (command === "git" && args[0] === "status") return "";
        calls.push({ command, args });
        return "";
      },
    });

    await expect(
      runRelease(io, { sha: SHA, deploymentId: DEPLOYMENT, dryRun: false }),
    ).rejects.toThrow(/smoke failed/);

    const holdWrites = calls.filter(
      (call) => call.command === "vercel" && call.args.includes("--method"),
    );
    expect(holdWrites.length).toBeGreaterThanOrEqual(1);
  });

  it("restores the hold when the redeploy fails", async () => {
    const { io, calls } = makeIo({
      exec: (command, args) => {
        if (command === "vercel" && args[0] === "redeploy") throw new Error("vercel exploded");
        if (command === "git" && args[0] === "rev-parse") return SHA;
        if (command === "git" && args[0] === "status") return "";
        calls.push({ command, args });
        return "";
      },
    });

    await expect(
      runRelease(io, { sha: SHA, deploymentId: DEPLOYMENT, dryRun: false }),
    ).rejects.toThrow(/vercel exploded/);

    const holdWrites = calls.filter(
      (call) => call.command === "vercel" && call.args.includes("--method"),
    );
    expect(holdWrites.length).toBeGreaterThanOrEqual(1);
  });

  it("restores the hold when clearing it succeeds but the reply is lost", async () => {
    let clears = 0;
    const { io, calls } = makeIo({
      exec: (command, args) => {
        if (command === "git" && args[0] === "rev-parse") return SHA;
        if (command === "git" && args[0] === "status") return "";
        calls.push({ command, args });
        if (command === "vercel" && args.includes("--method") && clears === 0) {
          clears += 1;
          throw new Error("update response lost");
        }
        return "";
      },
    });

    await expect(
      runRelease(io, { sha: SHA, deploymentId: DEPLOYMENT, dryRun: false }),
    ).rejects.toThrow(/update response lost/);

    const holdWrites = calls.filter(
      (call) => call.command === "vercel" && call.args.includes("--method"),
    );
    expect(holdWrites).toHaveLength(2);
  });

  it("fails an otherwise successful release if restoration fails", async () => {
    const { io, cleanupCalls } = makeIo();
    const execute = io.exec;
    io.exec = (command, args) => {
      if (args.includes("--method") && cleanupCalls.length === 1) throw new Error("restore failed");
      return execute(command, args);
    };

    await expect(
      runRelease(io, { sha: SHA, deploymentId: DEPLOYMENT, dryRun: false }),
    ).rejects.toThrow(/restore failed/);
    expect(cleanupCalls).toHaveLength(2);
  });

  it("keeps the original failure if restoring the hold also fails", async () => {
    const { io, cleanupCalls } = makeIo();
    const execute = io.exec;
    io.exec = (command, args) => {
      if (args[0] === "redeploy") throw new Error("redeploy failed");
      if (args.includes("--method") && cleanupCalls.length === 1) throw new Error("restore failed");
      return execute(command, args);
    };

    await expect(
      runRelease(io, { sha: SHA, deploymentId: DEPLOYMENT, dryRun: false }),
    ).rejects.toThrow(/redeploy failed/);
    expect(cleanupCalls).toHaveLength(2);
  });

  it("fails when production never serves the expected sha", async () => {
    const { io } = makeIo({
      fetchJson: async (url) =>
        url.startsWith("vercel:")
          ? {
              id: DEPLOYMENT,
              projectId: PROJECT_ID,
              meta: { githubCommitSha: SHA },
              commandForIgnoringBuildStep: HOLD_COMMAND,
            }
          : { commitSha: "0".repeat(40) },
    });
    await expect(waitForServedSha(io, SHA, { attempts: 2, intervalMs: 0 })).rejects.toThrow(
      /never served/,
    );
  });
});
