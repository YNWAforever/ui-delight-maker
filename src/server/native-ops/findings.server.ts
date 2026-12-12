import { z } from "zod";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { query, queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { AdminError } from "@/lib/admin/errors";
import { type CheckRole, type Rule, checkRole } from "@/lib/native-ops";
import { guard, type Job } from "./repository.server";
import { scan, type FindingInput } from "./checks.server";
export type StoredFinding = {
  id: string;
  version: number;
  state: "acknowledged" | "expected" | "open";
  role_key: CheckRole;
  subject_id: string;
  rule_key: Rule;
  evidence: string;
  last_seen: string;
};
export const decisionSchema = z.strictObject({
  id: z.uuid(),
  version: z.int().positive(),
  action: z.enum(["expected", "acknowledged"]),
  reason: z.string().trim().min(10).max(500),
});
export async function publishFindings(db: Queryable, job: Job, rows: FindingInput[]) {
  // The job and role lock serialize complete scans. Never run the close pass after a partial scan.
  if (rows.length)
    await db.query(
      `insert into native_ops_findings(actor_id,role_key,rule_key,subject_id,evidence,job_id)
 select $1,$2,x.rule,x."subjectId",x.evidence,$3 from jsonb_to_recordset($4::jsonb) x(rule text,"subjectId" uuid,evidence text)
 on conflict(actor_id,role_key,rule_key,subject_id) do update set job_id=excluded.job_id,last_seen=now(),evidence=excluded.evidence,
 version=native_ops_findings.version+1,
 state=case when native_ops_findings.evidence<>excluded.evidence or native_ops_findings.state='closed' or native_ops_findings.expected_until<=now() then 'open' else native_ops_findings.state end,
 expected_until=case when native_ops_findings.evidence=excluded.evidence and native_ops_findings.expected_until>now() then native_ops_findings.expected_until end`,
      [
        job.actor_id,
        job.role_key,
        job.id,
        JSON.stringify(
          rows.map(({ subjectId, rule, evidence }) => ({ subjectId, rule, evidence })),
        ),
      ],
    );
  await db.query(
    "update native_ops_findings set state='closed',expected_until=null,version=version+1 where actor_id=$1 and role_key=$2 and state<>'closed' and job_id<>$3",
    [job.actor_id, job.role_key, job.id],
  );
}
export async function visibleFindings(ctx: RequestAuthorization, db?: Queryable, onlyId?: string) {
  guard(ctx);
  const active = await query<StoredFinding>(
    `select id,version,role_key,rule_key,subject_id,evidence,last_seen,
 case when state='expected' and expected_until<=now() then 'open' else state end as state
 from native_ops_findings where actor_id=$1 and state<>'closed' and ($2::uuid is null or id=$2) order by first_seen,id`,
    [ctx.actor.profileId, onlyId ?? null],
    db,
  );
  const combined = [];
  for (const key of new Set(active.map((f) => f.role_key))) {
    const current = await scan(ctx, checkRole.parse(key), db);
    const map = new Map(current.map((r) => [r.rule + ":" + r.subjectId, r]));
    for (const f of active.filter((a) => a.role_key === key)) {
      const row = map.get(f.rule_key + ":" + f.subject_id);
      if (!row) continue;
      combined.push({
        id: f.id,
        version: f.version,
        role: key,
        rule: row.rule,
        label: row.label,
        target: row.targetId,
        lastSeen: new Date(f.last_seen).toISOString(),
        state: f.evidence === row.evidence ? f.state : ("open" as const),
        changed: f.evidence !== row.evidence,
      });
    }
  }
  return combined;
}
export async function recordFindingDecision(
  ctx: RequestAuthorization,
  input: z.infer<typeof decisionSchema>,
) {
  guard(ctx, "agents.run");
  const d = decisionSchema.parse(input);
  return transaction(async (db) => {
    const f = (await visibleFindings(ctx, db, d.id))[0];
    if (
      !f ||
      f.changed ||
      f.version !== d.version ||
      f.state !== "open" ||
      (d.action === "expected" && !["repeated_join", "shared_address"].includes(f.rule))
    )
      throw new AdminError("CONFLICT", "Review the current finding first");
    const row = await queryOne<{ id: string }>(
      "update native_ops_findings set state=$3,version=version+1,expected_until=case when $3='expected' then now()+interval '7 days' end where id=$1 and version=$2 and actor_id=$4 returning id",
      [d.id, d.version, d.action, ctx.actor.profileId],
      db,
    );
    if (!row) throw new AdminError("CONFLICT", "Finding changed");
    await db.query(
      "insert into native_ops_decisions(finding_id,actor_id,version,action,reason) values($1,$2,$3,$4,$5)",
      [d.id, ctx.actor.profileId, d.version, d.action, d.reason],
    );
    return row;
  });
}
