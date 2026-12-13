import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { executeMcpTool, MCP_TOOLS, type McpToolContext } from "@/lib/mcp/tools.server";
import type { PermissionOverride } from "@/lib/admin/types";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
import { getProfileById } from "@/server/repositories/profiles";
import { createOAuthMcpAccess } from "@/server/mcp/oauth-access.server";
import { handleMcpRequest } from "@/server/mcp/protocol.server";
import { recordMcpToolCallTrace } from "@/server/mcp/tool-call-trace.server";

const db = vi.hoisted(() => ({ client: null as PoolClient | null, pool: null as Pool | null }));
vi.mock("@/server/db/neon.server", () => ({
  query: async (sql: string, args: readonly unknown[]) =>
    (await (db.client ?? db.pool)!.query(sql, [...args])).rows,
  queryOne: async (sql: string, args: readonly unknown[]) =>
    (await (db.client ?? db.pool)!.query(sql, [...args])).rows[0] ?? null,
}));

const author = "reply-tracker-author-" + randomUUID();
const colleague = "reply-tracker-colleague-" + randomUUID();
const manager = "reply-tracker-manager-" + randomUUID();
const original = "Private generated text";
const final = "多謝查詢！\n\nHere is the reviewed reply.";
const tool = MCP_TOOLS.find((entry) => entry.definition.name === "list_my_proposals")!;
let pool: Pool;
let caller: McpToolContext, colleagueContext: McpToolContext, managerContext: McpToolContext;

type Fixture = {
  manual?: boolean;
  owner?: string;
  proposalStatus?: string;
  run?: "running" | "waiting_approval" | "completed" | "failed" | null;
  review?: "pending" | "approved" | "rejected" | null;
  delivery?: string;
  time?: string;
  reviewAttemptId?: string;
  finalText?: string | null;
};

async function seed(options: Fixture = {}) {
  const owner = options.owner ?? author;
  const manual = options.manual ?? false;
  const proposalId = manual ? null : randomUUID();
  const runStatus = options.run === undefined ? "completed" : options.run;
  const reviewStatus = options.review === undefined ? "approved" : options.review;
  const runId = runStatus ? randomUUID() : null;
  const reviewId = runId && reviewStatus ? randomUUID() : null;
  const leadId = randomUUID();
  const attemptId = randomUUID();
  const time = options.time ?? "2026-12-01T09:00:00.123456Z";
  const client = db.client!;
  await client.query(
    "insert into leads(id,company_name,assigned_to) values ($1,'Example Studio',$2)",
    [leadId, owner],
  );
  if (proposalId) {
    await client.query(
      `insert into human_approvals(id,approval_type,status,requested_by_profile_id,context_data,created_at)
       values ($1,'agent_action',$2,$3,$4,$5)`,
      [
        proposalId,
        options.proposalStatus ?? "approved",
        owner,
        JSON.stringify({
          action: "propose_agent_dispatch",
          workflow_type: "draft_reply",
          lead_id: leadId,
          proposed_by_profile_id: owner,
          proposed_by_token_id: randomUUID(),
          token_name: "Previous token",
          proposal_key: randomUUID(),
        }),
        time,
      ],
    );
  }
  if (runId) {
    const input = {
      lead_id: leadId,
      ...(proposalId ? { governed_reply_proposal_id: proposalId } : {}),
    };
    const output = {
      draft_message: manual ? final : original,
      approval_id: reviewId,
      ...(manual && reviewStatus === "approved" ? { handoff_status: "awaiting_manual_send" } : {}),
      ...(proposalId ? { governed_reply_proposal_id: proposalId, attempt_id: attemptId } : {}),
      ...(proposalId && reviewStatus === "approved"
        ? {
            reply_draft_approval_id: reviewId,
            final_draft_message: options.finalText === undefined ? final : options.finalText,
            finalized_at: time,
            finalized_by: colleague,
            final_draft_edited: options.finalText !== original,
          }
        : {}),
    };
    await client.query(
      `insert into agent_runs(id,agent_name,workflow_type,subject_type,subject_id,created_by,trigger_type,
           status,attempt_id,input_data,output_data,created_at,outcome_code)
       values ($1,'Reply','draft_reply','lead',$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        runId,
        leadId,
        manual ? owner : colleague,
        manual ? "manual" : "orchestrator",
        runStatus,
        attemptId,
        input,
        output,
        time,
        manual && reviewStatus === "approved" ? "awaiting_manual_send" : null,
      ],
    );
    if (proposalId) {
      await client.query(
        "insert into governed_reply_dispatches(proposal_id,agent_run_id,state) values ($1,$2,$3)",
        [proposalId, runId, options.delivery ?? "received"],
      );
    }
    if (reviewId) {
      await client.query(
        `insert into human_approvals(id,agent_run_id,approval_type,status,context_data,decided_at)
         values ($1,$2,$3,$4,$5,$6)`,
        [
          reviewId,
          runId,
          manual ? "message_send" : "reply_draft_review",
          reviewStatus,
          {
            lead_id: leadId,
            draft_message: manual ? final : original,
            ...(proposalId
              ? {
                  governed_reply_proposal_id: proposalId,
                  attempt_id: options.reviewAttemptId ?? attemptId,
                }
              : {}),
          },
          reviewStatus === "pending" ? null : time,
        ],
      );
      if (manual && reviewStatus === "approved") {
        await client.query(
          "insert into approval_message_handoffs(approval_id,handoff_status) values ($1,'awaiting_manual_send')",
          [reviewId],
        );
      }
    }
  }
  return { proposalId, runId, reviewId, leadId };
}

async function contextFor(id: string): Promise<McpToolContext> {
  const authorization = await loadAuthorizationForProfile((await getProfileById(id))!);
  return {
    authorization,
    session: authorization.session,
    credential: { kind: "oauth", clientId: "grok-test" },
    tokenName: "Grok",
    scopes: ["read"],
  };
}

function denied(
  capability: PermissionOverride["capability"],
  resourceType?: string,
  resourceId?: string,
) {
  return {
    ...caller,
    authorization: {
      ...caller.authorization,
      overrides: [
        { profileId: author, capability, effect: "deny" as const, resourceType, resourceId },
      ],
    },
  };
}

async function track(args: Record<string, unknown> = {}, context = caller) {
  const read = await executeMcpTool(tool, context, { view: "reply_drafts", ...args });
  expect(read.errorCode).toBeNull();
  return JSON.parse(read.result.content[0].text) as {
    items: {
      runId: string | null;
      proposalId: string | null;
      stage: string;
      finalDraftMessage?: string | null;
    }[];
    nextCursor: string | null;
  };
}

describe.skipIf(!process.env.DATABASE_TEST_URL)(
  "personal reply drafts through the MCP registry",
  () => {
    beforeAll(async () => {
      pool = new Pool({ connectionString: process.env.DATABASE_TEST_URL });
      db.pool = pool;
      await runClientOpsMigrations(
        pool,
        await Promise.all(
          CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
            path,
            sql: await readFile(path, "utf8"),
          })),
        ),
      );
      await pool.query(
        "insert into profiles(id,name,role,status) values ($1,'Sales A','sales','active'),($2,'Sales B','sales','active'),($3,'Manager','manager','active')",
        [author, colleague, manager],
      );
      [caller, colleagueContext, managerContext] = await Promise.all(
        [author, colleague, manager].map(contextFor),
      );
    });
    beforeEach(async () => {
      db.client = await pool.connect();
      await db.client.query("begin");
    });
    afterEach(async () => {
      try {
        await db.client?.query("rollback");
      } finally {
        db.client?.release();
        db.client = null;
      }
    });
    afterAll(async () => {
      if (pool) {
        try {
          await pool.query("delete from profiles where id=any($1::text[])", [
            [author, colleague, manager],
          ]);
        } finally {
          await pool.end();
          db.pool = null;
        }
      }
    });

    it("keeps verified current replies in the briefing only until superseded, sent or reassigned", async () => {
      const { readyBriefingReplies } = await import("@/server/read-models/requested-reply-drafts");
      const read = () =>
        readyBriefingReplies(
          caller.authorization,
          { zone: "Asia/Singapore", since: "2026-12-11", now: "2026-12-14T04:00:00Z" },
          db.client!,
        );
      const recent = await seed({ time: "2026-12-10T16:00:00.000Z" });
      const manual = await seed({ manual: true, time: "2026-12-12T16:00:00.000Z" });
      await seed({ time: "2026-12-10T15:59:59.999Z" });
      await seed({ time: "2026-12-13T15:59:59.999Z", finalText: null });
      const rows = await read();
      expect(rows.map((r) => r.runId).sort()).toEqual([recent.runId, manual.runId].sort());
      expect(JSON.stringify(rows)).not.toContain(final);
      await db.client!.query(
        "update approval_message_handoffs set handoff_status='manual_send_recorded',recorded_at=now(),recorded_by=$1,sent_reference='test' where approval_id=$2",
        [author, manual.reviewId],
      );
      await db.client!.query(
        "update agent_runs set outcome_code='manual_send_recorded',output_data=output_data||jsonb_build_object('handoff_status','manual_send_recorded') where id=$1",
        [manual.runId],
      );
      expect(await read()).toHaveLength(1);
      const open = await seed({
        review: "pending",
        run: "waiting_approval",
        time: "2026-12-13T15:59:59.999Z",
      });
      await db.client!.query(
        "update human_approvals set status='superseded',superseded_by=$1 where id=$2",
        [recent.reviewId, open.reviewId],
      );
      expect(await read()).toHaveLength(1);
      expect((await read()).map((x) => x.runId)).toEqual([recent.runId]);
      const { replies } = await import("../../native-ops/briefing-inbox.server");
      const account = randomUUID();
      await db.client!.query(
        "insert into accounts(id,name,account_owner)values($1,'Hidden customer',$2)",
        [account, colleague],
      );
      await db.client!.query("update leads set account_id=$1 where id=$2", [
        account,
        recent.leadId,
      ]);
      const result = await replies(
        caller.authorization,
        {
          date: "2026-12-14",
          zone: "Asia/Singapore",
          since: "2026-12-11",
          now: "2026-12-14T04:00:00Z",
        },
        db.client!,
      );
      expect.soft(result).toEqual([]);
      await db.client!.query("update leads set account_id=null where id=$1", [recent.leadId]);
      const reassigned = recent;
      await db.client!.query("update leads set assigned_to=$1 where id=$2", [
        colleague,
        reassigned.leadId,
      ]);
      expect(await read()).toEqual([]);
    });
    it("lists my proposals across credentials and my direct requests, and copies only the reviewed wording", async () => {
      const governed = await seed();
      const manual = await seed({ manual: true });
      const foreign = await seed({ owner: colleague });
      const list = await track();
      expect(list.items).toHaveLength(2);
      expect(list.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            proposalId: governed.proposalId,
            runId: governed.runId,
            stage: "draft_approved",
            leadId: governed.leadId,
            companyName: "Example Studio",
          }),
          expect.objectContaining({
            proposalId: null,
            runId: manual.runId,
            stage: "draft_approved",
          }),
        ]),
      );
      expect(JSON.stringify(list)).not.toContain("finalDraftMessage");
      for (const runId of [governed.runId, manual.runId]) {
        expect((await track({ run_id: runId })).items[0].finalDraftMessage).toBe(final);
      }
      expect((await track({ run_id: foreign.runId })).items).toEqual([]);
      expect((await track({ run_id: governed.runId }, colleagueContext)).items).toEqual([]);
      const personal = {
        ...caller,
        credential: { kind: "personal" as const, tokenId: randomUUID() },
      };
      expect(await track({}, personal)).toEqual(list);
    });

    it("returns the exact approved copy through a read-only OAuth tools/call and audits only metadata", async () => {
      const { runId } = await seed();
      const baseUrl = "https://clientops.example.test";
      const oauth = createOAuthMcpAccess(
        { baseUrl, resource: baseUrl + "/api/mcp", issuer: "https://auth.example.test" },
        {
          verify: async () => ({ profileId: author, clientId: "grok-fixture" }),
          loadAuthorization: async () => caller.authorization,
        },
      );
      const response = await handleMcpRequest(
        new Request(baseUrl + "/api/mcp", {
          method: "POST",
          headers: {
            authorization: "Bearer synthetic.oauth.tracker",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "list_my_proposals",
              arguments: { view: "reply_drafts", run_id: runId },
            },
          }),
        }),
        {
          resolveToken: async () => null,
          resolveOAuthToken: oauth!.resolveOAuthToken,
          recordToolCall: recordMcpToolCallTrace,
        },
      );
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(JSON.parse(payload.result.content[0].text).items[0].finalDraftMessage).toBe(final);
      const { rows } = await db.client!.query(
        `select c.credential_kind,c.oauth_client_id,t.input_params,t.output_result
        from mcp_tool_calls c join agent_tool_calls t on t.mcp_tool_call_id=c.id
        where c.profile_id=$1 and c.tool='list_my_proposals'`,
        [author],
      );
      expect(rows).toEqual([
        {
          credential_kind: "oauth",
          oauth_client_id: "grok-fixture",
          input_params: null,
          output_result: null,
        },
      ]);
    });

    it("withholds text when approval or evidence is missing, rejected, or bound to another attempt", async () => {
      const pending = await seed({ run: "waiting_approval", review: "pending" });
      const rejected = await seed({ review: "rejected" });
      const unreviewed = await seed({ manual: true, review: null });
      const broken = await seed({ reviewAttemptId: randomUUID() });
      const missingFinal = await seed({ finalText: null });
      const unchanged = await seed({ finalText: original });
      expect((await track({ run_id: unchanged.runId })).items[0].finalDraftMessage).toBe(original);
      const manual = await seed({ manual: true });
      await db.client!.query("delete from approval_message_handoffs where approval_id=$1", [
        manual.reviewId,
      ]);
      for (const item of [pending, rejected, unreviewed, broken, manual, missingFinal]) {
        const reply = await track({ run_id: item.runId });
        expect(reply.items[0].finalDraftMessage).toBeNull();
        expect(JSON.stringify(reply)).not.toContain(original);
      }
    });

    it.each([
      { draft_message: "different original" },
      { draft_message: null },
      { final_draft_edited: false },
      { final_draft_edited: "true" },
      { final_draft_edited: null },
      { final_draft_message: original, final_draft_edited: true },
    ])("withholds governed copy when finalization evidence disagrees: %j", async (patch) => {
      const draft = await seed();
      await db.client!.query(
        "update agent_runs set output_data=output_data || $2::jsonb where id=$1",
        [draft.runId, JSON.stringify(patch)],
      );
      expect((await track({ run_id: draft.runId })).items[0].finalDraftMessage).toBeNull();
    });

    it.each([
      { draft_message: "different direct draft" },
      { handoff_status: "manual_send_recorded" },
      { handoff_status: null },
    ])(
      "withholds manual copy when the approved snapshot or handoff disagrees: %j",
      async (patch) => {
        const draft = await seed({ manual: true });
        await db.client!.query(
          "update agent_runs set output_data=output_data || $2::jsonb where id=$1",
          [draft.runId, JSON.stringify(patch)],
        );
        expect((await track({ run_id: draft.runId })).items[0].finalDraftMessage).toBeNull();
      },
    );

    it("applies current lead and final approval permissions before revealing content", async () => {
      const draft = await seed();
      expect(
        (await track({ run_id: draft.runId }, denied("leads.view", "lead", draft.leadId))).items,
      ).toEqual([]);
      const masked = await track(
        { run_id: draft.runId },
        denied("approvals.view", "human_approval", draft.reviewId!),
      );
      expect(masked.items[0].finalDraftMessage).toBeNull();
      expect(
        (await executeMcpTool(tool, denied("agents.view"), { view: "reply_drafts" })).errorCode,
      ).toBe("forbidden");
      const reassigned = await seed({ owner: manager });
      expect((await track({ run_id: reassigned.runId }, managerContext)).items).toHaveLength(1);
      await db.client!.query("update leads set assigned_to=$2 where id=$1", [
        reassigned.leadId,
        colleague,
      ]);
      expect((await track({ run_id: reassigned.runId }, managerContext)).items).toEqual([]);
    });

    it("separates dispatch approval, unconfirmed delivery and final review", async () => {
      const waiting = await seed({ proposalStatus: "pending", run: null, review: null });
      const declined = await seed({ proposalStatus: "rejected", run: null, review: null });
      const late = await seed({ run: "running", review: null, delivery: "unconfirmed" });
      const ready = await seed({ run: "waiting_approval", review: "pending" });
      expect((await track({ stage: "awaiting_dispatch_approval" })).items[0].proposalId).toBe(
        waiting.proposalId,
      );
      expect((await track({ stage: "request_declined" })).items[0].proposalId).toBe(
        declined.proposalId,
      );
      expect((await track({ stage: "delivery_unconfirmed" })).items[0]).toMatchObject({
        runId: late.runId,
        nextActor: "operator",
      });
      expect((await track({ stage: "awaiting_draft_review" })).items.map((i) => i.runId)).toEqual([
        ready.runId,
      ]);
    });

    it("reports contradictory review evidence as unavailable instead of inventing worker progress", async () => {
      const mixed = await seed({ run: "running", review: "approved", delivery: "accepted" });
      expect((await track({ run_id: mixed.runId })).items[0]).toMatchObject({
        stage: "status_unavailable",
        finalDraftMessage: null,
      });
      const closed = await seed({ run: "failed", review: null, delivery: "closed" });
      expect((await track({ run_id: closed.runId })).items[0].stage).toBe("stopped");
    });

    it.each([
      [true, "expired"],
      [false, "cancelled"],
    ] as const)(
      "tracks recovered open reviews as stopped (manual=%s, %s)",
      async (manual, outcome) => {
        const draft = await seed({ manual, run: "waiting_approval", review: "pending" });
        await db.client!.query(
          "update agent_runs set status='failed',outcome_code=$2,human_review_required=false where id=$1",
          [draft.runId, outcome],
        );
        await db.client!.query(
          "update human_approvals set status='rejected',recovery_outcome_code=$2,decided_at=now() where id=$1",
          [draft.reviewId, outcome],
        );
        expect((await track({ stage: "stopped" })).items.map((row) => row.runId)).toEqual([
          draft.runId,
        ]);
        expect((await track({ run_id: draft.runId })).items[0].finalDraftMessage).toBeNull();
      },
    );

    it("reports a partially committed historical manual review as unavailable", async () => {
      const draft = await seed({ manual: true, run: "running", review: "pending" });
      await db.client!.query("update agent_runs set output_data=null where id=$1", [draft.runId]);
      expect((await track({ run_id: draft.runId })).items[0].stage).toBe("status_unavailable");
    });

    it("filters before keyset pagination and preserves tied timestamps and microseconds", async () => {
      const recent = await seed({ manual: true, time: "2026-12-01T09:00:00.123457Z" });
      const firstTie = await seed();
      const secondTie = await seed({ manual: true });
      const thirdTie = await seed();
      const hidden = await seed({ time: "2026-12-02T00:00:00Z" });
      await seed({
        proposalStatus: "pending",
        run: null,
        review: null,
        time: "2026-12-03T00:00:00Z",
      });
      const context = denied("leads.view", "lead", hidden.leadId);
      const seen: (string | null)[] = [];
      let cursor: string | null = null;
      do {
        const page = await track(
          { limit: 1, stage: "draft_approved", ...(cursor ? { cursor } : {}) },
          context,
        );
        seen.push(...page.items.map((row) => row.runId));
        cursor = page.nextCursor;
        expect(seen.length).toBeLessThanOrEqual(4);
      } while (cursor);
      expect(seen[0]).toBe(recent.runId);
      expect(seen.slice(1).sort()).toEqual(
        [firstTie.runId, secondTie.runId, thirdTie.runId].sort(),
      );
    });

    it("rejects a cursor reused for a different profile or stage", async () => {
      await seed();
      await seed();
      const { nextCursor } = await track({ limit: 1, stage: "draft_approved" });
      expect(nextCursor).toBeTruthy();
      for (const [context, stage] of [
        [colleagueContext, "draft_approved"],
        [caller, "awaiting_draft_review"],
      ] as const) {
        const read = await executeMcpTool(tool, context, {
          view: "reply_drafts",
          stage,
          cursor: nextCursor,
        });
        expect(read.errorCode).toBe("invalid_input");
      }
    });

    it("omits malformed proposals and cross-lead manual requests", async () => {
      const invalid = await seed({ proposalStatus: "pending", run: null, review: null });
      await db.client!.query(
        "update human_approvals set context_data=context_data - 'proposed_by_token_id' where id=$1",
        [invalid.proposalId],
      );
      const manual = await seed({ manual: true });
      await db.client!.query(
        "update agent_runs set input_data=jsonb_set(input_data,'{lead_id}',to_jsonb($2::text)) where id=$1",
        [manual.runId, randomUUID()],
      );
      expect((await track()).items).toEqual([]);
    });

    it("rejects incompatible tracker inputs and malformed cursors using the MCP error contract", async () => {
      for (const args of [
        { stage: "draft_approved" },
        { view: "reply_drafts", status: "pending" },
        { view: "reply_drafts", proposal_id: randomUUID() },
        { view: "reply_drafts", cursor: "junk" },
        { view: "reply_drafts", stage: "sent" },
        { view: "reply_drafts", run_id: randomUUID(), stage: "draft_approved" },
      ]) {
        expect((await executeMcpTool(tool, caller, args)).errorCode).toBe("invalid_input");
      }
    });
  },
);
