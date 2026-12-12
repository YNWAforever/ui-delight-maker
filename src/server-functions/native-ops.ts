import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { checkRole, type CheckRole } from "@/lib/native-ops";
import { loadRequestAuthorization, requireCapability } from "@/server/auth/authorization.server";
import { query, queryOne } from "@/server/db/neon.server";
import { guard, setPolicy, type Job } from "@/server/native-ops/repository.server";
import { can, isOperator } from "@/server/native-ops/access.server";
import {
  visibleFindings,
  recordFindingDecision,
  decisionSchema,
} from "@/server/native-ops/findings.server";
import {
  runJob,
  requestCheck,
  scheduleReady,
  retryEnabled,
} from "@/server/native-ops/worker.server";
import { explanationConfig, explainFinding } from "@/server/native-ops/deepseek.server";

export const getNativeOps = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await loadRequestAuthorization();
  await requireCapability("agents.view", {}, ctx);
  guard(ctx);
  const id = ctx.actor.profileId;
  const [policies, jobs, findings, usage, legacy] = await Promise.all([
    query<{ role_key: CheckRole; version: number; paused: boolean }>(
      "select distinct on (role_key) role_key,version,paused from native_ops_policies order by role_key,version desc",
    ),
    query<
      Pick<Job, "id" | "role_key" | "state" | "attempts" | "outcome" | "created_at" | "due_at"> & {
        finished_at: string | null;
        origin: string;
      }
    >(
      "select id,role_key,state,attempts,outcome,created_at,due_at,finished_at,origin from native_ops_jobs where actor_id=$1 order by created_at desc,id limit 50",
      [id],
    ),
    visibleFindings(ctx),
    queryOne<{ requests: number; tokens: string | null; estimated: string | null }>(
      `select count(*)::int as requests,case when count(input_tokens)=count(*) then sum(input_tokens+output_tokens)::text end as tokens,
 case when count(estimated_micros)=count(*) then sum(estimated_micros)::text end as estimated from native_ops_explanations where actor_id=$1 and created_at>=date_trunc('day',now() at time zone 'UTC') at time zone 'UTC'`,
      [id],
    ),
    isOperator(ctx)
      ? queryOne<{
          total: number;
          waiting: number;
          running: number;
          linked: number;
        }>(`select count(*)::int as total,count(*) filter(where status='waiting_approval')::int as waiting,
 count(*) filter(where status='running')::int as running,count(*) filter(where status='waiting_approval' and exists(select 1 from human_approvals a where a.agent_run_id=r.id and a.status in ('pending','escalated') and a.superseded_by is null))::int as linked from agent_runs r`)
      : null,
  ]);
  const schedule =
    scheduleReady() &&
    !!process.env.CLIENTOPS_OPS_OWNER_IDS?.split(",")
      .map((v) => v.trim())
      .includes(id);
  return {
    jobs,
    policies,
    findings,
    usage,
    legacy,
    canRun: can(ctx, "agents.run"),
    canConfigure: can(ctx, "agents.configure"),
    explain: !!explanationConfig(process.env),
    schedule,
    retries: retryEnabled(),
  };
});
const runSchema = z.strictObject({ role: checkRole, key: z.uuid() });
export const runNativeOps = createServerFn({ method: "POST" })
  .validator((v: unknown) => runSchema.parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("agents.run", {}, ctx);
    const job = await requestCheck(ctx, data.role, data.key);
    if (job.state !== "queued") return { state: job.state };
    return { state: await runJob(job.id) };
  });
export const decideNativeFinding = createServerFn({ method: "POST" })
  .validator((v: unknown) => decisionSchema.parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("agents.run", {}, ctx);
    return recordFindingDecision(ctx, data);
  });
const policySchema = z.strictObject({
  role: checkRole,
  version: z.int().nonnegative(),
  paused: z.boolean(),
  reason: z.string().trim().min(10).max(500),
});
export const changeNativePolicy = createServerFn({ method: "POST" })
  .validator((v: unknown) => policySchema.parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("agents.configure", {}, ctx);
    return setPolicy(ctx, data.role, data.paused, data.version, data.reason);
  });
export const explainNativeFinding = createServerFn({ method: "POST" })
  .validator((v: unknown) => z.strictObject({ id: z.uuid(), version: z.int().positive() }).parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("agents.run", {}, ctx);
    return explainFinding(ctx, data.id, data.version);
  });
