import { evaluateAuthorization } from "@/lib/admin/policy";
import type { Capability } from "@/lib/admin/types";
import { approvalTypeLabel } from "@/lib/approval-types";
import type { HumanApproval } from "@/lib/types";
import {
  loadProfileAuthorizations,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { neonOwnershipQuery, type NeonOwnedResourceType } from "@/server/auth/resource-ownership";
import { query, type Queryable } from "@/server/db/neon.server";
import { permitted } from "@/server/native-ops/access.server";
import {
  isApprovalUuid,
  parseAgentActionProposalPayload,
} from "@/server/repositories/agent-action-proposals";
import { createNotification } from "@/server/repositories/notifications";

type Review = Pick<
  HumanApproval,
  | "id"
  | "approval_type"
  | "agent_run_id"
  | "context_data"
  | "assigned_to"
  | "requested_by"
  | "requested_by_profile_id"
  | "row_version"
  | "status"
> & {
  run_type: string | null;
  run_subject: string | null;
  run_waiting: boolean;
};
type Target = { type: NeonOwnedResourceType; id: string; capability?: Capability };
type OwnedTarget = Target & { owner: string };

function reviewTarget(row: Review): Target | null {
  const data = row.context_data as Record<string, unknown> | null;
  if (row.approval_type === "agent_action") {
    const proposal = parseAgentActionProposalPayload(data);
    if (!proposal || proposal.proposedByProfileId !== row.requested_by_profile_id) return null;
    switch (proposal.action) {
      case "propose_touchpoint_note":
        return { type: "client", id: proposal.clientId, capability: "engagements.create" };
      case "propose_agent_dispatch":
        return { type: "lead", id: proposal.leadId, capability: "agents.run" };
      case "record_manual_message_sent":
        return {
          type: "human_approval",
          id: proposal.targetApprovalId,
          capability: "approvals.decide",
        };
    }
  }
  if (row.approval_type === "quote_send") {
    return isApprovalUuid(data?.quote_id)
      ? { type: "quote", id: data.quote_id, capability: "quotes.approve" }
      : null;
  }
  if (row.approval_type === "cs_risk_review") {
    return isApprovalUuid(data?.engagement_id)
      ? { type: "engagement", id: data.engagement_id, capability: "engagements.update" }
      : null;
  }
  if (!row.agent_run_id)
    return row.approval_type === "message_send" ? { type: "human_approval", id: row.id } : null;
  if (!row.run_subject || !row.run_waiting) return null;
  switch (row.run_type) {
    case "lead":
    case "account":
    case "campaign":
    case "client":
    case "task":
    case "engagement":
    case "quote":
      return { type: row.run_type, id: row.run_subject };
    default:
      return null;
  }
}

export function canSeeReviewSubject(ctx: RequestAuthorization, subject: OwnedTarget) {
  return permitted(ctx, subject.type, subject.id, subject.owner);
}

function eligible(ctx: RequestAuthorization, row: Review, subject: OwnedTarget) {
  const actor = ctx.actor.profileId;
  if (
    ctx.actor.status !== "active" ||
    actor === row.requested_by_profile_id ||
    actor === row.requested_by
  )
    return false;
  if (!canSeeReviewSubject(ctx, subject)) return false;
  const owner = row.assigned_to ?? subject.owner;
  if (!permitted(ctx, "human_approval", row.id, owner)) return false;
  if (
    !evaluateAuthorization({
      ...ctx,
      capability: "approvals.decide",
      target: { resourceType: "human_approval", resourceId: row.id, ownerProfileId: owner },
    }).allowed
  )
    return false;
  return (
    !subject.capability ||
    evaluateAuthorization({
      ...ctx,
      capability: subject.capability,
      target: { resourceType: subject.type, resourceId: subject.id, ownerProfileId: subject.owner },
    }).allowed
  );
}

export async function targetedApprovalFindings(
  db: Queryable,
  ctx: RequestAuthorization,
  ids: string[],
) {
  const actor = ctx.actor.profileId;
  const routes = await approvalRoutes(db, ids);
  return [...routes.values()]
    .filter(({ row, reviewer }) => reviewer === actor && row.status === "pending")
    .map(({ row }) => ({
      rule: "overdue" as const,
      id: row.id,
      target: row.id,
      label: `Review ${row.id.slice(0, 8)}`,
      revision: `${row.row_version}:${row.assigned_to}`,
      owner: actor,
    }));
}

export async function approvalRoutes(
  db: Queryable,
  ids: string[],
  loaded?: Awaited<ReturnType<typeof loadProfileAuthorizations>>,
) {
  const routes = new Map<
    string,
    { row: Review; subject: OwnedTarget | null; reviewer: string | null }
  >();
  const rows = await query<Review>(
    `select a.id,a.approval_type,a.agent_run_id,a.context_data,a.assigned_to,a.requested_by,
       a.requested_by_profile_id,a.row_version,a.status,r.subject_type run_type,r.subject_id run_subject,
       r.status='waiting_approval' run_waiting
     from human_approvals a left join agent_runs r on r.id=a.agent_run_id
     where a.id=any($1::uuid[]) and a.superseded_by is null and a.status='pending'`,
    [ids],
    db,
  );
  const targets = new Map(rows.map((row) => [row.id, reviewTarget(row)]));
  const byType = new Map<NeonOwnedResourceType, string[]>();
  for (const target of targets.values()) {
    if (!target) continue;
    const group = byType.get(target.type) ?? [];
    group.push(target.id);
    byType.set(target.type, group);
  }
  const owners = new Map<string, string>();
  for (const [type, group] of byType) {
    const records = await query<{ id: string; owner_profile_id: string | null }>(
      neonOwnershipQuery(type),
      [group],
      db,
    );
    for (const record of records) {
      if (record.owner_profile_id) owners.set(type + ":" + record.id, record.owner_profile_id);
    }
  }
  const managers = new Map(
    (
      await query<{ id: string; manager_profile_id: string }>(
        `select id,manager_profile_id from profiles where id=any($1::text[])
     and status='active' and manager_profile_id is not null`,
        [[...new Set(owners.values())]],
        db,
      )
    ).map((profile) => [profile.id, profile.manager_profile_id]),
  );
  const candidates = rows.flatMap((row) => (row.assigned_to ? [row.assigned_to] : []));
  const contexts =
    loaded ?? (await loadProfileAuthorizations(db, [...candidates, ...managers.values()]));
  for (const row of rows) {
    const target = targets.get(row.id);
    const owner = target && owners.get(target.type + ":" + target.id);
    const subject = target && owner ? { ...target, owner } : null;
    const fallback = subject && managers.get(subject.owner);
    const reviewer =
      subject &&
      [row.assigned_to, fallback].find((id) => {
        const ctx = id && contexts.get(id);
        return !!ctx && eligible(ctx, row, subject);
      });
    routes.set(row.id, { row, subject, reviewer: reviewer || null });
  }
  return routes;
}

export function notifyReviewer(
  db: Queryable,
  row: Pick<Review, "id" | "approval_type">,
  reviewer: string,
  type: "approval_pending" | "approval_escalated",
) {
  const prefix = type === "approval_pending" ? "New approval" : "Approval overdue";
  return createNotification(
    {
      user_id: reviewer,
      type,
      title: `${prefix}: ${approvalTypeLabel(row.approval_type)}`,
      object_type: "approval",
      object_id: row.id,
      dedupe_key: `${type}:${row.id}:${reviewer}`,
    },
    db,
  );
}
