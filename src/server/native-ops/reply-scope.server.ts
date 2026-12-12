import { AdminError } from "@/lib/admin/errors";
import { legacyWorkflowsRetired } from "@/lib/native-cutover";
import {
  type RequestAuthorization,
  loadAuthorizationForProfile,
  requireResolvedCapability,
} from "@/server/auth/authorization.server";
import type { HumanApproval } from "@/lib/types";
import { getProfileById } from "@/server/repositories/profiles";
import { queryOne, type Queryable } from "@/server/db/neon.server";
import { isOperator, permitted } from "./access.server";
import { resolveDispatchableAgent } from "@/lib/agents";
import { loadAgentPolicies } from "@/server/repositories/agent-policy";
function blocked(): never {
  throw new AdminError(
    "CONFLICT",
    "Verify the original lead, requester and active reply policy before continuing",
  );
}
export async function requireCurrentReply(
  db: Queryable,
  ctx: RequestAuthorization,
  proposalId: string,
  leadId: string,
) {
  const row = await queryOne<{ assigned_to: string; enquiry_text: string | null }>(
    `select l.assigned_to,l.enquiry_text from human_approvals p join leads l on l.id=$2
 join profiles u on u.id=p.requested_by_profile_id and u.status='active'
 where p.id=$1 and p.approval_type='agent_action' and p.status='approved' and p.superseded_by is null
 and p.context_data->>'action'='propose_agent_dispatch' and p.context_data->>'workflow_type'='draft_reply'
 and p.context_data->>'lead_id'=l.id::text and p.context_data->>'lead_owner_id'=l.assigned_to
 and p.context_data->>'lead_version'=l.row_version::text
 and p.requested_by_profile_id=l.assigned_to and p.requested_by_profile_id<>$3
 for share of p,l,u`,
    [proposalId, leadId, ctx.actor.profileId],
    db,
  );
  if (!row) blocked();
  const profile = await getProfileById(row.assigned_to);
  if (!profile || profile.status !== "active") blocked();
  const requester = await loadAuthorizationForProfile(profile);
  const target = { resourceType: "lead", resourceId: leadId, ownerProfileId: row.assigned_to };
  for (const actor of [requester, ctx]) {
    requireResolvedCapability(actor, "leads.view", target);
    requireResolvedCapability(actor, "agents.run", target);
  }
  if (!isOperator(ctx) && !ctx.actor.directReportIds.includes(row.assigned_to)) blocked();
  await db.query(
    "select pg_advisory_xact_lock_shared(hashtextextended('clientops-agent-policy:draft_reply',0))",
  );
  if (!resolveDispatchableAgent("draft_reply", await loadAgentPolicies(db)).dispatchable) blocked();
  return row;
}
export async function checkWordingAccess(ctx: RequestAuthorization, approval: HumanApproval) {
  if (!legacyWorkflowsRetired() || approval.approval_type !== "reply_draft_review") return;
  const row = await queryOne<{ id: string; assigned_to: string; original_owner: string | null }>(
    `select l.id,l.assigned_to,p.context_data->>'lead_owner_id' original_owner
 from agent_runs r join leads l on r.subject_type='lead' and l.id=r.subject_id
 join governed_reply_dispatches d on d.agent_run_id=r.id join human_approvals p on p.id=d.proposal_id
 join human_approvals a on a.agent_run_id=r.id
 where r.id=$1 and a.id=$2 and a.context_data->>'lead_id'=l.id::text and p.context_data->>'lead_id'=l.id::text
 and r.input_data->>'governed_reply_proposal_id'=p.id::text and a.context_data->>'attempt_id'=r.attempt_id::text`,
    [approval.agent_run_id, approval.id],
  );
  if (
    !row?.assigned_to ||
    !permitted(ctx, "lead", row.id, row.assigned_to) ||
    (row.original_owner && row.assigned_to !== row.original_owner) ||
    (ctx.actor.profileId !== row.assigned_to &&
      !isOperator(ctx) &&
      !ctx.actor.directReportIds.includes(row.assigned_to))
  )
    blocked();
}
