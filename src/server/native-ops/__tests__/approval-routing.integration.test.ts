import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/server/db/neon.server";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-migrations";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import { getProfileById } from "@/server/repositories/profiles";
import { createApproval, notifyPendingApproval } from "@/server/repositories/approvals";
import { approvalRoutes } from "@/server/commands/approval-routing.server";
import { notifyApprovalReviewer } from "@/server/workflows/approval-routing.server";
import { scan } from "../checks.server";
import { requestCheck, runDueJobs, runJob } from "../worker.server";

const holder = vi.hoisted(() => ({ pool: null as Pool | null }));
vi.mock("@/server/db/neon.server", () => ({
  query: async (sql: string, values: unknown[], db?: Queryable) =>
    (await (db ?? holder.pool!).query(sql, values)).rows,
  queryOne: async (sql: string, values: unknown[], db?: Queryable) =>
    (await (db ?? holder.pool!).query(sql, values)).rows[0] ?? null,
  transaction: async <T>(work: (db: Queryable) => Promise<T>) => {
    const client = await holder.pool!.connect();
    try {
      await client.query("begin");
      const result = await work(client as unknown as Queryable);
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

const sales = randomUUID();
const manager = randomUUID();
const other = randomUUID();
const admin = randomUUID();
const clientId = randomUUID();
const leadId = randomUUID();
const tokenId = randomUUID();
const productId = randomUUID();
const engagementId = randomUUID();
const fixtureApprovalIds: string[] = [];
const fixtureRunIds: string[] = [];
const sql = () => holder.pool!;

async function actor(id: string) {
  return loadAuthorizationForProfile((await getProfileById(id))!);
}

function proposal(action: string, target: Record<string, string>) {
  return {
    action,
    proposal_key: `${tokenId}:${randomUUID()}`,
    proposed_by_profile_id: sales,
    proposed_by_token_id: tokenId,
    token_name: "Routing fixture",
    ...target,
  };
}

async function insertProposal(context: Record<string, unknown>, assignedTo: string | null) {
  const id = randomUUID();
  await sql().query(
    `insert into human_approvals(id,approval_type,requested_by,requested_by_profile_id,assigned_to,status,context_data,created_at)
     values($1,'agent_action',$2,$2,$3,'pending',$4::jsonb,now()-interval '5 hours')`,
    [id, sales, assignedTo, JSON.stringify(context)],
  );
  return id;
}

describe.runIf(Boolean(process.env.DATABASE_TEST_URL))("approval routing", () => {
  beforeAll(async () => {
    vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
    vi.stubEnv("CLIENTOPS_NATIVE_OPS", "true");
    vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "true");
    vi.stubEnv("VERCEL_PROJECT_ID", "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ");
    vi.stubEnv("VERCEL_ENV", "production");
    holder.pool = new Pool({ connectionString: process.env.DATABASE_TEST_URL });
    await runClientOpsMigrations(
      holder.pool,
      await Promise.all(
        CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
          path,
          sql: await readFile(path, "utf8"),
        })),
      ),
    );
    for (const [id, role] of [
      [manager, "manager"],
      [sales, "sales"],
      [other, "sales"],
      [admin, "admin"],
    ] as const) {
      await sql().query(
        "insert into profiles(id,email,name,role,status,manager_profile_id) values($1,$2,$1,$3,'active',$4)",
        [id, `${id}@routing.invalid`, role, id === sales ? manager : null],
      );
    }
    await sql().query(
      "insert into clients(id,company_name,account_owner) values($1,'Routing client',$2)",
      [clientId, sales],
    );
    await sql().query(
      "insert into leads(id,company_name,assigned_to,status) values($1,'Routing lead',$2,'new')",
      [leadId, sales],
    );
    await sql().query(
      "insert into products(id,name,billing_type) values($1,'Routing product','retainer')",
      [productId],
    );
    await sql().query(
      `insert into engagements(id,client_id,product_id,owner,billing_period,start_date,status,value)
       values($1,$2,$3,$4,'monthly',current_date,'active',12000)`,
      [engagementId, clientId, productId, sales],
    );
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!holder.pool) return;
    const actors = [sales, manager, other, admin];
    await holder.pool.query("delete from notifications where user_id=any($1::text[])", [actors]);
    await holder.pool.query("delete from native_ops_findings where actor_id=any($1::text[])", [
      actors,
    ]);
    await holder.pool.query(
      "delete from native_ops_attempts where job_id in (select id from native_ops_jobs where actor_id=any($1::text[]))",
      [actors],
    );
    await holder.pool.query("delete from native_ops_jobs where actor_id=any($1::text[])", [actors]);
    const ownerDigest = createHash("sha256")
      .update(JSON.stringify([admin]))
      .digest("hex");
    await holder.pool.query("delete from native_ops_checkpoints where role_key like $1", [
      `%:${ownerDigest}`,
    ]);
    await holder.pool.query(
      "delete from activity_logs where object_type='approval' and object_id in (select id from human_approvals where requested_by=$1)",
      [sales],
    );
    if (fixtureApprovalIds.length) {
      await holder.pool.query("delete from notifications where object_id=any($1::uuid[])", [
        fixtureApprovalIds,
      ]);
      await holder.pool.query(
        "delete from activity_logs where object_type='approval' and object_id=any($1::uuid[])",
        [fixtureApprovalIds],
      );
      await holder.pool.query("delete from human_approvals where id=any($1::uuid[])", [
        fixtureApprovalIds,
      ]);
    }
    if (fixtureRunIds.length)
      await holder.pool.query("delete from agent_runs where id=any($1::uuid[])", [fixtureRunIds]);
    await holder.pool.query("delete from engagements where id=$1", [engagementId]);
    await holder.pool.query("delete from products where id=$1", [productId]);
    await holder.pool.query("delete from human_approvals where requested_by=$1", [sales]);
    await holder.pool.query("delete from clients where id=$1", [clientId]);
    await holder.pool.query("delete from leads where id=$1", [leadId]);
    await holder.pool.query("delete from profiles where id=any($1::text[])", [actors]);
    await holder.pool.end();
    holder.pool = null;
  });

  it("shows an overdue MCP proposal to its eligible reviewer and hides it from an unrelated rep", async () => {
    const id = await insertProposal(
      proposal("propose_touchpoint_note", {
        client_id: clientId,
        note: "Called the buyer",
        occurred_at: "2026-12-20T02:00:00.000Z",
      }),
      manager,
    );
    const reviewer = await scan(await actor(manager), "approvals");
    expect(reviewer.filter((row) => row.subjectId === id).map((row) => row.rule)).toEqual([
      "overdue",
    ]);
    expect((await scan(await actor(other), "approvals")).some((row) => row.subjectId === id)).toBe(
      false,
    );
    expect(
      (await sql().query("select status from human_approvals where id=$1", [id])).rows[0].status,
    ).toBe("pending");
  });

  it("surfaces one routing exception when the proposal subject cannot be resolved", async () => {
    const id = await insertProposal(
      proposal("propose_agent_dispatch", { lead_id: randomUUID(), workflow_type: "draft_reply" }),
      manager,
    );
    const operator = await scan(await actor(admin), "approvals");
    expect(operator.filter((row) => row.subjectId === id).map((row) => row.rule)).toEqual([
      "missing_owner",
    ]);
    expect((await scan(await actor(other), "approvals")).some((row) => row.subjectId === id)).toBe(
      false,
    );
  });

  it("routes assigned and unassigned approvals from a separate scheduled owner without deciding", async () => {
    const id = await insertProposal(
      proposal("propose_agent_dispatch", { lead_id: leadId, workflow_type: "draft_reply" }),
      manager,
    );
    const unassigned = await insertProposal(
      proposal("propose_agent_dispatch", { lead_id: leadId, workflow_type: "draft_reply" }),
      null,
    );
    const notices = (approval: string) =>
      sql().query("select user_id,type from notifications where object_id=$1 order by user_id", [
        approval,
      ]);
    const manualJob = await requestCheck(await actor(manager), "approvals", randomUUID());
    expect(await runJob(manualJob.id)).toBe("completed");
    expect((await notices(id)).rows).toEqual([]);

    vi.stubEnv("CLIENTOPS_OPS_OWNER_IDS", admin);
    vi.stubEnv("CLIENTOPS_OPS_OWNER_SHA256", createHash("sha256").update(admin).digest("hex"));
    vi.stubEnv("CLIENTOPS_OPS_SCHEDULE", "true");
    vi.stubEnv("CRON_SECRET", "a".repeat(32));
    const now = Date.now();
    await runDueJobs(5, now);
    await runDueJobs(5, now);
    await runDueJobs(5, now + 15 * 60_000);
    expect((await notices(id)).rows).toEqual([{ user_id: manager, type: "approval_escalated" }]);
    expect((await notices(unassigned)).rows).toEqual([
      { user_id: manager, type: "approval_escalated" },
    ]);
    const exceptions = await sql().query(
      "select action from activity_logs where object_id=$1 and action='approval routing exception'",
      [unassigned],
    );
    expect(exceptions.rowCount).toBe(0);
    expect(
      (await scan(await actor(admin), "approvals")).some(
        (row) => row.subjectId === unassigned && row.rule === "overdue",
      ),
    ).toBe(true);
    expect(
      (await sql().query("select status,sla_escalated_at from human_approvals where id=$1", [id]))
        .rows[0],
    ).toMatchObject({ status: "pending" });
  });

  it("notifies an agent-backed reply approval only after the run enters waiting_approval", async () => {
    const runId = randomUUID();
    fixtureRunIds.push(runId);
    await sql().query(
      `insert into agent_runs(id,agent_name,workflow_type,subject_type,subject_id,status)
       values($1,'Reply Draft Agent','draft_reply','lead',$2,'running')`,
      [runId, leadId],
    );
    const approval = await createApproval({
      agent_run_id: runId,
      approval_type: "message_send",
      requested_by: "Reply Draft Agent",
      context_data: { lead_id: leadId, draft_message: "Disposable draft" },
      deferNotification: true,
    });
    fixtureApprovalIds.push(approval.id);
    const notices = () =>
      sql().query("select user_id,type from notifications where object_id=$1 order by user_id", [
        approval.id,
      ]);
    expect((await notices()).rows).toEqual([]);
    await notifyPendingApproval(approval);
    expect((await notices()).rows).toEqual([]);
    await sql().query("update agent_runs set status='waiting_approval' where id=$1", [runId]);
    const route = (await approvalRoutes(sql() as unknown as Queryable, [approval.id])).get(
      approval.id,
    );
    expect(route?.reviewer).toBe(manager);
    await notifyPendingApproval(approval);
    expect((await notices()).rows).toEqual([{ user_id: manager, type: "approval_pending" }]);
    await sql().query("update agent_runs set status='completed' where id=$1", [runId]);
  });

  it("escalates unassigned agent approvals to the subject owner's eligible manager", async () => {
    const runId = randomUUID();
    fixtureRunIds.push(runId);
    await sql().query(
      `insert into agent_runs(id,agent_name,workflow_type,subject_type,subject_id,status)
       values($1,'Reply Draft Agent','draft_reply','lead',$2,'waiting_approval')`,
      [runId, leadId],
    );
    const replyApproval = await createApproval({
      agent_run_id: runId,
      approval_type: "message_send",
      requested_by: "Reply Draft Agent",
      context_data: { lead_id: leadId, draft_message: "Disposable draft" },
      deferNotification: true,
    });
    const riskApproval = await createApproval({
      approval_type: "cs_risk_review",
      requested_by: "Renewal Risk Agent",
      context_data: { engagement_id: engagementId },
      deferNotification: true,
    });
    fixtureApprovalIds.push(replyApproval.id, riskApproval.id);
    const notices = (approval: string) =>
      sql().query("select user_id,type from notifications where object_id=$1 order by user_id", [
        approval,
      ]);
    const forReview = (approval: typeof replyApproval) => ({
      id: approval.id,
      assigned_to: approval.assigned_to ?? null,
      requested_by_profile_id: approval.requested_by_profile_id ?? null,
      requested_by: approval.requested_by ?? null,
      approval_type: approval.approval_type ?? null,
      context_data: approval.context_data,
    });
    await expect(
      notifyApprovalReviewer(
        sql() as unknown as Queryable,
        forReview(replyApproval),
        "Approval overdue: Message send",
      ),
    ).resolves.toBe("notified");
    await expect(
      notifyApprovalReviewer(
        sql() as unknown as Queryable,
        forReview(riskApproval),
        "Approval overdue: CS risk review",
      ),
    ).resolves.toBe("notified");
    expect((await notices(replyApproval.id)).rows).toEqual([
      { user_id: manager, type: "approval_escalated" },
    ]);
    expect((await notices(riskApproval.id)).rows).toEqual([
      { user_id: manager, type: "approval_escalated" },
    ]);
  });
});
