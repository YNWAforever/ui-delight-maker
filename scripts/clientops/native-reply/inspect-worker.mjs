import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

// Use the pinned worker's own execution serializer. Saved input headers and draft text stay in SQLite.
const workerRequire = createRequire("/usr/local/lib/node_modules/n8n/package.json");
const { parse } = workerRequire("flatted");
const db = new DatabaseSync("/home/node/.n8n/database.sqlite", { readOnly: true });
const workflowId = "clientopsSandboxReply";
const [webhook, ...extraHooks] = db.prepare("SELECT * FROM webhook_entity").all();
assert.equal(extraHooks.length, 0);
assert.equal(webhook?.workflowId, workflowId);
assert.equal(webhook.method, "POST");
assert.match(webhook.webhookPath, /^[\w/-]+$/);

function readExecution(row) {
  assert.equal(row.status, "success", `Native execution ${row.id} ended with ${row.status}`);
  assert.equal(row.mode, "webhook");
  const { resultData } = parse(row.data);
  const steps = resultData.runData;
  assert.equal(steps["OpenRouter Request"], undefined, "Unexpected provider request");
  assert.equal(resultData.lastNodeExecuted, "Respond To Webhook");
  const output = (name) => steps[name][0].data.main[0][0].json;
  const trigger = output("Validate Trigger");
  const resolved = output("Resolve Output");
  assert.equal(trigger.workflow_type, "draft_reply");
  assert.equal(resolved.execution_metadata.source, "deterministic_fallback");
  assert.equal(resolved.execution_metadata.workerExecutionId, String(row.id));
  const callback = output("Writeback");
  assert.equal(callback.ok, true);
  return {
    workerExecutionId: String(row.id),
    leadId: trigger.lead_id,
    runId: trigger.agent_run_id,
    attemptId: trigger.attempt_id,
    reviewApprovalId: callback.approval_id,
    source: resolved.execution_metadata.source,
  };
}

if (process.argv[2] === "webhook") {
  console.log(JSON.stringify(`/webhook/${webhook.webhookPath}`));
} else if (process.argv[2] === "diagnostic") {
  const knownNodes = new Set(
    JSON.parse(readFileSync("/fixture/reply.json", "utf8")).nodes.map((n) => n.name),
  );
  const rows = db
    .prepare(
      `SELECT e.id, e.status, d.data FROM execution_entity e
    LEFT JOIN execution_data d ON d.executionId=e.id ORDER BY e.id`,
    )
    .all();
  console.log(
    JSON.stringify(
      rows.map((row) => {
        const result = row.data ? parse(row.data).resultData : null;
        const node = result?.error?.node?.name ?? result?.lastNodeExecuted;
        return { execution: row.id, status: row.status, node: knownNodes.has(node) ? node : null };
      }),
    ),
  );
} else {
  const buffer = readFileSync("/fixture/reply.json");
  const exported = JSON.parse(buffer);
  const active = db
    .prepare(
      `SELECT h.versionId, h.nodes, h.connections, h.settings FROM workflow_entity w
      JOIN workflow_history h ON h.versionId=w.activeVersionId AND h.workflowId=w.id
      WHERE w.id=? AND w.active=1`,
    )
    .get(workflowId);
  assert.ok(active, "The published workflow is missing");
  assert.deepEqual(
    JSON.parse(active.nodes),
    exported.nodes,
    "Published nodes differ from the export",
  );
  assert.deepEqual(JSON.parse(active.connections), exported.connections);
  // The 2.49.9 importer persists the export's executionOrder under its canonical engineType key.
  const { executionOrder, ...exportedSettings } = exported.settings;
  assert.equal(executionOrder, "v1");
  assert.deepEqual(JSON.parse(active.settings), {
    ...exportedSettings,
    engineType: executionOrder,
  });
  const executions =
    db.prepare(`SELECT e.id, e.workflowId, e.mode, e.status, e.workflowVersionId, d.data
      FROM execution_entity e LEFT JOIN execution_data d ON d.executionId=e.id ORDER BY e.id`);
  // Respond To Webhook can reply before n8n finishes saving the execution.
  let rows = executions.all();
  const deadline = Date.now() + 15_000;
  while (rows.some((e) => e.status === "running" || e.status === "new") && Date.now() < deadline) {
    await delay(250);
    rows = executions.all();
  }
  for (const row of rows) {
    assert.equal(row.workflowId, workflowId);
    assert.equal(
      row.workflowVersionId,
      active.versionId,
      "Execution used another workflow version",
    );
  }
  console.log(
    JSON.stringify({
      n8nVersion: workerRequire("./package.json").version,
      workflowId,
      publishedVersionId: active.versionId,
      workflowSha256: createHash("sha256").update(buffer).digest("hex"),
      registeredWebhookPath: `/webhook/${webhook.webhookPath}`,
      executions: rows.map(readExecution),
    }),
  );
}
