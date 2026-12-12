import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/server/db/neon.server";

const holder = vi.hoisted(() => ({ pool: null as Pool | null }));
// Replace only the serverless driver and the framework route wrapper. Real HTTP is used for dispatch.
vi.mock("@/server/db/neon.server", () => ({
  query: async (sql: string, values: readonly unknown[] = [], db: Queryable = holder.pool!) =>
    (await db.query(sql, values)).rows,
  queryOne: async (sql: string, values: readonly unknown[] = [], db: Queryable = holder.pool!) =>
    (await db.query(sql, values)).rows[0] ?? null,
  transaction: async (work: (db: PoolClient) => Promise<unknown>) => {
    const client = await holder.pool!.connect();
    try {
      await client.query("begin");
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  },
}));
vi.mock("@tanstack/react-router", () => ({ createFileRoute: () => (options: unknown) => options }));

import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { Route as mcpRoute } from "@/routes/api/mcp";
import { Route as contextRoute } from "@/routes/api/workflows/context/lead";
import { Route as callbackRoute } from "@/routes/api/workflows/draft-reply";
import {
  loadAuthorizationForProfile,
  requirePageAuthorization,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { recoverAgentRunCommand } from "@/server/commands/agent-recovery.server";
import { recordManualMessageSentCommand } from "@/server/commands/message-handoff.server";
import { createAgentRun } from "@/server/repositories/agent-runs";
import { decideApprovalCommand } from "@/server/commands/approval-decision.server";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
import { transaction } from "@/server/db/neon.server";
import { createMcpAccessToken } from "@/server/mcp/tokens.server";
import { productionBulkHandler } from "@/server/operations/bulk-actions.server";
import { loadAgentRunDetail } from "@/server/read-models/agent-run-detail";
import { getProfileById } from "@/server/repositories/profiles";
import { deliverGovernedReply } from "../governed-reply-dispatch.server";

type Json = Record<string, unknown>;
type WorkerNode = { name: string; parameters: { jsCode?: string; jsonBody?: string } };
type PostRoute = { server: { handlers: { POST(input: { request: Request }): Promise<Response> } } };
const dbName = "clientops_sandbox_reply_" + randomUUID().replaceAll("-", "");
const db = () => holder.pool!;
let admin: Pool | undefined, server: Server | undefined, nodes: WorkerNode[];
let author: RequestAuthorization, reviewer: RequestAuthorization, outsider: RequestAuthorization;
let writeToken: string, readToken: string, dispatchUrl: string;
const workflowToken = randomUUID();
let behavior: "accept" | "lose-response" | "callback-first" | "worker-error" = "accept";
const deliveries: Json[] = [];
let workerError: unknown;

function post(route: unknown, path: string, body: Json, headers: Record<string, string>) {
  const request = new Request("http://localhost" + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return (route as PostRoute).server.handlers.POST({ request });
}
const workerHeaders = { "x-workflow-token": workflowToken };
const callback = (body: Json) =>
  post(callbackRoute, "/api/workflows/draft-reply", body, workerHeaders);
const getContext = (body: Json) =>
  post(contextRoute, "/api/workflows/context/lead", body, workerHeaders);
const decide = (id: string, decision: "approved" | "rejected" = "approved") => ({
  id,
  decision,
  idempotencyKey: randomUUID(),
});

// Execute the repository's exported Code nodes against synthetic inputs. No provider key enters the worker.
function nodeOutput(name: string, input: Json, prior: Record<string, Json> = {}): Json {
  const code = nodes.find((node) => node.name === name)?.parameters.jsCode;
  if (!code) throw new Error("Missing n8n Code node " + name);
  const item = (json: Json) => ({ first: () => ({ json }) });
  return new Function("$input", "$env", "$", "$execution", code)(
    item(input),
    { N8N_WORKFLOW_TOKEN: workflowToken },
    (key: string) => item(prior[key]),
    { id: "local-synthetic" },
  )[0].json as Json;
}
async function executeFallback(trigger: Json) {
  const expression = nodes.find((node) => node.name === "Fetch Lead Context")?.parameters.jsonBody;
  if (!expression?.startsWith("={{") || !expression.endsWith("}}"))
    throw new Error("Missing context expression");
  const body = new Function("$json", "return (" + expression.slice(3, -2) + ")")(trigger) as Json;
  const response = await getContext(body);
  if (!response.ok) throw new Error("Context response " + response.status);
  const prepared = nodeOutput("Prepare Fallback / AI Request", await response.json(), {
    "Validate Trigger": trigger,
  });
  expect(prepared.openrouter_configured).toBe(false);
  return nodeOutput("Resolve Output", prepared, { "Prepare Fallback / AI Request": prepared });
}
async function callTool(leadId: string, key: string, token = writeToken, extra: Json = {}) {
  const response = await post(
    mcpRoute,
    "/api/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "propose_agent_dispatch",
        arguments: {
          lead_id: leadId,
          workflow_type: "draft_reply",
          idempotency_key: key,
          ...extra,
        },
      },
    },
    { authorization: "Bearer " + token },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as {
    error?: unknown;
    result?: { isError?: boolean; content: { text: string }[] };
  };
}
async function readTrackedDraft(runId: string) {
  const response = await post(
    mcpRoute,
    "/api/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_my_proposals", arguments: { view: "reply_drafts", run_id: runId } },
    },
    { authorization: "Bearer " + readToken },
  );
  expect(response.status).toBe(200);
  const { result } = await response.json();
  expect(result.isError).not.toBe(true);
  return JSON.parse(result.content[0].text).items[0];
}

async function makeLead(owner = author.actor.profileId) {
  const id = randomUUID();
  await db().query(
    "insert into leads(id,company_name,contact_name,enquiry_text,assigned_to) values($1,'Synthetic Studio','Lee','Can we arrange a call?',$2)",
    [id, owner],
  );
  return id;
}
async function propose(leadId: string, key = randomUUID()) {
  const result = await callTool(leadId, key);
  expect(result.error).toBeUndefined();
  expect(result.result?.isError).toBeFalsy();
  const data = JSON.parse(result.result!.content[0].text);
  expect(data).toMatchObject({ status: "pending_approval", requiresApproval: true });
  return data.approvalId as string;
}
async function delivery(proposalId: string) {
  return (
    await db().query<{
      state: string;
      run_id: string;
      attempt_id: string;
      lead_id: string;
      status: string;
      output_data: Json | null;
    }>(
      `select d.state,r.id run_id,r.attempt_id,r.subject_id lead_id,r.status,r.output_data from governed_reply_dispatches d
     join agent_runs r on r.id=d.agent_run_id where d.proposal_id=$1`,
      [proposalId],
    )
  ).rows[0];
}
function outputFor(run: Awaited<ReturnType<typeof delivery>>) {
  return {
    lead_id: run.lead_id,
    agent_run_id: run.run_id,
    workflow_type: "draft_reply",
    attempt_id: run.attempt_id,
    draft_message: "Synthetic draft for review",
    context_summary: "Synthetic evidence",
    confidence_score: 0.7,
  };
}
async function assertIndividual(id: string) {
  const action = { type: "approval.decide", decision: "approved" } as const;
  const preview = await productionBulkHandler.preview(reviewer, id, action);
  expect(preview).toMatchObject({ eligible: false, status: "forbidden" });
  await expect(
    transaction((db) =>
      productionBulkHandler.apply(reviewer, id, action, preview.version, db, randomUUID()),
    ),
  ).rejects.toThrow(/individual review/i);
}

describe.skipIf(!process.env.DATABASE_TEST_URL)(
  "Grok proposal through sandbox n8n and human review on PostgreSQL",
  () => {
    beforeAll(async () => {
      const url = new URL(process.env.DATABASE_TEST_URL!);
      if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
        throw new Error("Disposable loopback PostgreSQL required");
      admin = new Pool({ connectionString: url.toString() });
      await admin.query(`create database "${dbName}"`);
      url.pathname = "/" + dbName;
      holder.pool = new Pool({ connectionString: url.toString(), max: 12 });
      const migrations = await Promise.all(
        CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
          path,
          sql: await readFile(path, "utf8"),
        })),
      );
      await runClientOpsMigrations(db(), migrations);
      expect((await runClientOpsMigrations(db(), migrations)).applied).toEqual([]);
      for (const [id, role] of [
        ["sandbox-author", "admin"],
        ["sandbox-reviewer", "admin"],
        ["sandbox-reader", "read_only"],
      ]) {
        await db().query(
          "insert into profiles(id,email,name,role,status) values($1,$2,$1,$3,'active')",
          [id, id + "@example.test", role],
        );
      }
      [author, reviewer, outsider] = await Promise.all(
        ["sandbox-author", "sandbox-reviewer", "sandbox-reader"].map(async (id) =>
          loadAuthorizationForProfile((await getProfileById(id))!),
        ),
      );
      writeToken = (
        await createMcpAccessToken({
          profileId: author.actor.profileId,
          name: "Sandbox",
          expiresInDays: 30,
          scopes: ["write"],
        })
      ).token;
      readToken = (
        await createMcpAccessToken({
          profileId: author.actor.profileId,
          name: "Sandbox read",
          expiresInDays: 30,
        })
      ).token;
      await db().query(
        "insert into agent_policy_versions(workflow_type,status,human_approval,changed_by) values('draft_reply','active',false,$1)",
        [reviewer.actor.profileId],
      );
      nodes = JSON.parse(await readFile("n8n/workflows/clientops-draft-reply.json", "utf8")).nodes;
      server = createServer(async (req, res) => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const trigger = nodeOutput("Validate Trigger", {
            headers: req.headers,
            body: JSON.parse(Buffer.concat(chunks).toString()),
          });
          deliveries.push(trigger);
          if (behavior === "lose-response") {
            req.socket.destroy();
            return;
          }
          if (behavior === "callback-first") {
            const callbackResponse = await callback(await executeFallback(trigger));
            if (!callbackResponse.ok)
              throw new Error("Worker callback response " + callbackResponse.status);
          }
          res.writeHead(behavior === "worker-error" ? 503 : 202).end();
        } catch (error) {
          workerError = error;
          res.writeHead(500).end();
        }
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback address");
      dispatchUrl = `http://127.0.0.1:${address.port}/webhook/draft-reply`;
    }, 60000);
    beforeEach(() => {
      behavior = "accept";
      workerError = undefined;
      deliveries.length = 0;
      vi.stubEnv("VERCEL_ENV", "preview");
      vi.stubEnv("CLIENTOPS_GOVERNED_REPLY_SANDBOX", "true");
      vi.stubEnv("N8N_SANDBOX_DRAFT_REPLY_WEBHOOK_URL", dispatchUrl);
      vi.stubEnv("N8N_WORKFLOW_TOKEN", workflowToken);
    });
    afterAll(async () => {
      vi.unstubAllEnvs();
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await holder.pool?.end();
      if (admin) {
        await admin.query(`drop database if exists "${dbName}"`);
        await admin.end();
      }
    });

    it("runs the exported fallback before HTTP returns and records an independent human edit exactly once", async () => {
      const lead = await makeLead();
      const key = randomUUID();
      const id = await propose(lead, key);
      expect(await propose(lead, key)).toBe(id);
      expect(await delivery(id)).toBeUndefined();
      await expect(decideApprovalCommand(author, decide(id))).rejects.toThrow(/proposer/i);
      await expect(decideApprovalCommand(outsider, decide(id))).rejects.toThrow(/authorized/i);
      await assertIndividual(id);
      expect(deliveries).toHaveLength(0);
      behavior = "callback-first";
      const input = decide(id);
      await Promise.all([
        decideApprovalCommand(reviewer, input),
        decideApprovalCommand(reviewer, input),
      ]);
      expect(workerError).toBeUndefined();
      expect(deliveries).toHaveLength(1);
      const run = await delivery(id);
      expect(run).toMatchObject({ state: "received", status: "waiting_approval" });
      const reviewId = run.output_data!.approval_id as string;
      const original = run.output_data!.draft_message as string;
      expect(original.length).toBeGreaterThan(0);
      await assertIndividual(reviewId);
      expect(await readTrackedDraft(run.run_id)).toMatchObject({
        stage: "awaiting_draft_review",
        finalDraftMessage: null,
      });
      const edited = "An authorised reviewer edited this synthetic draft.";
      const final = { ...decide(reviewId), finalDraftMessage: edited };
      await decideApprovalCommand(reviewer, final);
      await decideApprovalCommand(reviewer, final);
      await expect(
        decideApprovalCommand(reviewer, { ...final, finalDraftMessage: "Different final text" }),
      ).rejects.toThrow();
      expect(await delivery(id)).toMatchObject({
        status: "completed",
        output_data: {
          draft_message: original,
          final_draft_message: edited,
          final_draft_edited: true,
        },
      });
      const review = (
        await db().query("select approval_type,context_data from human_approvals where id=$1", [
          reviewId,
        ])
      ).rows[0];
      expect(review).toMatchObject({
        approval_type: "reply_draft_review",
        context_data: { draft_message: original, attempt_id: run.attempt_id },
      });
      const activity = await db().query(
        "select diff_data from activity_logs where object_id=$1 and action='finalized reply draft'",
        [reviewId],
      );
      expect(activity.rows).toHaveLength(1);
      expect(JSON.stringify(activity.rows)).not.toContain(edited);
      expect(await readTrackedDraft(run.run_id)).toMatchObject({
        proposalId: id,
        stage: "draft_approved",
        finalDraftMessage: edited,
      });
      const readTraces = await db().query(
        `select c.profile_id, t.input_params, t.output_result from mcp_tool_calls c
           join agent_tool_calls t on t.mcp_tool_call_id=c.id
          where c.tool='list_my_proposals' and c.profile_id=$1 and c.status='ok'`,
        [author.actor.profileId],
      );
      expect(readTraces.rows.length).toBeGreaterThanOrEqual(2);
      for (const trace of readTraces.rows)
        expect(trace).toMatchObject({ input_params: null, output_result: null });
      expect((await callback(outputFor(run))).status).toBe(200);
      expect(
        (await db().query("select id from human_approvals where agent_run_id=$1", [run.run_id]))
          .rowCount,
      ).toBe(1);
      expect((await db().query("select approval_id from approval_message_handoffs")).rowCount).toBe(
        0,
      );
      expect(
        (await db().query("select status from leads where id=$1", [lead])).rows[0].status,
      ).toBe("new");
      expect(
        (
          await db().query(
            "select status from mcp_tool_calls where tool='propose_agent_dispatch' and status='ok'",
          )
        ).rowCount,
      ).toBeGreaterThan(0);
    });

    it("keeps a rolled-back approval unsent and resumes a committed queued decision only once", async () => {
      const id = await propose(await makeLead());
      const input = decide(id);
      await expect(
        transaction(async (db) => {
          await decideApprovalCommand(reviewer, input, db);
          throw new Error("simulated rollback");
        }),
      ).rejects.toThrow("simulated rollback");
      expect(await delivery(id)).toBeUndefined();
      await transaction((db) => decideApprovalCommand(reviewer, input, db));
      const queued = await delivery(id);
      expect(queued.state).toBe("queued");
      expect((await getContext(outputFor(queued))).status).toBe(409);
      const { rows } = await requirePageAuthorization(["agents.view"], { context: reviewer });
      expect(await loadAgentRunDetail({ runId: queued.run_id }, reviewer, rows)).toMatchObject({
        run: { resume_reply_proposal_id: id },
      });
      await deliverGovernedReply(author, id);
      expect(deliveries).toHaveLength(0);
      await Promise.all([
        deliverGovernedReply(reviewer, id),
        decideApprovalCommand(reviewer, input),
      ]);
      expect(deliveries).toHaveLength(1);
      expect((await delivery(id)).state).toBe("accepted");
      await expect(
        recoverAgentRunCommand(reviewer, {
          runId: queued.run_id,
          action: "retry",
          reason: "Check synthetic recovery",
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toThrow(/new proposal/i);
    });

    it("retains an ambiguous delivery and accepts one later bound callback for rejection", async () => {
      behavior = "lose-response";
      const id = await propose(await makeLead());
      const input = decide(id);
      await decideApprovalCommand(reviewer, input);
      const run = await delivery(id);
      expect(run.state).toBe("unconfirmed");
      await decideApprovalCommand(reviewer, input);
      expect(deliveries).toHaveLength(1);
      expect(await readTrackedDraft(run.run_id)).toMatchObject({
        stage: "delivery_unconfirmed",
        finalDraftMessage: null,
      });
      const body = outputFor(run);
      for (const extra of [
        { attempt_id: randomUUID() },
        { attempt_id: undefined },
        { workflow_type: undefined },
        { lead_id: randomUUID() },
      ]) {
        expect((await callback({ ...body, ...extra })).ok).toBe(false);
        expect((await getContext({ ...body, ...extra })).ok).toBe(false);
      }
      vi.stubEnv("CLIENTOPS_GOVERNED_REPLY_SANDBOX", "false");
      expect((await getContext(body)).status).toBe(409);
      expect((await callback(body)).ok).toBe(false);
      expect((await callback({ ...body, draft_message: "" })).ok).toBe(false);
      expect((await delivery(id)).state).toBe("unconfirmed");
      vi.stubEnv("CLIENTOPS_GOVERNED_REPLY_SANDBOX", "true");
      const [first, second] = await Promise.all([callback(body), callback(body)]);
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual(await second.json());
      const reviewId = (await delivery(id)).output_data!.approval_id as string;
      expect(await readTrackedDraft(run.run_id)).toMatchObject({ stage: "awaiting_draft_review" });
      await decideApprovalCommand(reviewer, decide(reviewId, "rejected"));
      expect(await readTrackedDraft(run.run_id)).toMatchObject({
        stage: "draft_rejected",
        finalDraftMessage: null,
      });
      expect((await delivery(id)).output_data?.final_draft_message).toBeUndefined();
      expect(
        (
          await db().query(
            "select approval_id from approval_message_handoffs where approval_id=$1",
            [reviewId],
          )
        ).rowCount,
      ).toBe(0);
    });

    it("refuses production, read-only tokens, another workflow and a rejected dispatch", async () => {
      const lead = await makeLead();
      for (const [token, extra] of [
        [readToken, {}],
        [writeToken, { workflow_type: "draft_quote" }],
        [writeToken, { proposed_by_profile_id: "sandbox-reviewer" }],
      ] as const) {
        const denied = await callTool(lead, randomUUID(), token, extra);
        expect(Boolean(denied.error || denied.result?.isError)).toBe(true);
      }
      vi.stubEnv("VERCEL_ENV", "production");
      const off = await callTool(lead, randomUUID());
      expect(Boolean(off.error || off.result?.isError)).toBe(true);
      vi.stubEnv("VERCEL_ENV", "preview");
      const id = await propose(lead);
      vi.stubEnv("N8N_SANDBOX_DRAFT_REPLY_WEBHOOK_URL", "");
      await expect(decideApprovalCommand(reviewer, decide(id))).rejects.toThrow(/unavailable/i);
      await decideApprovalCommand(reviewer, decide(id, "rejected"));
      expect(await delivery(id)).toBeUndefined();
      expect(deliveries).toHaveLength(0);
    });

    it("rechecks policy on queued recovery and never repeats a worker's HTTP error", async () => {
      const id = await propose(await makeLead());
      const input = decide(id);
      await transaction((db) => decideApprovalCommand(reviewer, input, db));
      const setPolicy = (status: "active" | "inactive") =>
        db().query(
          "insert into agent_policy_versions(workflow_type,status,human_approval,changed_by) values('draft_reply',$1,false,$2)",
          [status, reviewer.actor.profileId],
        );
      await setPolicy("inactive");
      try {
        await expect(deliverGovernedReply(reviewer, id)).rejects.toThrow(/inactive/i);
        expect((await delivery(id)).state).toBe("queued");
        expect(deliveries).toHaveLength(0);
      } finally {
        await setPolicy("active");
      }
      behavior = "worker-error";
      await deliverGovernedReply(reviewer, id);
      await decideApprovalCommand(reviewer, input);
      const run = await delivery(id);
      expect(deliveries).toHaveLength(1);
      expect(run.state).toBe("unconfirmed");
      expect((await callback(outputFor(run))).status).toBe(200);
      const reviewId = (await delivery(id)).output_data!.approval_id as string;
      await decideApprovalCommand(reviewer, decide(reviewId));
      expect((await delivery(id)).output_data).toMatchObject({
        final_draft_message: "Synthetic draft for review",
        final_draft_edited: false,
      });
    });

    it("reports a cancelled governed review as stopped through the requesting salesperson's connector", async () => {
      behavior = "callback-first";
      const id = await propose(await makeLead());
      await decideApprovalCommand(reviewer, decide(id));
      const run = await delivery(id);
      expect((await readTrackedDraft(run.run_id)).stage).toBe("awaiting_draft_review");
      await recoverAgentRunCommand(reviewer, {
        runId: run.run_id,
        action: "cancel",
        reason: "Closing the synthetic review",
        idempotencyKey: randomUUID(),
      });
      expect(await readTrackedDraft(run.run_id)).toMatchObject({
        stage: "stopped",
        finalDraftMessage: null,
      });
    });

    it("tracks a direct request and copies its approved snapshot before and after a manual handoff", async () => {
      await db().query(
        "insert into agent_policy_versions(workflow_type,status,human_approval,changed_by) values('draft_reply','active',true,$1)",
        [reviewer.actor.profileId],
      );
      const leadId = await makeLead();
      const { run } = await createAgentRun({
        agent_name: "Reply Draft Agent",
        workflow_type: "draft_reply",
        subject_id: leadId,
        input_data: { lead_id: leadId },
        created_by: author.actor.profileId,
      });
      const draft = "多謝查詢！\n\nThis is the exact direct reply.";
      const response = await callback({
        lead_id: leadId,
        agent_run_id: run.id,
        workflow_type: "draft_reply",
        attempt_id: run.attempt_id,
        draft_message: draft,
        confidence_score: 0.7,
        context_summary: "Direct synthetic reply",
      });
      expect(response.status).toBe(200);
      const {
        rows: [review],
      } = await db().query(
        "select id from human_approvals where agent_run_id=$1 and approval_type='message_send'",
        [run.id],
      );
      expect(await readTrackedDraft(run.id)).toMatchObject({
        source: "manual",
        stage: "awaiting_draft_review",
        finalDraftMessage: null,
      });
      await decideApprovalCommand(reviewer, decide(review.id));
      expect(await readTrackedDraft(run.id)).toMatchObject({
        stage: "draft_approved",
        finalDraftMessage: draft,
      });
      await recordManualMessageSentCommand(reviewer, {
        approvalId: review.id,
        reference: "synthetic handoff receipt",
        idempotencyKey: randomUUID(),
      });
      expect(await readTrackedDraft(run.id)).toMatchObject({
        stage: "draft_approved",
        finalDraftMessage: draft,
      });
    });

    it("closes a claimed run on cancellation and receipts only correctly bound invalid output", async () => {
      const cancelled = await propose(await makeLead());
      const first = decide(cancelled);
      await transaction((db) => decideApprovalCommand(reviewer, first, db));
      // Simulate a process dying after the durable dispatch claim but before the HTTP response.
      await db().query(
        "update governed_reply_dispatches set state='dispatching' where proposal_id=$1",
        [cancelled],
      );
      const run = await delivery(cancelled);
      await decideApprovalCommand(reviewer, first);
      expect(deliveries).toHaveLength(0);
      await recoverAgentRunCommand(reviewer, {
        runId: run.run_id,
        action: "cancel",
        reason: "Cancelled in local rehearsal",
        idempotencyKey: randomUUID(),
      });
      expect((await callback(outputFor(run))).ok).toBe(false);
      expect(await delivery(cancelled)).toMatchObject({ state: "closed", status: "failed" });
      const invalid = await propose(await makeLead());
      await decideApprovalCommand(reviewer, decide(invalid));
      const other = await delivery(invalid);
      const malformed = { ...outputFor(other), draft_message: "" };
      expect((await callback({ ...malformed, attempt_id: randomUUID() })).ok).toBe(false);
      expect((await delivery(invalid)).state).toBe("accepted");
      expect((await callback(malformed)).status).toBe(400);
      expect(await delivery(invalid)).toMatchObject({ state: "received", status: "failed" });
      expect(
        (await db().query("select id from human_approvals where agent_run_id=$1", [other.run_id]))
          .rowCount,
      ).toBe(0);
    });
    it("keeps local generation and exact approved wording in the personal tracker with no automatic notifications", async () => {
      vi.stubEnv("VERCEL_PROJECT_ID", "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ");
      vi.stubEnv("VERCEL_ENV", "production");
      vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
      vi.stubEnv("CLIENTOPS_NATIVE_OPS", "true");
      vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "true");
      const lead = await makeLead();
      const { salesPreview } = await import("../../native-ops/sales-preview.server");
      const id = await propose(lead);
      await expect.soft(salesPreview(author, "draft_reply", lead)).rejects.toThrow();
      await decideApprovalCommand(reviewer, decide(id));
      const run = await delivery(id);
      const reviewId = run.output_data!.approval_id as string;
      expect
        .soft(
          (
            await db().query("select id from notifications where object_id=any($1::uuid[])", [
              [id, reviewId],
            ])
          ).rowCount,
        )
        .toBe(0);
      await expect.soft(salesPreview(author, "draft_reply", lead)).rejects.toThrow();
      expect
        .soft(await readTrackedDraft(run.run_id))
        .toMatchObject({ stage: "awaiting_draft_review", finalDraftMessage: null });
      const edited = "Thanks for your note.\n\nCould we speak on Tuesday?";
      await decideApprovalCommand(reviewer, { ...decide(reviewId), finalDraftMessage: edited });
      expect(await readTrackedDraft(run.run_id)).toMatchObject({
        proposalId: id,
        stage: "draft_approved",
        finalDraftMessage: edited,
      });
      expect(deliveries).toHaveLength(0);
    });
    it("refuses reassigned local generation and a suspended requester", async () => {
      vi.stubEnv("VERCEL_PROJECT_ID", "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ");
      vi.stubEnv("VERCEL_ENV", "production");
      vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
      vi.stubEnv("CLIENTOPS_NATIVE_OPS", "true");
      vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "true");
      const lead = await makeLead(),
        id = await propose(lead);
      await db().query("update leads set assigned_to=$1 where id=$2", [
        reviewer.actor.profileId,
        lead,
      ]);
      await expect.soft(decideApprovalCommand(reviewer, decide(id))).rejects.toThrow();
      const another = await makeLead(),
        next = await propose(another);
      try {
        await db().query("update profiles set status='suspended' where id=$1", [
          author.actor.profileId,
        ]);
        await expect(decideApprovalCommand(reviewer, decide(next))).rejects.toThrow();
      } finally {
        await db().query("update profiles set status='active' where id=$1", [
          author.actor.profileId,
        ]);
      }
    });
    it("fails closed if policy or ownership changes between the two decisions", async () => {
      vi.stubEnv("VERCEL_PROJECT_ID", "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ");
      vi.stubEnv("VERCEL_ENV", "production");
      vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
      vi.stubEnv("CLIENTOPS_NATIVE_OPS", "true");
      vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "true");
      const lead = await makeLead(),
        id = await propose(lead);
      await decideApprovalCommand(reviewer, decide(id));
      const run = await delivery(id),
        reviewId = run.output_data!.approval_id as string;
      const policy = (status: string) =>
        db().query(
          "insert into agent_policy_versions(workflow_type,status,human_approval,changed_by) values('draft_reply',$1,true,$2)",
          [status, reviewer.actor.profileId],
        );
      try {
        await policy("inactive");
        await expect.soft(decideApprovalCommand(reviewer, decide(reviewId))).rejects.toThrow();
      } finally {
        await policy("active");
      }
      await db().query("update leads set assigned_to=$1 where id=$2", [
        reviewer.actor.profileId,
        lead,
      ]);
      await expect(decideApprovalCommand(reviewer, decide(reviewId))).rejects.toThrow();
      expect((await delivery(id)).status).toBe("waiting_approval");
    });
  },
);
