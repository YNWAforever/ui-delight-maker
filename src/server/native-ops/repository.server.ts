import { type CheckRole, checkRole, nativeOpsEnabled } from "@/lib/native-ops";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { AdminError } from "@/lib/admin/errors";
export type Job = {
  id: string;
  actor_id: string;
  role_key: CheckRole;
  policy_version: number;
  state: "queued" | "running" | "retry" | "completed" | "failed" | "blocked";
  attempts: number;
  attempt_id: string | null;
  due_at: string;
  created_at: string;
  outcome: string | null;
};
export function guard(
  ctx: RequestAuthorization,
  action: "agents.run" | "agents.view" | "agents.configure" = "agents.view",
) {
  if (!nativeOpsEnabled(process.env))
    throw new AdminError("FORBIDDEN", "Native AI Ops is unavailable");
  requireResolvedCapability(ctx, "agents.view", {});
  if (action !== "agents.view") requireResolvedCapability(ctx, action, {});
}
export async function policy(db: Queryable, role: CheckRole) {
  return (
    (await queryOne<{ paused: boolean; version: number }>(
      "select paused,version from native_ops_policies where role_key=$1 order by version desc limit 1",
      [role],
      db,
    )) ?? { paused: false, version: 0 }
  );
}
export async function lockPolicy(db: Queryable, role: CheckRole) {
  await db.query("select pg_advisory_xact_lock(hashtext($1))", ["native-ops:" + role]);
  return policy(db, role);
}
export async function setPolicy(
  ctx: RequestAuthorization,
  role: CheckRole,
  paused: boolean,
  version: number,
  reason: string,
) {
  guard(ctx, "agents.configure");
  checkRole.parse(role);
  return transaction(async (db) => {
    const current = await lockPolicy(db, role);
    if (current.version !== version || current.paused === paused)
      throw new AdminError("CONFLICT", "Refresh the policy before changing it");
    if (reason.trim().length < 10 || reason.trim().length > 500)
      throw new AdminError("VALIDATION_FAILED", "Enter a reason of 10 to 500 characters");
    await db.query(
      "insert into native_ops_policies(role_key,version,paused,changed_by,reason) values($1,$2,$3,$4,$5)",
      [role, version + 1, paused, ctx.actor.profileId, reason.trim()],
    );
    return { version: version + 1, paused };
  });
}
export async function enqueueJob(
  db: Queryable,
  {
    actor,
    role,
    key,
    origin = "manual",
  }: { actor: RequestAuthorization; role: CheckRole; key: string; origin?: "manual" | "schedule" },
): Promise<Job> {
  guard(actor, "agents.run");
  checkRole.parse(role);
  const p = await lockPolicy(db, role);
  if (p.paused) throw new AdminError("CONFLICT", "This role is paused");
  const id = actor.actor.profileId;
  const job = await queryOne<Job>(
    "insert into native_ops_jobs(actor_id,role_key,request_key,origin,policy_version,created_at) values($1,$2,$3,$4,$5,greatest(clock_timestamp(),(select max(created_at)+interval '1 microsecond' from native_ops_jobs where actor_id=$1 and role_key=$2))) on conflict(actor_id,request_key) do nothing returning *",
    [id, role, key, origin, p.version],
    db,
  );
  if (job) return job;
  const same = await queryOne<Job>(
    "select * from native_ops_jobs where actor_id=$1 and request_key=$2 and role_key=$3 and origin=$4",
    [id, key, role, origin],
    db,
  );
  if (!same) throw new AdminError("CONFLICT", "Request key already used for a different check");
  return same;
}
