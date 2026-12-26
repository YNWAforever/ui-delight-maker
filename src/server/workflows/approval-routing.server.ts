import { evaluateAuthorization } from "@/lib/admin/policy";
import type { AuthorizationTarget, Capability } from "@/lib/admin/types";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import type { Queryable } from "@/server/db/neon.server";
import { parseAgentActionProposalPayload } from "@/server/repositories/agent-action-proposals";
import { createNotification } from "@/server/repositories/notifications";
import { approvalRoutes } from "@/server/commands/approval-routing.server";
import type { ApprovalType, Profile } from "@/lib/types";

type Review = {
  id: string;
  assigned_to: string | null;
  requested_by_profile_id: string | null;
  requested_by: string | null;
  approval_type: ApprovalType | null;
  context_data: unknown;
};

async function canReceiveApproval(db: Queryable, profileId: string, review: Review) {
  const profile = (
    await db.query<Profile>("select * from profiles where id=$1 and status='active' for share", [
      profileId,
    ])
  ).rows[0];
  if (!profile) return false;
  const auth = await loadAuthorizationForProfile(profile, db);
  const permits = (capability: Capability, target: AuthorizationTarget) =>
    evaluateAuthorization({ ...auth, capability, target }).allowed;
  const target = {
    resourceType: "human_approval",
    resourceId: review.id,
    ownerProfileId: review.assigned_to ?? undefined,
  };
  if (!permits("approvals.view", target) || !permits("approvals.decide", target)) return false;
  if (review.approval_type !== "agent_action") return true;

  const payload = parseAgentActionProposalPayload(review.context_data);
  if (!payload || payload.proposedByProfileId !== review.requested_by_profile_id) return false;
  if (payload.action === "propose_agent_dispatch") {
    const lead = (
      await db.query<{ assigned_to: string | null }>(
        "select assigned_to from leads where id=$1 for share",
        [payload.leadId],
      )
    ).rows[0];
    if (!lead?.assigned_to) return false;
    const subject = {
      resourceType: "lead",
      resourceId: payload.leadId,
      ownerProfileId: lead.assigned_to,
    };
    return permits("leads.view", subject) && permits("agents.run", subject);
  }
  if (payload.action === "propose_touchpoint_note") {
    const client = (
      await db.query<{ account_owner: string | null }>(
        "select account_owner from clients where id=$1 for share",
        [payload.clientId],
      )
    ).rows[0];
    if (!client?.account_owner) return false;
    const subject = {
      resourceType: "client",
      resourceId: payload.clientId,
      ownerProfileId: client.account_owner,
    };
    return permits("accounts.view", subject) && permits("engagements.create", subject);
  }
  const approval = (
    await db.query<{ assigned_to: string | null }>(
      `select a.assigned_to from human_approvals a join approval_message_handoffs h on h.approval_id=a.id
     where a.id=$1 and a.approval_type='message_send' and a.status='approved'
       and h.handoff_status='awaiting_manual_send' for share of a,h`,
      [payload.targetApprovalId],
    )
  ).rows[0];
  if (!approval) return false;
  const subject = {
    resourceType: "human_approval",
    resourceId: payload.targetApprovalId,
    ownerProfileId: approval.assigned_to ?? undefined,
  };
  return permits("approvals.view", subject) && permits("approvals.decide", subject);
}

export async function eligibleApprovalReviewer(db: Queryable, review: Review) {
  const routed = (await approvalRoutes(db, [review.id])).get(review.id)?.reviewer;
  if (routed) return routed;
  const proposer = review.requested_by_profile_id ?? review.requested_by;
  const candidates = [review.assigned_to];
  if (proposer) {
    const manager = (
      await db.query<{ manager_profile_id: string | null }>(
        "select manager_profile_id from profiles where id=$1",
        [proposer],
      )
    ).rows[0]?.manager_profile_id;
    candidates.push(manager ?? null);
  }
  for (const candidate of new Set(candidates)) {
    if (!candidate || candidate === proposer) continue;
    if (await canReceiveApproval(db, candidate, review)) return candidate;
  }
  return null;
}

export async function notifyApprovalReviewer(
  db: Queryable,
  review: Review,
  title: string,
  body?: string | null,
) {
  const reviewer = await eligibleApprovalReviewer(db, review);
  if (!reviewer) return "unroutable";
  const notification = await createNotification(
    {
      user_id: reviewer,
      type: "approval_escalated",
      title,
      body: body ?? null,
      object_type: "approval",
      object_id: review.id,
      dedupe_key: `approval_escalated:${review.id}:${reviewer}`,
    },
    db,
  );
  return notification ? "notified" : "already_notified";
}
