import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { evaluateAuthorization } from "@/lib/admin/policy";
import type { Capability } from "@/lib/admin/types";
const access: Readonly<Record<string, Capability>> = {
  campaign: "campaigns.view",
  quote: "quotes.view",
  job_sheet: "job_sheets.view",
  client: "accounts.view",
  task: "tasks.view",
  lead: "leads.view",
  account: "accounts.view",
  engagement: "engagements.view",
  agent_run: "agents.view",
  human_approval: "approvals.view",
};
export function permitted(ctx: RequestAuthorization, type: string, id: string, owner: string) {
  if (!Object.hasOwn(access, type)) return false;
  return evaluateAuthorization({
    actor: ctx.actor,
    overrides: ctx.overrides,
    now: ctx.now,
    capability: access[type],
    target: { resourceType: type, resourceId: id, ownerProfileId: owner || undefined },
  }).allowed;
}
export function can(ctx: RequestAuthorization, capability: Capability) {
  return evaluateAuthorization({
    actor: ctx.actor,
    overrides: ctx.overrides,
    now: ctx.now,
    capability,
    target: {},
  }).allowed;
}
export function isOperator(ctx: RequestAuthorization) {
  return (
    (ctx.actor.role === "admin" || ctx.actor.role === "super_admin") && can(ctx, "agents.configure")
  );
}
export function canPreview(ctx: RequestAuthorization, type: "campaign" | "quote", id: string) {
  const owner = ctx.actor.profileId;
  return (
    permitted(ctx, type, id, owner) &&
    evaluateAuthorization({
      actor: ctx.actor,
      capability: "agents.run",
      target: { resourceType: type, resourceId: id, ownerProfileId: owner },
      overrides: ctx.overrides,
      now: ctx.now,
    }).allowed
  );
}
import {
  buildSubjectVisibility,
  buildVisibilityScope,
} from "@/server/auth/visibility-scope.server";
import { queryOne } from "@/server/db/neon.server";

export function legacyScope(ctx: RequestAuthorization) {
  const values: unknown[] = [];
  function append(s: { sql: string; values: readonly unknown[] }) {
    const clause = s.sql.replace(/\$(\d+)/g, (_, n: string) => "$" + (Number(n) + values.length));
    values.push(...s.values);
    return clause;
  }
  const subjects = [
    append(buildSubjectVisibility(ctx, "r", "subject_type", "subject_id", "membership")),
  ];
  for (const [type, table] of [
    ["account", "accounts"],
    ["campaign", "campaigns"],
    ["engagement", "engagements"],
  ]) {
    const allowed = append(buildVisibilityScope(ctx, type, "sub", { overrideFormat: "arrays" }));
    subjects.push(
      `(r.subject_type='${type}' and r.subject_id in (select sub.id from ${table} sub where ${allowed}))`,
    );
  }
  values.push(ctx.actor.profileId);
  subjects.push(
    "(r.subject_type='note' and r.workflow_type='note_tidy' and r.created_by=$" +
      values.length +
      ")",
  );
  return { predicate: "(" + subjects.join(" or ") + ")", values, append };
}
export async function legacyCounts(ctx: RequestAuthorization) {
  if (!isOperator(ctx)) return null;
  const scope = legacyScope(ctx);
  const approvals = scope.append(buildVisibilityScope(ctx, "human_approval", "a"));
  return queryOne<{ total: number; waiting: number; running: number; linked: number }>(
    `select count(*)::int total,count(*) filter(where r.status='waiting_approval')::int waiting,
 count(*) filter(where r.status='running')::int running,count(*) filter(where r.status='waiting_approval' and exists(select 1 from human_approvals a where a.agent_run_id=r.id and a.status in ('pending','escalated') and a.superseded_by is null and ${approvals}))::int linked from agent_runs r where ${scope.predicate}`,
    scope.values,
  );
}
