import { createHash } from "node:crypto";
import { cadence, checkRole, runnable, type CheckRole } from "@/lib/native-ops";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { query, queryOne } from "@/server/db/neon.server";
import { guard, type Job } from "./repository.server";
import { isOperator } from "./access.server";
import { scheduledOwners, scheduleReady } from "./worker.server";

export function scheduleStatus(
  role: CheckRole,
  last: string | null,
  now: number,
  state?: Job["state"] | null,
  success?: string | null,
) {
  const width = cadence(role) * 60_000;
  const start = Math.floor(now / width) * width;
  const previous = last ? new Date(last).getTime() : NaN;
  const current = previous >= start;
  const next = new Date(start + width).toISOString();
  const status = !Number.isFinite(previous)
    ? "Awaiting first run"
    : current
      ? state === "completed"
        ? "On schedule"
        : state === "failed"
          ? "Failed"
          : state === "blocked"
            ? "Blocked"
            : state === "retry"
              ? "Retry pending"
              : now - previous > 120_000
                ? "Stalled"
                : state === "running"
                  ? "Running"
                  : "Queued"
      : now - start > 120_000
        ? "Overdue"
        : "Due";
  return { role, last, status, next, success: success ?? null };
}

type Incident = Pick<Job, "id" | "role_key" | "state" | "attempts" | "outcome">;
export function incidentReport(row: Incident, revision: string | undefined) {
  // Never interpolate a log message, actor, subject reference or provider output.
  const role = checkRole.safeParse(row.role_key).data;
  if (!role) return null;
  const problem =
    row.state === "failed"
      ? row.outcome === "transient"
        ? "Read retries exhausted"
        : "Read failed"
      : row.state === "blocked"
        ? "Check blocked by policy, access or newer result"
        : row.state === "running"
          ? "Worker lease expired"
          : row.state === "queued" || row.state === "retry"
            ? "Worker overdue"
            : null;
  if (!problem) return null;
  const ref = createHash("sha256").update(row.id).digest("hex").slice(0, 12);
  const build = revision && /^[0-9a-f]{40}$/.test(revision) ? revision.slice(0, 12) : "unknown";
  return [
    "Case " + ref + " · UAT · inspected build " + build,
    "Step · " + role + " scan · " + problem,
    "Attempts · " +
      (Number.isInteger(row.attempts) && row.attempts >= 0 && row.attempts <= 3
        ? row.attempts
        : "unknown"),
    "Review src/server/native-ops/worker.server.ts and checks.server.ts. Check permissions, lease timing and retry classification.",
    "Reproduce with synthetic fixtures in repository.integration.test.ts. Report likely causes, evidence and regression tests. Read only. Never replay or change records.",
  ].join("\n");
}

type Summary = Pick<Job, "role_key" | "created_at" | "state"> & {
  scheduled_at: string | null;
  scheduled_state: Job["state"] | null;
  success: string | null;
};
export async function maintenanceSnapshot(ctx: RequestAuthorization) {
  guard(ctx);
  const actor = ctx.actor.profileId;
  const owners = scheduledOwners();
  const enabled = scheduleReady() && owners.includes(actor);
  const [latest, audit, incidents] = await Promise.all([
    query<Summary>(
      `select distinct on(role_key) role_key,created_at,state,
      max(created_at) filter(where origin='schedule') over(partition by role_key) scheduled_at,
      max(finished_at) filter(where origin='schedule' and state='completed') over(partition by role_key) success,
      first_value(state) over(partition by role_key order by (origin='schedule') desc,created_at desc,id desc) scheduled_state
      from native_ops_jobs where actor_id=$1 order by role_key,created_at desc,id desc`,
      [actor],
    ),
    queryOne<{ withheld: number; unknown: number }>(
      `select
      count(*) filter(where outcome='withheld')::int withheld,
      count(*) filter(where estimated_micros is null)::int unknown
      from native_ops_explanations where actor_id=$1 and created_at>=now()-interval '24 hours'`,
      [actor],
    ),
    isOperator(ctx)
      ? query<Incident>(
          `select * from (
      select distinct on(actor_id,role_key) id,role_key,state,attempts,outcome,lease_until,due_at,created_at
      from native_ops_jobs where actor_id=any($1::text[]) order by actor_id,role_key,created_at desc,id desc
      ) recent where state in ('failed','blocked') or (state='running' and lease_until<now())
      or (state in ('queued','retry') and due_at<now()-interval '2 minutes')
      order by created_at desc limit 12`,
          [[...new Set([...owners, actor])]],
        )
      : null,
  ]);
  const now = Date.now();
  return {
    latest,
    audit,
    schedule: enabled
      ? runnable.map((role) => {
          const j = latest.find((row) => row.role_key === role);
          return scheduleStatus(role, j?.scheduled_at ?? null, now, j?.scheduled_state, j?.success);
        })
      : [],
    reports:
      incidents
        ?.map((row) => incidentReport(row, process.env.VERCEL_GIT_COMMIT_SHA))
        .filter((s): s is string => !!s) ?? null,
  };
}
