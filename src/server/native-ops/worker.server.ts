import { nativeCrons } from "../../../scripts/native-ops-cron.mjs";
import { randomUUID, createHash } from "node:crypto";
import { AdminError } from "@/lib/admin/errors";
import { type CheckRole, nativeOpsEnabled, runnable, cadence } from "@/lib/native-ops";
import {
  loadAuthorizationForProfile,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { getProfileById } from "@/server/repositories/profiles";
import { transaction, query, queryOne } from "@/server/db/neon.server";
import { enqueueJob, guard, lockPolicy, policy, type Job } from "./repository.server";
import { publishFindings } from "./findings.server";
import { scan, type FindingInput } from "./checks.server";
import { applyApprovalSlaBatch } from "@/server/workflows/approval-sla.server";
import { nativeCutover } from "@/lib/native-cutover";
const roles = new Set<CheckRole>(runnable);
export const retryEnabled = () => process.env.CLIENTOPS_OPS_RETRIES !== "false";
export function scheduledOwners() {
  return [
    ...new Set(
      (process.env.CLIENTOPS_OPS_OWNER_IDS ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ].sort();
}
export function scheduleReady() {
  return nativeCrons(process.env).length === 1;
}
export async function requestCheck(actor: RequestAuthorization, role: CheckRole, key: string) {
  return transaction((db) => enqueueJob(db, { actor, role, key }));
}
function transient(e: unknown) {
  return (
    e instanceof Error &&
    "code" in e &&
    ["ETIMEDOUT", "ECONNRESET", "EAI_AGAIN", "40001", "40P01", "57014", "08006", "08001"].includes(
      String(e.code),
    )
  );
}
async function freshActor(id: string) {
  const profile = await getProfileById(id);
  if (!profile || profile.status !== "active") throw new AdminError("FORBIDDEN", "Inactive actor");
  const ctx = await loadAuthorizationForProfile(profile);
  guard(ctx, "agents.run");
  return ctx;
}
async function claim(id: string, now: number) {
  return transaction(async (db) => {
    const time = new Date(now);
    const job = await queryOne<Job>(
      `select * from native_ops_jobs where id=$1 and
 ((state in ('queued','retry') and due_at<=greatest($2,clock_timestamp())) or (state='running' and lease_until<=$2))
 for update skip locked`,
      [id, time],
      db,
    );
    if (!job) return null;
    if (job.attempt_id)
      await db.query(
        "update native_ops_attempts set outcome='expired',ended_at=$2 where id=$1 and ended_at is null",
        [job.attempt_id, time],
      );
    const p = await policy(db, job.role_key);
    if (
      !roles.has(job.role_key) ||
      p.paused ||
      p.version !== job.policy_version ||
      job.attempts >= 3 ||
      (job.attempts > 0 && !retryEnabled())
    ) {
      await db.query(
        "update native_ops_jobs set state='blocked',finished_at=now(),lease_until=null,outcome='policy_or_limit' where id=$1",
        [id],
      );
      return null;
    }
    const attempt = randomUUID();
    await db.query(
      "insert into native_ops_attempts(id,job_id,attempt,started_at)values($1,$2,$3,$4)",
      [attempt, id, job.attempts + 1, time],
    );
    return queryOne<Job>(
      "update native_ops_jobs set attempts=attempts+1,attempt_id=$2,state='running',lease_until=$3,outcome=null where id=$1 returning *",
      [id, attempt, new Date(now + 90000)],
      db,
    );
  });
}
// Only three local read operations can reach this worker. Model calls are separate.
class LostLease extends Error {}
export async function runJob(id: string, now = Date.now(), execute: typeof scan = scan) {
  if (!nativeOpsEnabled(process.env)) return "skipped";
  const job = await claim(id, now);
  if (!job) return "skipped";
  let result: FindingInput[] | undefined;
  let current: RequestAuthorization | undefined;
  let code = "completed";
  try {
    const ctx = await freshActor(job.actor_id);
    result = await execute(ctx, job.role_key);
    // Resolve access again after execution. Never publish a scan made under revoked permissions.
    current = await freshActor(job.actor_id);
  } catch (e) {
    code = e instanceof AdminError ? "blocked" : transient(e) ? "transient" : "check_failed";
  }
  return transaction(async (db) => {
    const live = await queryOne<Job & { origin: "manual" | "schedule" }>(
      "select * from native_ops_jobs where id=$1 and attempt_id=$2 and state='running' and lease_until>clock_timestamp() for update",
      [job.id, job.attempt_id],
      db,
    );
    if (!live) return "skipped";
    const p = await lockPolicy(db, job.role_key);
    if (p.version !== job.policy_version || p.paused || !nativeOpsEnabled(process.env))
      code = "blocked";
    const newer = await queryOne(
      "select 1 from native_ops_jobs n join native_ops_jobs j on j.id=$1 where n.actor_id=j.actor_id and n.role_key=j.role_key and (n.created_at,n.id)>(j.created_at,j.id) and n.state='completed' limit 1",
      [job.id],
      db,
    );
    if (newer) code = "blocked";
    if (code === "completed" && result && current) {
      // Only minimal references are published. Every read re-evaluates record visibility.
      const authorized = await queryOne(
        "select id from profiles where id=$1 and status='active' for share",
        [job.actor_id],
        db,
      );
      if (!authorized) code = "blocked";
      else {
        const fresh = await scan(current, job.role_key, db);
        const signatures = (rows: FindingInput[]) =>
          JSON.stringify(
            rows.map((r) => [r.rule, r.subjectId, r.targetId, r.evidence].join(":")).sort(),
          );
        if (signatures(fresh) !== signatures(result)) code = "blocked";
        else {
          if (
            job.role_key === "approvals" &&
            live.origin === "schedule" &&
            nativeCutover() &&
            scheduleReady()
          ) {
            await applyApprovalSlaBatch(db, Date.now(), 25);
            await publishFindings(db, job, await scan(current, job.role_key, db));
          } else {
            await publishFindings(db, job, fresh);
          }
        }
      }
    }
    const retry = code === "transient" && retryEnabled() && job.attempts < 3;
    const state = retry
      ? "retry"
      : code === "completed"
        ? "completed"
        : code === "blocked"
          ? "blocked"
          : "failed";
    const due = new Date(Math.max(Date.now(), now) + (job.attempts === 1 ? 60000 : 300000));
    await db.query("update native_ops_attempts set ended_at=now(),outcome=$2 where id=$1", [
      job.attempt_id,
      code,
    ]);
    const finished = await db.query(
      "update native_ops_jobs set lease_until=null, state=$2, outcome=$3, due_at=case when $2='retry' then $4 else due_at end,finished_at=case when $2='retry' then null else now() end where id=$1 and attempt_id=$5 and state='running' and lease_until>clock_timestamp() returning id",
      [job.id, state, code, due, job.attempt_id],
    );
    if (!finished.rows.length) throw new LostLease();
    return state;
  }).catch((e) => {
    if (e instanceof LostLease) return "skipped";
    throw e;
  });
}
export async function runDueJobs(limit: number, now: number) {
  if (!scheduleReady()) throw new AdminError("FORBIDDEN", "Scheduling unavailable");
  if (process.env.CLIENTOPS_CONSULTATION_QUOTES === "true")
    await query(`update consultation_quote_reviews set state='expired',sealed=null where id in (
      select id from consultation_quote_reviews where state='pending' and expires_at<=clock_timestamp()
      order by expires_at limit 50 for update skip locked
    )`);
  if (process.env.CLIENTOPS_CONSULTATION_SCOPES === "true")
    await query(`update consultation_scope_reviews set state='expired',sealed=null where id in (
      select id from consultation_scope_reviews where state='pending' and expires_at<=clock_timestamp()
      order by expires_at limit 50 for update skip locked
    )`);
  if (process.env.CLIENTOPS_CONSULTATION_CONVERSION === "true")
    await query(`update consultation_conversion_reviews set state='expired',sealed=null where id in (
      select id from consultation_conversion_reviews where state='pending' and expires_at<=clock_timestamp()
      order by expires_at limit 50 for update skip locked
    )`);
  if (process.env.CLIENTOPS_CALLBACK_OUTCOMES === "true")
    await query(`update callback_outcome_reviews set state='expired',sealed=null where id in (
      select id from callback_outcome_reviews where state='pending' and expires_at<=clock_timestamp()
      order by expires_at limit 50 for update skip locked
    )`);
  const take = Math.max(1, Math.min(limit, 8)),
    owners = scheduledOwners();
  const deadline = Date.now() + 40000;
  for (const role of runnable) {
    if (Date.now() >= deadline) break;
    const width = cadence(role) * 60000,
      window = new Date(Math.floor(now / width) * width);
    // Each scan evaluates current outstanding conditions, including any missed windows.
    const checkpointKey =
      role + ":" + createHash("sha256").update(JSON.stringify(owners)).digest("hex");
    const checkpoint = await queryOne<{ last_window: string; last_actor: string | null }>(
      "select * from native_ops_checkpoints where role_key=$1",
      [checkpointKey],
    );
    const cursor = checkpoint?.last_actor;
    if (checkpoint && !cursor && Date.parse(checkpoint.last_window) >= window.getTime()) continue;
    const due = cursor ? new Date(checkpoint!.last_window) : window;
    const next = owners.filter((o) => !cursor || o > cursor).slice(0, take);
    for (const id of next) {
      if (Date.now() >= deadline) break;
      try {
        const actor = await freshActor(id);
        await transaction((db) =>
          enqueueJob(db, {
            actor,
            role,
            key: "tick:" + role + ":" + due.toISOString(),
            origin: "schedule",
          }),
        );
      } catch (e) {
        if (!(e instanceof AdminError)) throw e;
      }
      const last = id === owners.at(-1) ? null : id;
      await query(
        `insert into native_ops_checkpoints(role_key,last_window,last_actor) values($1,$2,$3)
 on conflict(role_key) do update set last_window=$2,last_actor=$3,updated_at=now()
 where native_ops_checkpoints.last_window<$2 or (native_ops_checkpoints.last_window=$2 and native_ops_checkpoints.last_actor is not null and ($3::text is null or native_ops_checkpoints.last_actor<$3))`,
        [checkpointKey, due, last],
      );
    }
  }
  const jobs = await query<{ id: string }>(
    "select id from native_ops_jobs where actor_id=any($3::text[]) and ((state in ('queued','retry') and due_at<=greatest($1,clock_timestamp())) or (state='running' and lease_until<=$1)) order by created_at limit $2",
    [new Date(now), take, owners],
  );
  let processed = 0;
  for (const job of jobs) {
    if (Date.now() >= deadline) break;
    if ((await runJob(job.id)) !== "skipped") processed++;
  }
  return { processed };
}
