import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const root = fileURLToPath(new URL("../../", import.meta.url));
const project = `clientops-reply-${randomUUID()}`;
const receiptDir = join(root, ".tanstack", "native-reply", project);
const composeFile = join(root, "scripts/clientops/native-reply/compose.yaml");
const compose = ["compose", "--project-name", project, "--file", composeFile];
const env = {
  ...process.env,
  REPLY_EVIDENCE_DIR: receiptDir,
  REPLY_TEST_SECRET: randomBytes(24).toString("hex"),
  REPLY_WORKFLOW_TOKEN: randomBytes(32).toString("hex"),
};
const options = { cwd: root, env, encoding: "utf8" } as const;

function run(...args: string[]) {
  execFileSync("docker", [...compose, ...args], { ...options, stdio: "inherit" });
}
function inspectWorker(mode: "webhook" | "executions" | "diagnostic"): unknown {
  const output = execFileSync(
    "docker",
    [...compose, "exec", "-T", "worker", "node", "/rehearsal/inspect-worker.mjs", mode],
    options,
  );
  return JSON.parse(output);
}
function git(...args: string[]) {
  return execFileSync("git", args, options).trim();
}

const origin =
  process.env.DOCKER_CONTEXT || !process.env.DOCKER_HOST
    ? execFileSync(
        "docker",
        ["context", "inspect", "--format", '{{(index .Endpoints "docker").Host}}'],
        options,
      ).trim()
    : process.env.DOCKER_HOST;
assert.match(
  origin,
  /^(unix:|npipe:|tcp:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$)/,
  "A local Docker engine is required",
);

const bound = z.object({
  workerExecutionId: z.string().regex(/^\d+$/),
  leadId: z.uuid(),
  runId: z.uuid(),
  attemptId: z.uuid(),
  reviewApprovalId: z.uuid(),
  source: z.literal("deterministic_fallback"),
});
const workerReceipt = z.object({
  n8nVersion: z.literal("2.49.9"),
  workflowId: z.literal("clientopsSandboxReply"),
  publishedVersionId: z.uuid(),
  workflowSha256: z.string().regex(/^[a-f\d]{64}$/),
  registeredWebhookPath: z.string(),
  executions: z.array(bound).length(2),
});

// The shared evidence format admits only identifiers, known milestones and verdict flags.
const caseReceipt = z.object({
  case: z.enum(["accept_edit", "rejected_dispatch", "rejected_review"]),
  proposalId: z.uuid(),
  reviewApprovalId: z.uuid().nullable(),
  leadId: z.uuid(),
  runId: z.uuid().nullable(),
  attemptId: z.uuid().nullable(),
  workerExecutionId: z.string().regex(/^\d+$/).nullable(),
  source: z.literal("deterministic_fallback").nullable(),
  mcpToolCallId: z.uuid(),
  mcpTraceId: z.uuid(),
  states: z.object({
    dispatch: z.literal("received").nullable(),
    run: z.literal("completed").nullable(),
    review: z.enum(["approved", "rejected"]).nullable(),
  }),
  finalDraftEdited: z.boolean().nullable(),
});

mkdirSync(receiptDir, { recursive: true });
const appRevision = git("rev-parse", "HEAD");
const worktreeClean = git("status", "--porcelain").length === 0;
console.log(`Local rehearsal ${project}`);
try {
  run("build", "--quiet", "runner");
  run("up", "--detach", "--wait", "--wait-timeout", "360", "worker");
  const path = z
    .string()
    .regex(/^\/webhook\/[\w/-]+$/)
    .parse(inspectWorker("webhook"));
  run(
    "run",
    "--rm",
    "--no-deps",
    "-e",
    `N8N_SANDBOX_DRAFT_REPLY_WEBHOOK_URL=http://127.0.0.1:5678${path}`,
    "runner",
  );
  const native = workerReceipt.parse(inspectWorker("executions"));
  const { cases } = z
    .object({
      status: z.literal("pass"),
      zeroHandoffs: z.literal(true),
      cases: z.array(caseReceipt).length(3),
    })
    .parse(JSON.parse(readFileSync(join(receiptDir, "app.json"), "utf8")));
  assert.deepEqual(cases.map((c) => c.case).sort(), [
    "accept_edit",
    "rejected_dispatch",
    "rejected_review",
  ]);
  for (const key of ["proposalId", "leadId", "mcpToolCallId", "mcpTraceId"] as const) {
    assert.equal(new Set(cases.map((c) => c[key])).size, cases.length, `Cases share ${key}`);
  }
  const verified = new Set<string>();
  for (const item of cases) {
    if (item.case === "rejected_dispatch") {
      assert.deepEqual(item.states, { dispatch: null, run: null, review: null });
      for (const key of [
        "runId",
        "attemptId",
        "reviewApprovalId",
        "workerExecutionId",
        "source",
        "finalDraftEdited",
      ] as const) {
        assert.equal(item[key], null, `Rejected dispatch has ${key}`);
      }
      continue;
    }
    const accepted = item.case === "accept_edit";
    assert.equal(item.finalDraftEdited, accepted);
    assert.deepEqual(item.states, {
      dispatch: "received",
      run: "completed",
      review: accepted ? "approved" : "rejected",
    });
    const record = bound.parse(item);
    const execution = native.executions.find(
      (e) => e.workerExecutionId === record.workerExecutionId,
    );
    assert.deepEqual(record, execution, `ClientOps and n8n disagree for ${item.case}`);
    verified.add(record.workerExecutionId);
  }
  assert.equal(verified.size, native.executions.length);
  assert.equal(appRevision, git("rev-parse", "HEAD"), "Checkout changed during execution");
  const receipt = {
    kind: "clientops-local-native-reply-v1",
    appRevision,
    worktreeClean: worktreeClean && git("status", "--porcelain").length === 0,
    client: "local MCP integration client",
    reviewers: "synthetic test identities",
    verifiedAt: new Date().toISOString(),
    worker: {
      n8nVersion: native.n8nVersion,
      workflowId: native.workflowId,
      publishedVersionId: native.publishedVersionId,
      workflowSha256: native.workflowSha256,
      registeredWebhookPath: native.registeredWebhookPath,
      executionCount: verified.size,
      providerCalls: 0,
    },
    customerHandoffs: 0,
    cases,
  };
  writeFileSync(join(receiptDir, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n", {
    flag: "wx",
  });
  console.log(
    `Verified ${verified.size} native executions. Receipt: ${join(receiptDir, "receipt.json")}`,
  );
} catch (error) {
  try {
    console.error("Recorded n8n executions", inspectWorker("diagnostic"));
  } catch {
    console.error("The native execution store was unavailable.");
  }
  throw error;
} finally {
  // The project ID is unique to this invocation. Its containers and volumes hold synthetic inputs.
  run("down", "--volumes", "--remove-orphans");
}
