import { nativeCutover, legacyWorkflowsRetired } from "@/lib/native-cutover";
import { isGovernedReplyEnabled } from "./governed-reply-config.server";
import { createApproval } from "@/server/repositories/approvals";
import { updateAgentRunResult } from "@/server/repositories/agent-runs";
import { replyText } from "@/server/native-ops/sales-preview.server";
import { AdminError } from "@/lib/admin/errors";
import { resolveDispatchableAgent } from "@/lib/agents";
import { buildReplyDraftPayload } from "@/lib/workflows/payloads";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { createAgentRun } from "@/server/repositories/agent-runs";
import { loadAgentPolicies } from "@/server/repositories/agent-policy";
import { createActivityLog } from "@/server/repositories/activity-logs";
import { getGovernedReplyDispatchConfig } from "./governed-reply-config.server";
import { dispatchAgentWorkflow } from "./n8n-dispatch.server";

async function requireDraftAgent(db: Queryable) {
  // Policy writers use this same transaction lock when appending a revision, including the first.
  await db.query(
    "select pg_advisory_xact_lock_shared(hashtextextended('clientops-agent-policy:draft_reply',0))",
  );
  const policy = resolveDispatchableAgent("draft_reply", await loadAgentPolicies(db));
  if (!policy.dispatchable) throw new AdminError("CONFLICT", "The reply draft agent is inactive");
  return policy.agent;
}

async function requireLeadDispatch(db: Queryable, context: RequestAuthorization, leadId: string) {
  const lead = await queryOne<{ assigned_to: string | null }>(
    "select assigned_to from leads where id=$1 for share",
    [leadId],
    db,
  );
  if (!lead) throw new AdminError("CONFLICT", "The proposed lead is unavailable");
  requireResolvedCapability(context, "agents.run", {
    resourceType: "lead",
    resourceId: leadId,
    ownerProfileId: lead.assigned_to ?? undefined,
  });
}

/** Called only by the independent reviewer's locked approval transition. */
export async function queueGovernedReply(
  db: Queryable,
  context: RequestAuthorization,
  proposalId: string,
  leadId: string,
) {
  await requireLeadDispatch(db, context, leadId);
  const local = nativeCutover() && isGovernedReplyEnabled();
  if (!local && !getGovernedReplyDispatchConfig()) {
    throw new AdminError("CONFLICT", "Sandbox reply dispatch is unavailable");
  }
  const agent = await requireDraftAgent(db);
  const { created, run } = await createAgentRun(
    {
      agent_name: agent.display_name,
      workflow_type: "draft_reply",
      subject_id: leadId,
      trigger_type: "orchestrator",
      input_data: { lead_id: leadId, governed_reply_proposal_id: proposalId },
      created_by: context.actor.profileId,
    },
    db,
  );
  if (!created) throw new AdminError("CONFLICT", "This lead already has an active reply draft");
  await db.query("insert into governed_reply_dispatches(proposal_id,agent_run_id) values($1,$2)", [
    proposalId,
    run.id,
  ]);
  if (local) {
    const bound = await queryOne<{ enquiry_text: string | null; assigned_to: string | null }>(
      `select l.enquiry_text,l.assigned_to from human_approvals a join leads l on l.id=$2
       where a.id=$1 and a.approval_type='agent_action' and a.status='approved'
       and a.requested_by_profile_id<>$3 and a.context_data->>'action'='propose_agent_dispatch'
       and a.context_data->>'workflow_type'='draft_reply' and a.context_data->>'lead_id'=l.id::text
       and a.superseded_by is null for share of a,l`,
      [proposalId, leadId, context.actor.profileId],
      db,
    );
    if (!bound || !bound.assigned_to || run.retry_of)
      throw new AdminError("CONFLICT", "Review the proposal and original lead before drafting");
    requireResolvedCapability(context, "leads.view", {
      resourceType: "lead",
      resourceId: leadId,
      ownerProfileId: bound.assigned_to,
    });
    const draft = replyText(bound.enquiry_text ?? "");
    const summary = "Local reply draft. Human wording review required.";
    const review = await createApproval(
      {
        agent_run_id: run.id,
        approval_type: "reply_draft_review",
        requested_by: "Reply Draft Agent",
        context_summary: summary,
        context_data: {
          lead_id: leadId,
          draft_message: draft,
          context_summary: summary,
          risk_notes: [],
          governed_reply_proposal_id: proposalId,
          attempt_id: run.attempt_id,
        },
      },
      db,
    );
    await updateAgentRunResult(
      run.id,
      {
        status: "waiting_approval",
        output_summary: summary,
        output_data: { approval_id: review.id, draft_message: draft },
        human_review_required: true,
      },
      db,
    );
    await db.query(
      "update governed_reply_dispatches set state='received',updated_at=clock_timestamp() where agent_run_id=$1 and state='queued'",
      [run.id],
    );
  }
  await createActivityLog(
    {
      actor_type: "user",
      actor_id: context.actor.profileId,
      action: "queued approved reply draft",
      object_type: "approval",
      object_id: proposalId,
      diff_data: { agent_run_id: run.id, attempt_id: run.attempt_id, lead_id: leadId },
    },
    db,
  );
}

type QueuedReply = {
  id: string;
  attempt_id: string;
  subject_id: string;
  proposal_id: string;
  assigned_to: string | null;
};

/** A queued intent is the only one eligible for HTTP. Commit the claim before contacting n8n. */
export async function deliverGovernedReply(context: RequestAuthorization, proposalId: string) {
  if (legacyWorkflowsRetired()) return; // Only newly approved local drafts are handled in the original transaction.
  const config = getGovernedReplyDispatchConfig();
  if (!config) throw new AdminError("CONFLICT", "Sandbox reply dispatch is unavailable");
  const run = await transaction(async (db) => {
    const row = await queryOne<QueuedReply>(
      `select r.id,r.attempt_id,r.subject_id,d.proposal_id,a.assigned_to
         from governed_reply_dispatches d join agent_runs r on r.id=d.agent_run_id
         join human_approvals a on a.id=d.proposal_id
        where d.proposal_id=$1 and d.state='queued' and r.status='running'
          and a.approval_type='agent_action' and a.status='approved'
          and a.requested_by_profile_id <> $2 and r.created_by=$2
          and r.workflow_type='draft_reply' and r.subject_type='lead'
          and r.input_data->>'governed_reply_proposal_id'=a.id::text
          and a.context_data->>'action'='propose_agent_dispatch'
           and a.context_data->>'workflow_type'='draft_reply'
           and a.context_data->>'lead_id'=r.subject_id::text
        for update of r`,
      [proposalId, context.actor.profileId],
      db,
    );
    if (!row) return null;
    requireResolvedCapability(context, "approvals.decide", {
      resourceType: "human_approval",
      resourceId: row.proposal_id,
      ownerProfileId: row.assigned_to ?? undefined,
    });
    await requireLeadDispatch(db, context, row.subject_id);
    await requireDraftAgent(db);
    const claimed = await queryOne<{ agent_run_id: string }>(
      `update governed_reply_dispatches set state='dispatching',updated_at=clock_timestamp()
        where proposal_id=$1 and state='queued' returning agent_run_id`,
      [proposalId],
      db,
    );
    return claimed ? row : null;
  });
  if (!run) return;

  let state: "accepted" | "unconfirmed" = "accepted";
  try {
    await dispatchAgentWorkflow(
      config,
      {
        ...buildReplyDraftPayload({ leadId: run.subject_id, agentRunId: run.id }),
        workflow_type: "draft_reply",
        attempt_id: run.attempt_id,
      },
      { agentRunId: run.id, workflowType: "draft_reply" },
    );
  } catch {
    // Even a non-2xx response can follow a worker side effect. A bound callback can still arrive.
    state = "unconfirmed";
  }
  // A synchronous worker may have committed its callback before returning its HTTP response.
  await queryOne(
    `update governed_reply_dispatches set state=$2,updated_at=clock_timestamp()
    where agent_run_id=$1 and state='dispatching' returning agent_run_id`,
    [run.id, state],
  );
}

/** Runs inside the callback transaction after the run lock, including for bound invalid output. */
export async function acknowledgeGovernedReplyCallback(
  db: Queryable,
  runId: string,
  attemptId: string,
) {
  const receipt = await queryOne<{ agent_run_id: string }>(
    `update governed_reply_dispatches d set state='received',updated_at=clock_timestamp()
       from agent_runs r where d.agent_run_id=$1 and r.id=d.agent_run_id and r.attempt_id=$2
         and r.input_data->>'governed_reply_proposal_id'=d.proposal_id::text
         and d.state in ('dispatching','accepted','unconfirmed') returning d.agent_run_id`,
    [runId, attemptId],
    db,
  );
  if (!receipt) throw new AdminError("CONFLICT", "This draft callback has no outstanding delivery");
}
