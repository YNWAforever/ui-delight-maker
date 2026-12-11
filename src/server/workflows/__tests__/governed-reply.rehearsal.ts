import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool, type PoolClient } from "pg";
import type { Queryable } from "@/server/db/neon.server";

const holder = vi.hoisted(() => ({ pool: null as Pool | null }));
// Only the serverless driver and the framework wrapper are replaced. Real HTTP, the real token
// store, the real routes and the real decision commands are exercised.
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

import { Route as callbackRoute } from "@/routes/api/workflows/draft-reply";
import { Route as contextRoute } from "@/routes/api/workflows/context/lead";
import { Route as mcpRoute } from "@/routes/api/mcp";
import {
  loadAuthorizationForProfile,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { toolArgumentDigest } from "@/lib/tool-call-digest";
import { decideApprovalCommand } from "@/server/commands/approval-decision.server";
import { createMcpAccessToken, revokeMcpAccessToken } from "@/server/mcp/tokens.server";
import { getProfileById } from "@/server/repositories/profiles";
import {
  createRehearsalDatabase,
  startLoopbackRoutes,
  type LoopbackServer,
  type RehearsalDatabase,
  type RehearsalRoute,
} from "../../../../scripts/clientops/rehearsal/fixtures";
import {
  readReplyRehearsalEnv,
  writeRehearsalReceipt,
  type RehearsalCase,
  type RehearsalReceipt,
} from "../../../../scripts/clientops/rehearsal/receipt";

type Json = Record<string, unknown>;
type RunRow = {
  dispatch_state: string | null;
  run_id: string;
  attempt_id: string;
  lead_id: string;
  run_status: string;
  output_data: Json | null;
  execution_metadata: Json | null;
  review_id: string | null;
  review_status: string | null;
};
type ToolResult = { status: number; isError: boolean; text: string };

const db = () => holder.pool!;
const env = readReplyRehearsalEnv();

async function mcpTool(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const response = await fetch(`${baseUrl}/api/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = (await response.json()) as {
    result?: { isError?: boolean; content?: Array<{ text: string }> };
  };
  return {
    status: response.status,
    isError: body.result?.isError === true,
    text: body.result?.content?.[0]?.text ?? "",
  };
}

async function propose(
  baseUrl: string,
  token: string,
  leadId: string,
  key = randomUUID(),
): Promise<{ proposalId: string; idempotencyKey: string; replay: () => Promise<string> }> {
  const call = async () => {
    const result = await mcpTool(baseUrl, token, "propose_agent_dispatch", {
      lead_id: leadId,
      workflow_type: "draft_reply",
      idempotency_key: key,
    });
    expect(result.status).toBe(200);
    expect(result.isError).toBe(false);
    const data = JSON.parse(result.text) as Record<string, unknown>;
    expect(data).toMatchObject({ status: "pending_approval", requiresApproval: true });
    expect(typeof data.approvalId).toBe("string");
    return data.approvalId as string;
  };
  return { proposalId: await call(), idempotencyKey: key, replay: call };
}

async function listExact(
  baseUrl: string,
  token: string,
  proposalId: string,
): Promise<Array<Record<string, unknown>>> {
  const result = await mcpTool(baseUrl, token, "list_my_proposals", { proposal_id: proposalId });
  expect(result.status).toBe(200);
  expect(result.isError).toBe(false);
  return JSON.parse(result.text) as Array<Record<string, unknown>>;
}

async function makeLead(pool: Pool, authorId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    "insert into leads(id,company_name,contact_name,enquiry_text,assigned_to) values($1,'Native Rehearsal Lead','Ada','Please draft a reply.',$2)",
    [id, authorId],
  );
  return id;
}

async function dispatchRow(pool: Pool, proposalId: string): Promise<RunRow | undefined> {
  return (
    await pool.query<RunRow>(
      `select d.state dispatch_state, r.id run_id, r.attempt_id, r.subject_id lead_id,
              r.status run_status, r.output_data, r.execution_metadata,
              rv.id review_id, rv.status review_status
         from governed_reply_dispatches d
         join agent_runs r on r.id=d.agent_run_id
         left join human_approvals rv
           on rv.agent_run_id=r.id and rv.approval_type='reply_draft_review'
        where d.proposal_id=$1`,
      [proposalId],
    )
  ).rows[0];
}

function provenance(row: RunRow): { source: string | null; workerExecutionId: string | null } {
  const metadata =
    row.execution_metadata && typeof row.execution_metadata === "object"
      ? (row.execution_metadata as Json)
      : {};
  return {
    source: typeof metadata.source === "string" ? metadata.source : null,
    workerExecutionId:
      typeof metadata.workerExecutionId === "string" ? metadata.workerExecutionId : null,
  };
}

async function waitForReview(pool: Pool, proposalId: string): Promise<RunRow> {
  const deadline = Date.now() + 120_000;
  let last: RunRow | undefined;
  while (Date.now() < deadline) {
    last = await dispatchRow(pool, proposalId);
    if (last?.review_id && last.dispatch_state === "received") return last;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(
    `Timed out waiting for the worker callback (dispatch=${last?.dispatch_state ?? "missing"}, run=${last?.run_status ?? "missing"}, review=${last?.review_status ?? "missing"})`,
  );
}

/**
 * The exact proposal-call audit row: the argument digest binds tool, lead, workflow and the
 * caller-stable idempotency key, so a later call can never stand in for this proposal. The linked
 * trace row carries the same digest and its redacted target ids.
 */
async function proposalAudit(
  pool: Pool,
  input: { profileId: string; tokenId: string; leadId: string; idempotencyKey: string },
): Promise<{ mcpToolCallId: string; mcpTraceId: string }> {
  const digest = toolArgumentDigest("mcp", "propose_agent_dispatch", {
    lead_id: input.leadId,
    workflow_type: "draft_reply",
    idempotency_key: input.idempotencyKey,
  });
  const row = (
    await pool.query<{
      mcp_id: string;
      trace_id: string | null;
      args_digest: string;
      args_keys: string[] | null;
      target_ids: string[] | null;
    }>(
      `select c.id mcp_id, t.id trace_id, t.args_digest, t.args_keys, t.target_ids
         from agent_tool_calls t
         join mcp_tool_calls c on c.id=t.mcp_tool_call_id
        where t.source='mcp' and t.tool_name='propose_agent_dispatch'
          and t.args_digest=$1 and c.profile_id=$2 and c.token_id=$3
        order by c.created_at asc, c.id asc
        limit 1`,
      [digest.sha256, input.profileId, input.tokenId],
    )
  ).rows[0];
  expect(row?.mcp_id).toMatch(/^[0-9a-f-]{36}$/i);
  expect(row?.trace_id).toMatch(/^[0-9a-f-]{36}$/i);
  expect(row?.args_digest).toBe(digest.sha256);
  expect(row?.args_keys).toContain("lead_id");
  expect(row?.target_ids).toContain(input.leadId);
  return { mcpToolCallId: row!.mcp_id, mcpTraceId: row!.trace_id! };
}

async function readHandoffCount(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(
    "select count(*)::int as count from approval_message_handoffs",
  );
  return rows[0].count;
}

if (!env) {
  describe("Native rehearsal configuration", () => {
    it("refuses to run without the rehearsal interface", () => {
      expect.fail(
        "Set CLIENTOPS_NATIVE_REPLY_REHEARSAL=1 and the loopback interface, or run the ordinary suite.",
      );
    });
  });
} else {
  const rehearsalEnv = env;
  const editedFinalDraft = "Native rehearsal edited reply (synthetic).";
  let database: RehearsalDatabase | undefined;
  let server: LoopbackServer | undefined;
  let author: RequestAuthorization;
  let reviewerA: RequestAuthorization;
  let reviewerB: RequestAuthorization;
  let outsider: RequestAuthorization;
  let writeToken: string;
  let writeTokenId: string;
  let outsiderToken: string;
  let lostToken: string;

  describe("Native rehearsal: HTTP MCP lifecycle against real n8n and PostgreSQL", () => {
    beforeAll(async () => {
      database = await createRehearsalDatabase({
        adminUrl: rehearsalEnv.databaseTestUrl,
        prefix: "clientops_native_reply_",
      });
      holder.pool = database.pool;
      // The proposer is the configured pilot role (`sales`): it holds agents.run, agents.view
      // and leads.view, so the primary flow exercises the same authorization a real pilot user
      // gets. Two admins review; neither is the proposer.
      for (const [id, role] of [
        ["native-author", "sales"],
        ["native-reviewer-a", "admin"],
        ["native-reviewer-b", "admin"],
        ["native-outsider", "read_only"],
      ]) {
        await db().query(
          "insert into profiles(id,email,name,role,status) values($1,$2,$1,$3,'active')",
          [id, id + "@example.test", role],
        );
      }
      [author, reviewerA, reviewerB, outsider] = await Promise.all(
        ["native-author", "native-reviewer-a", "native-reviewer-b", "native-outsider"].map(
          async (id) => loadAuthorizationForProfile((await getProfileById(id))!),
        ),
      );
      const created = await createMcpAccessToken({
        profileId: author.actor.profileId,
        name: "Native rehearsal write",
        expiresInDays: 30,
        scopes: ["write"],
      });
      writeToken = created.token;
      writeTokenId = created.id;
      outsiderToken = (
        await createMcpAccessToken({
          profileId: outsider.actor.profileId,
          name: "Native rehearsal read",
          expiresInDays: 30,
        })
      ).token;
      const revoked = await createMcpAccessToken({
        profileId: author.actor.profileId,
        name: "Native rehearsal revoked",
        expiresInDays: 30,
      });
      lostToken = revoked.token;
      await revokeMcpAccessToken(author.actor.profileId, revoked.id);
      server = await startLoopbackRoutes({
        port: rehearsalEnv.appPort,
        routes: {
          "/api/mcp": mcpRoute as unknown as RehearsalRoute,
          "/api/workflows/context/lead": contextRoute as unknown as RehearsalRoute,
          "/api/workflows/draft-reply": callbackRoute as unknown as RehearsalRoute,
        },
      });
    }, 120_000);

    afterAll(async () => {
      // Gate: a published receipt must be parseable, internally consistent, and for a pass it
      // must carry the verified three cases, redacted UUID references and zero handoffs. A fail
      // receipt may be partial; it is still redacted by the writer.
      const raw = await readFile(rehearsalEnv.receiptPath, "utf8").catch(() => null);
      if (raw) {
        const receipt = JSON.parse(raw) as RehearsalReceipt;
        expect(receipt.schemaVersion).toBe(1);
        expect(receipt.kind).toBe("governed-reply-native-rehearsal");
        expect(["pass", "fail"]).toContain(receipt.status);
        expect(Number.isInteger(receipt.handoffCount)).toBe(true);
        expect(receipt.zeroHandoffs).toBe(receipt.handoffCount === 0);
        if (receipt.status === "pass") {
          expect(receipt.cases).toHaveLength(3);
          expect(receipt.zeroHandoffs).toBe(true);
          expect(receipt.failure).toBeNull();
          for (const entry of receipt.cases) {
            expect(entry.mcpToolCallId).toMatch(/^[0-9a-f-]{36}$/i);
            expect(entry.mcpTraceId).toMatch(/^[0-9a-f-]{36}$/i);
            expect(entry.proposalId).toMatch(/^[0-9a-f-]{36}$/i);
            expect(entry.proposalApprovalId).toMatch(/^[0-9a-f-]{36}$/i);
          }
        }
      }
      await server?.close();
      await database?.drop();
      holder.pool = null;
    }, 120_000);

    it("runs dispatch, acceptance/edit, rejects both stages and preserves status visibility", async () => {
      if (!server || !database) throw new Error("Native rehearsal is not initialized");
      const baseUrl = server.url;
      const pool = database.pool;
      const checks: string[] = [];
      const cases: RehearsalCase[] = [];
      const originalDrafts: string[] = [];
      let handoffCount = -1;
      const writeReceipt = async (status: "pass" | "fail", failure: string | null) => {
        const receipt: RehearsalReceipt = {
          schemaVersion: 1,
          kind: "governed-reply-native-rehearsal",
          status,
          generatedAt: new Date().toISOString(),
          source: cases.find((entry) => entry.case === "accept_edit")?.source ?? null,
          environment: {
            appPort: rehearsalEnv.appPort,
            sandboxEnabled: true,
            database: "loopback",
            worker: "loopback-n8n",
          },
          checks: [...checks],
          handoffCount,
          zeroHandoffs: handoffCount === 0,
          failure,
          cases: [...cases],
        };
        await writeRehearsalReceipt(rehearsalEnv.receiptPath, receipt, [
          rehearsalEnv.databaseTestUrl,
          rehearsalEnv.workflowToken,
          writeToken,
          outsiderToken,
          lostToken,
          editedFinalDraft,
          ...originalDrafts,
        ]);
      };

      try {
        // 1. Proposal over real HTTP MCP with a personal write-scoped token; same key replays.
        const leadId = await makeLead(pool, author.actor.profileId);
        const proposal = await propose(baseUrl, writeToken, leadId);
        expect(await proposal.replay()).toBe(proposal.proposalId);
        const proposalCount = await pool.query<{ count: number }>(
          "select count(*)::int as count from human_approvals where id=$1",
          [proposal.proposalId],
        );
        expect(proposalCount.rows[0].count).toBe(1);
        checks.push("proposal idempotency");

        // 2. The proposal call is audited against the personal token, with a linked trace.
        const audit = await proposalAudit(pool, {
          profileId: author.actor.profileId,
          tokenId: writeTokenId,
          leadId,
          idempotencyKey: proposal.idempotencyKey,
        });
        const auditedToken = await pool.query<{ token_id: string | null }>(
          "select token_id from mcp_tool_calls where id=$1",
          [audit.mcpToolCallId],
        );
        expect(auditedToken.rows[0].token_id).toBe(writeTokenId);
        expect(audit.mcpTraceId).toMatch(/^[0-9a-f-]{36}$/i);
        checks.push("MCP call audited against personal token");

        // 3. Exact status before any decision: raw nulls, never invented values.
        const initial = await listExact(baseUrl, writeToken, proposal.proposalId);
        expect(initial).toHaveLength(1);
        expect(initial[0]).toMatchObject({
          id: proposal.proposalId,
          action: "propose_agent_dispatch",
          status: "pending",
          draftReply: { dispatchState: null, runStatus: null, reviewStatus: null },
        });
        checks.push("initial exact status");

        // 4. The proposer cannot approve their own dispatch.
        await expect(
          decideApprovalCommand(author, {
            id: proposal.proposalId,
            decision: "approved",
            idempotencyKey: randomUUID(),
          }),
        ).rejects.toThrow();
        checks.push("proposer cannot approve own dispatch");

        // 5. Dispatch through the real decision command; the real n8n worker calls back.
        await decideApprovalCommand(reviewerA, {
          id: proposal.proposalId,
          decision: "approved",
          idempotencyKey: randomUUID(),
        });
        const callbacked = await waitForReview(pool, proposal.proposalId);
        expect(callbacked).toMatchObject({
          dispatch_state: "received",
          run_status: "waiting_approval",
          review_status: "pending",
          lead_id: leadId,
        });
        const worker = provenance(callbacked);
        expect(worker.workerExecutionId).toMatch(/\S/);
        expect(["provider", "deterministic_fallback", "unknown"]).toContain(worker.source);
        checks.push("bound worker callback and worker execution id");

        const pending = await listExact(baseUrl, writeToken, proposal.proposalId);
        expect(pending[0]).toMatchObject({
          draftReply: {
            dispatchState: "received",
            runStatus: "waiting_approval",
            reviewStatus: "pending",
          },
        });
        checks.push("pending review status");

        // 6. Final review: distinct reviewer edits the draft; the decision is idempotent.
        const reviewId = callbacked.review_id!;
        const context = (
          await pool.query<{ context_data: Json | null }>(
            "select context_data from human_approvals where id=$1",
            [reviewId],
          )
        ).rows[0].context_data;
        const originalDraft =
          typeof context?.draft_message === "string" ? context.draft_message : "";
        expect(originalDraft.trim().length).toBeGreaterThan(0);
        originalDrafts.push(originalDraft);

        const finalInput = {
          id: reviewId,
          decision: "approved" as const,
          finalDraftMessage: editedFinalDraft,
          idempotencyKey: randomUUID(),
        };
        await decideApprovalCommand(reviewerB, finalInput);
        await decideApprovalCommand(reviewerB, finalInput);
        await expect(
          decideApprovalCommand(reviewerB, {
            ...finalInput,
            finalDraftMessage: "A different final draft under the same key",
          }),
        ).rejects.toThrow();
        checks.push("final decision idempotency");

        const decided = await dispatchRow(pool, proposal.proposalId);
        expect(decided).toMatchObject({
          dispatch_state: "received",
          run_status: "completed",
          review_status: "approved",
          output_data: expect.objectContaining({
            draft_message: originalDraft,
            final_draft_message: editedFinalDraft,
            final_draft_edited: true,
          }),
        });
        const finalized = await pool.query<{ diff_data: Json | null }>(
          "select diff_data from activity_logs where object_id=$1 and action='finalized reply draft'",
          [reviewId],
        );
        expect(finalized.rowCount).toBe(1);
        expect(JSON.stringify(finalized.rows)).not.toContain(editedFinalDraft);
        expect(JSON.stringify(finalized.rows)).not.toContain(originalDraft);
        checks.push("edited final draft persisted once with redacted evidence");

        const applied = await listExact(baseUrl, writeToken, proposal.proposalId);
        expect(applied[0]).toMatchObject({
          status: "approved",
          draftReply: {
            dispatchState: "received",
            runStatus: "completed",
            reviewStatus: "approved",
          },
        });
        checks.push("applied exact status");

        const deciders = await pool.query<{ actor_id: string }>(
          `select actor_id from activity_logs
            where actor_type='user' and object_id in ($1,$2)
              and action in ('approved approval','rejected approval')`,
          [proposal.proposalId, reviewId],
        );
        const deciderIds = new Set(deciders.rows.map((row) => row.actor_id));
        expect([...deciderIds].sort()).toEqual(
          [reviewerA.actor.profileId, reviewerB.actor.profileId].sort(),
        );
        expect(deciderIds.has(author.actor.profileId)).toBe(false);
        checks.push("two distinct reviewers, never the proposer");

        cases.push({
          case: "accept_edit",
          leadId,
          proposalId: proposal.proposalId,
          proposalApprovalId: proposal.proposalId,
          reviewApprovalId: reviewId,
          runId: callbacked.run_id,
          attemptId: callbacked.attempt_id,
          workerExecutionId: worker.workerExecutionId,
          source: worker.source,
          mcpToolCallId: audit.mcpToolCallId,
          mcpTraceId: audit.mcpTraceId,
          states: { dispatch: "received", run: "completed", review: "approved" },
          finalDraftEdited: true,
        });

        // 7. Rejected dispatch: no run, no delivery, proposal stays readable as rejected.
        const rejectedLead = await makeLead(pool, author.actor.profileId);
        const rejectedProposal = await propose(baseUrl, writeToken, rejectedLead);
        const rejectedAudit = await proposalAudit(pool, {
          profileId: author.actor.profileId,
          tokenId: writeTokenId,
          leadId: rejectedLead,
          idempotencyKey: rejectedProposal.idempotencyKey,
        });
        await decideApprovalCommand(reviewerA, {
          id: rejectedProposal.proposalId,
          decision: "rejected",
          idempotencyKey: randomUUID(),
        });
        const dispatchCount = await pool.query<{ count: number }>(
          "select count(*)::int as count from governed_reply_dispatches where proposal_id=$1",
          [rejectedProposal.proposalId],
        );
        expect(dispatchCount.rows[0].count).toBe(0);
        const runCount = await pool.query<{ count: number }>(
          "select count(*)::int as count from agent_runs where input_data->>'governed_reply_proposal_id'=$1",
          [rejectedProposal.proposalId],
        );
        expect(runCount.rows[0].count).toBe(0);
        expect(await listExact(baseUrl, writeToken, rejectedProposal.proposalId)).toMatchObject([
          {
            status: "rejected",
            draftReply: { dispatchState: null, runStatus: null, reviewStatus: null },
          },
        ]);
        cases.push({
          case: "rejected_dispatch",
          leadId: rejectedLead,
          proposalId: rejectedProposal.proposalId,
          proposalApprovalId: rejectedProposal.proposalId,
          reviewApprovalId: null,
          runId: null,
          attemptId: null,
          workerExecutionId: null,
          source: null,
          mcpToolCallId: rejectedAudit.mcpToolCallId,
          mcpTraceId: rejectedAudit.mcpTraceId,
          states: { dispatch: null, run: null, review: null },
          finalDraftEdited: null,
        });
        checks.push("rejected dispatch creates no run or delivery");

        // 8. Final rejection: the stored run state is read, not assumed.
        const thirdLead = await makeLead(pool, author.actor.profileId);
        const thirdProposal = await propose(baseUrl, writeToken, thirdLead);
        const thirdAudit = await proposalAudit(pool, {
          profileId: author.actor.profileId,
          tokenId: writeTokenId,
          leadId: thirdLead,
          idempotencyKey: thirdProposal.idempotencyKey,
        });
        await decideApprovalCommand(reviewerA, {
          id: thirdProposal.proposalId,
          decision: "approved",
          idempotencyKey: randomUUID(),
        });
        const thirdCallback = await waitForReview(pool, thirdProposal.proposalId);
        if (typeof thirdCallback.output_data?.draft_message === "string") {
          originalDrafts.push(thirdCallback.output_data.draft_message);
        }
        const thirdWorker = provenance(thirdCallback);
        await decideApprovalCommand(reviewerB, {
          id: thirdCallback.review_id!,
          decision: "rejected",
          notes: "Native rehearsal rejection",
          idempotencyKey: randomUUID(),
        });
        const rejectedReview = await dispatchRow(pool, thirdProposal.proposalId);
        // decideApprovalInTransaction completes the linked waiting run for an approved or
        // rejected decision (approvals.ts), so the one stored domain value is completed.
        expect(rejectedReview?.run_status).toBe("completed");
        expect(rejectedReview?.output_data?.final_draft_message).toBeUndefined();
        expect(rejectedReview?.review_status).toBe("rejected");
        expect(await listExact(baseUrl, writeToken, thirdProposal.proposalId)).toMatchObject([
          {
            draftReply: {
              dispatchState: "received",
              runStatus: rejectedReview!.run_status,
              reviewStatus: "rejected",
            },
          },
        ]);
        cases.push({
          case: "rejected_review",
          leadId: thirdLead,
          proposalId: thirdProposal.proposalId,
          proposalApprovalId: thirdProposal.proposalId,
          reviewApprovalId: thirdCallback.review_id,
          runId: rejectedReview!.run_id,
          attemptId: rejectedReview!.attempt_id,
          workerExecutionId: thirdWorker.workerExecutionId,
          source: thirdWorker.source,
          mcpToolCallId: thirdAudit.mcpToolCallId,
          mcpTraceId: thirdAudit.mcpTraceId,
          states: {
            dispatch: rejectedReview!.dispatch_state,
            run: rejectedReview!.run_status,
            review: rejectedReview!.review_status,
          },
          finalDraftEdited: false,
        });
        checks.push("final rejection stored domain run state, no final draft");

        // 9. Access loss: another profile, a missing id, a revoked token, then lead row scope.
        expect(await listExact(baseUrl, outsiderToken, proposal.proposalId)).toEqual([]);
        expect(await listExact(baseUrl, writeToken, randomUUID())).toEqual([]);
        checks.push("inaccessible and missing proposals return []");

        const revoked = await fetch(`${baseUrl}/api/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${lostToken}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "whoami", arguments: {} },
          }),
        });
        expect(revoked.ok).toBe(false);
        checks.push("revoked personal token rejected");

        // Sales holds `leads.view` as a role grant, so a resource-specific deny override on this
        // lead is what removes real row-level visibility. Revoking the override restores it.
        const override = await pool.query<{ id: string }>(
          `insert into permission_overrides(
             profile_id,capability,effect,resource_type,resource_id,reason,granted_by
           ) values($1,'leads.view','deny','lead',$2,'Native rehearsal lead access loss',$3)
           returning id`,
          [author.actor.profileId, leadId, reviewerA.actor.profileId],
        );
        expect(await listExact(baseUrl, writeToken, proposal.proposalId)).toEqual([]);
        await pool.query(
          "update permission_overrides set revoked_at=now(),revoked_by=$2 where id=$1",
          [override.rows[0].id, reviewerA.actor.profileId],
        );
        expect(await listExact(baseUrl, writeToken, proposal.proposalId)).toMatchObject([
          {
            draftReply: {
              dispatchState: "received",
              runStatus: "completed",
              reviewStatus: "approved",
            },
          },
        ]);
        checks.push("lead-scoped leads.view loss and recovery change exact status visibility");

        handoffCount = await readHandoffCount(pool);
        expect(handoffCount).toBe(0);
        checks.push("zero manual-send handoffs");
        expect(cases).toHaveLength(3);
        await writeReceipt("pass", null);
      } catch (error) {
        await writeReceipt("fail", error instanceof Error ? error.name : "unknown");
        throw error;
      }
    }, 240_000);
  });
}
