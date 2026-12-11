import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Redacted evidence for the native governed-reply rehearsal.
 *
 * This module is deliberately dependency-free and never imports application code: it is the
 * boundary between the native Vitest scenario and whatever publishes the receipt. The receipt
 * holds ids, raw database states and check names only — never a bearer token, the workflow token,
 * a database URL or customer/user draft text. `status` is the scenario's single explicit
 * pass/fail signal; `checks` lists the invariants that were directly asserted.
 */

export const REPLY_REHEARSAL_KIND = "governed-reply-native-rehearsal";
export const REPLY_REHEARSAL_SCHEMA_VERSION = 1;

export type RehearsalStates = {
  /** `governed_reply_dispatches.state`, or null when no dispatch row exists. */
  dispatch: string | null;
  /** `agent_runs.status`, or null when no run exists. */
  run: string | null;
  /** The `reply_draft_review` approval's status, or null when no review exists. */
  review: string | null;
};

export type RehearsalCase = {
  case: "accept_edit" | "rejected_dispatch" | "rejected_review";
  leadId: string | null;
  proposalId: string;
  proposalApprovalId: string;
  reviewApprovalId: string | null;
  runId: string | null;
  attemptId: string | null;
  /** `agent_runs.execution_metadata->>'workerExecutionId'`; proves a worker executed. */
  workerExecutionId: string | null;
  /** `agent_runs.execution_metadata->>'source'`: provider, deterministic_fallback or unknown. */
  source: string | null;
  /** Audit row the proposal call produced, and the linked redacted trace row. */
  mcpToolCallId: string | null;
  mcpTraceId: string | null;
  states: RehearsalStates;
  finalDraftEdited: boolean | null;
};

export type RehearsalReceipt = {
  schemaVersion: typeof REPLY_REHEARSAL_SCHEMA_VERSION;
  kind: typeof REPLY_REHEARSAL_KIND;
  status: "pass" | "fail";
  generatedAt: string;
  source: string | null;
  environment: {
    appPort: number;
    sandboxEnabled: true;
    database: "loopback";
    worker: "loopback-n8n";
  };
  /** Directly asserted invariants, in execution order. */
  checks: string[];
  /** Actual `approval_message_handoffs` row count; 0 is the governed reply invariant. */
  handoffCount: number;
  /** Convenience projection of `handoffCount === 0`, never set before the query. */
  zeroHandoffs: boolean;
  /** Failure class only (never an assertion message, which can echo draft text). */
  failure: string | null;
  cases: RehearsalCase[];
};

export type ReplyRehearsalEnv = {
  databaseTestUrl: string;
  workflowToken: string;
  webhookUrl: string;
  appPort: number;
  receiptPath: string;
};

/**
 * Reads the rehearsal interface. Returns null unless explicitly enabled. Callers decide what an
 * absent configuration means; a missing or unsafe value while enabled is a loud error rather
 * than a silently skipped scenario.
 */
export function readReplyRehearsalEnv(
  env: NodeJS.ProcessEnv = process.env,
): ReplyRehearsalEnv | null {
  if (env.CLIENTOPS_NATIVE_REPLY_REHEARSAL !== "1") return null;

  const fail = (message: string): never => {
    throw new Error(`Native reply rehearsal configuration: ${message}`);
  };
  const databaseTestUrl = (env.DATABASE_TEST_URL ?? "").trim();
  if (!databaseTestUrl) fail("DATABASE_TEST_URL is required");
  let databaseUrl: URL;
  try {
    databaseUrl = new URL(databaseTestUrl);
  } catch {
    return fail("DATABASE_TEST_URL is not a URL");
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(databaseUrl.hostname)) {
    fail("DATABASE_TEST_URL must be loopback");
  }

  const workflowToken = (env.N8N_WORKFLOW_TOKEN ?? "").trim();
  if (!workflowToken) fail("N8N_WORKFLOW_TOKEN is required");

  const webhookUrl = (env.N8N_SANDBOX_DRAFT_REPLY_WEBHOOK_URL ?? "").trim();
  if (!webhookUrl) fail("N8N_SANDBOX_DRAFT_REPLY_WEBHOOK_URL is required");
  let webhook: URL;
  try {
    webhook = new URL(webhookUrl);
  } catch {
    return fail("N8N_SANDBOX_DRAFT_REPLY_WEBHOOK_URL is not a URL");
  }
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(webhook.hostname) ||
    (webhook.protocol !== "http:" && webhook.protocol !== "https:")
  ) {
    fail("N8N_SANDBOX_DRAFT_REPLY_WEBHOOK_URL must be a loopback http(s) URL");
  }
  // The runner discovers the registered n8n path and injects the full URL. Only the webhook
  // prefix is part of this interface; the path below it belongs to the running n8n instance.
  if (!webhook.pathname.startsWith("/webhook/")) {
    fail("N8N_SANDBOX_DRAFT_REPLY_WEBHOOK_URL must use the n8n /webhook/ prefix");
  }

  if (env.CLIENTOPS_GOVERNED_REPLY_SANDBOX !== "true") {
    fail("CLIENTOPS_GOVERNED_REPLY_SANDBOX=true is required");
  }

  const appPort = Number(env.REHEARSAL_APP_PORT ?? "");
  if (!Number.isInteger(appPort) || appPort < 1 || appPort > 65_535) {
    fail("REHEARSAL_APP_PORT must be a valid TCP port");
  }

  const receiptPath = (env.REHEARSAL_RECEIPT ?? "").trim();
  if (!receiptPath) fail("REHEARSAL_RECEIPT is required");

  return { databaseTestUrl, workflowToken, webhookUrl, appPort, receiptPath };
}

/**
 * Writes the receipt and refuses to publish if any known-sensitive value slipped into it.
 *
 * The forbidden list is compared literally; a token/draft/URL fragment in the serialized receipt
 * aborts the write instead of emitting an evidence file that leaks it.
 */
export async function writeRehearsalReceipt(
  path: string,
  receipt: RehearsalReceipt,
  forbiddenValues: readonly string[],
): Promise<void> {
  const text = JSON.stringify(receipt, null, 2) + "\n";
  for (const value of forbiddenValues) {
    if (value && value.length >= 4 && text.includes(value)) {
      throw new Error("Rehearsal receipt contains a value that must never be published");
    }
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, "utf8");
}
