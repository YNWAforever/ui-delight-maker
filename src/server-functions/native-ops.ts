import { callbackInput } from "@/lib/callback-preview";
import { previewCallback } from "@/server/native-ops/callback-preview.server";
import { client360Input } from "@/lib/client-360";
import { client360 } from "@/server/native-ops/client-360.server";
import { briefingInput, salesActionBriefingInput } from "@/lib/sales-briefing";
import {
  canUseSalesActionCentre,
  getBriefing,
  getSalesActionCentre,
} from "@/server/native-ops/briefing.server";
import { assistantInput } from "@/lib/native-workforce";
import {
  canUseWorkforce,
  planCampaign,
  checkHandoff,
  workChoices,
} from "@/server/native-ops/workforce.server";
import { nativeCutover } from "@/lib/native-cutover";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { AdminError } from "@/lib/admin/errors";
import { confirmSalesCall } from "@/server/commands/call-log.server";
import { prepareSalesCall } from "@/server/commands/sales-call.server";
import { salesCallInput, salesCallLogEnabled } from "@/lib/sales-call-log";
import { checkRole, type CheckRole } from "@/lib/native-ops";
import { loadRequestAuthorization, requireCapability } from "@/server/auth/authorization.server";
import { query, queryOne } from "@/server/db/neon.server";
import { guard, setPolicy, type Job } from "@/server/native-ops/repository.server";
import { can, legacyCounts } from "@/server/native-ops/access.server";
import {
  visibleFindings,
  recordFindingDecision,
  decisionSchema,
} from "@/server/native-ops/findings.server";
import { runJob, requestCheck, retryEnabled } from "@/server/native-ops/worker.server";
import { maintenanceSnapshot } from "@/server/native-ops/maintenance.server";
import {
  explanationConfig,
  explainFinding,
  simulationEnabled,
} from "@/server/native-ops/deepseek.server";

export const getNativeOps = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await loadRequestAuthorization();
  await requireCapability("agents.view", {}, ctx);
  guard(ctx);
  const id = ctx.actor.profileId;
  const [policies, jobs, findings, usage, legacy, maintenance] = await Promise.all([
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
    legacyCounts(ctx),
    maintenanceSnapshot(ctx),
  ]);
  const schedule = maintenance.schedule.length > 0;
  return {
    jobs,
    policies,
    findings,
    usage,
    legacy,
    cutover: nativeCutover(),
    canCallback: canUseWorkforce(ctx, "callback"),
    canSalesActions: canUseSalesActionCentre(ctx),
    canClient360: canUseWorkforce(ctx, "client360"),
    canRun: can(ctx, "agents.run"),
    canConfigure: can(ctx, "agents.configure"),
    explain: !!explanationConfig(process.env),
    schedule,
    maintenance,
    simulation: simulationEnabled(process.env),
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
  .validator((v: unknown) =>
    z
      .strictObject({
        id: z.uuid(),
        version: z.int().positive(),
        mode: z.enum(["simulate", "billable"]),
      })
      .parse(v),
  )
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("agents.run", {}, ctx);
    return explainFinding(ctx, data.id, data.version, data.mode);
  });
export const nativeWorkPreview = createServerFn({ method: "POST" })
  .validator((v: unknown) => assistantInput.parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("agents.run", {}, ctx);
    if (data.action === "list")
      return { kind: "list" as const, choices: await workChoices(ctx, data.kind) };
    if (data.action === "handoff") return checkHandoff(ctx, data.quoteId);
    return planCampaign(ctx, { campaignId: data.campaignId, sessionId: data.sessionId });
  });
export const dailySalesBriefing = createServerFn({ method: "POST" })
  .validator((v: unknown) => briefingInput.parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("agents.run", {}, ctx);
    return getBriefing(ctx, data);
  });
export const salesActionCentre = createServerFn({ method: "POST" })
  .validator((v: unknown) => salesActionBriefingInput.parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("agents.run", {}, ctx);
    return getSalesActionCentre(ctx, data);
  });
export const confirmOwnedSalesCall = createServerFn({ method: "POST" })
  .validator((value: unknown) =>
    z
      .strictObject({
        engagementId: z.string().uuid(),
        note: z.string().trim().min(3).max(500),
        nextDate: z.iso.date(),
        idempotencyKey: z.string().uuid(),
      })
      .parse(value),
  )
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("agents.run", {}, ctx);
    if (!salesCallLogEnabled() || !canUseSalesActionCentre(ctx))
      throw new AdminError("FORBIDDEN", "Sales actions unavailable");
    return confirmSalesCall(ctx, data);
  });
export const prepareSalesCallLog = createServerFn({ method: "POST" })
  .validator((data: unknown) => salesCallInput.parse(data))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("agents.run", {}, ctx);
    return prepareSalesCall(ctx, data);
  });
export const client360Preview = createServerFn({ method: "POST" })
  .validator((v: unknown) => client360Input.parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("agents.run", {}, ctx);
    return client360(ctx, data);
  });
export const callbackPreview = createServerFn({ method: "POST" })
  .validator((v: unknown) => callbackInput.parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("agents.run", {}, ctx);
    return previewCallback(ctx, data);
  });
