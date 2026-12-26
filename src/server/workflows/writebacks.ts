import type {
  QualificationWritebackPayload,
  RelationshipIntelligenceWritebackPayload,
  QuoteDraftWritebackPayload,
  ReplyDraftWritebackPayload,
  ScoreRenewalRiskWritebackPayload,
} from "@/lib/workflows/types";
import type { AgentPolicy, AgentWorkflowType } from "@/lib/agents";
import { normalizeQualificationData } from "@/lib/workflows/qualification";
import { z } from "zod";
import {
  AIOutputContractError,
  CURRENCY_MINOR_UNITS,
  parseAIOutput,
  safeOutputErrorCode,
  validateQuoteDraft,
} from "@/lib/workflows/output-contracts";
import { callbackProvenanceFields } from "@/lib/workflows/provenance";
import {
  qualificationWritebackSchema,
  replyDraftWritebackSchema,
  quoteDraftWritebackSchema,
  scoreRenewalRiskWritebackSchema,
  relationshipIntelligenceWritebackSchema,
} from "./writeback-payloads.server";
import {
  normalizeAIExecutionProvenance,
  providerUsageSchema,
  type AIExecutionProvenance,
} from "@/lib/workflows/provenance";
import type { AgentRun } from "@/lib/types";
import { readGovernedReplyRunMarker } from "@/lib/reply-draft-review";
import { hasGovernedReplyMarker } from "@/lib/workflows/governed-reply";
import { AdminError } from "@/lib/admin/errors";
import { transaction, type Queryable } from "@/server/db/neon.server";
import { normalizeAIUsage } from "@/server/workflows/ai-invocation.server";
import { isGovernedReplyEnabled } from "./governed-reply-config.server";
import { acknowledgeGovernedReplyCallback } from "./governed-reply-dispatch.server";
import { n8nTraceArguments, recordN8nTrace } from "./n8n-trace.server";
import { loadAgentPolicies } from "@/server/repositories/agent-policy";
import { createActivityLog } from "@/server/repositories/activity-logs";
import { getAgentRunForUpdate, updateAgentRunResult } from "@/server/repositories/agent-runs";
import { createApproval, notifyPendingApproval } from "@/server/repositories/approvals";
import { updateAccount } from "@/server/repositories/accounts";
import { applyEngagementScore, getEngagement } from "@/server/repositories/engagements";
import { assertLeadExists, updateLead } from "@/server/repositories/leads";
import { createQuote } from "@/server/repositories/quotes";
import { upsertRelationshipSignals } from "@/server/repositories/relationship-signals";

/**
 * Whether this workflow's effective policy permits parking a run in `waiting_approval`.
 *
 * Deliberately **not** `resolveDispatchableAgent`. A writeback runs after a dispatch that has
 * already happened, so an agent deactivated mid-run must still be able to record its result;
 * `status` is the dispatch path's business and nothing here reads it. Only `humanApproval`
 * is consulted, and only as a gate: each writeback keeps its own condition for *when* a run
 * deserves a human, and this decides whether that condition is allowed to fire at all.
 *
 * Until this existed, `human_approval` described the writebacks rather than governing them —
 * `/agents/$name` showed the flag beside values the dispatch path actually reads, and flipping
 * it changed nothing. It now reads the same effective-policy map the dispatch guard reads
 * (stored overrides already merged over the catalogue by `loadAgentPolicies`), rather than the
 * catalogue directly, so a stored override changes what a writeback does too, not only what
 * the badge on `/agents/$name` shows.
 *
 * Every catalogue workflow is always present in a map `loadAgentPolicies` produced, so a
 * missing entry here means the caller passed the wrong map, not a real gap — and this throws
 * rather than guessing, deliberately the opposite failure direction from
 * `resolveDispatchableAgent`'s fallback to `agent.status`. The guard fails safe toward
 * *refusing a dispatch that has not happened yet*, where a wrong guess only costs an agent run
 * that could be retried. This function fails loudly instead, because guessing `false` here
 * would silently skip human review on a run that already executed — the one thing this
 * function exists to decide.
 */
function agentParksForApproval(
  workflowType: AgentWorkflowType,
  policies: Map<AgentWorkflowType, AgentPolicy>,
): boolean {
  const policy = policies.get(workflowType);
  if (!policy) throw new Error(`No agent policy for workflow type "${workflowType}"`);
  return policy.humanApproval;
}

/**
 * Whether the agent run a callback names is actually the run for the record it wants to write.
 *
 * n8n supplies the run id and the subject id as two independent fields, so nothing but this
 * check stops a mis-wired workflow from writing one lead's qualification onto another lead, or
 * a quote draft onto an unrelated engagement. `getAgentRunForUpdate` already selects the whole
 * row, so `subject_type`/`subject_id` are in hand at no extra cost.
 */
class CallbackBindingError extends AdminError {
  constructor(message: string) {
    super("CONFLICT", message);
  }
}
function assertAgentRunSubject(
  agentRun: { subject_type?: unknown; subject_id?: unknown },
  expectedType: string,
  expectedId: string,
) {
  if (agentRun.subject_type !== expectedType || agentRun.subject_id !== expectedId) {
    throw new CallbackBindingError(
      `Agent run does not belong to this ${expectedType.replace(/_/g, " ")}`,
    );
  }
}

function assertCallbackIdentity(
  run: AgentRun,
  expectedWorkflow: AgentWorkflowType,
  payload: { agent_run_id: string; workflow_type?: string; attempt_id?: string },
) {
  if (
    run.id !== payload.agent_run_id ||
    run.workflow_type !== expectedWorkflow ||
    (payload.workflow_type !== undefined && payload.workflow_type !== expectedWorkflow)
  )
    throw new CallbackBindingError("Agent run does not belong to this workflow");
  if (payload.attempt_id !== undefined && payload.attempt_id !== run.attempt_id)
    throw new CallbackBindingError("Callback does not belong to this attempt");
}
function assertCallbackBinding(
  run: AgentRun,
  workflow: AgentWorkflowType,
  payload: { agent_run_id: string; workflow_type?: string; attempt_id?: string },
) {
  assertCallbackIdentity(run, workflow, payload);
  if (run.status === "failed") throw new CallbackBindingError("Agent run is no longer active");
}

/**
 * Governed reply callbacks are bound harder than legacy ones.
 *
 * The run must have been created from a verified proposal, so its `governed_reply_proposal_id`
 * must be a real UUID (a present-but-malformed marker fails closed instead of falling back to
 * legacy handling), the callback must name `draft_reply` explicitly, and it must carry the exact
 * DB-generated attempt. A callback that merely happens to know the run id cannot steer another
 * attempt's draft into a review. Returns the proposal id for governed runs, null for legacy ones.
 */
function assertGovernedReplyCallback(
  run: AgentRun,
  workflow: AgentWorkflowType,
  payload: { workflow_type?: string; attempt_id?: string },
): { proposalId: string; attemptId: string } | null {
  if (!hasGovernedReplyMarker(run.input_data)) return null;
  const marker = readGovernedReplyRunMarker(run.input_data);
  if (marker.kind !== "governed") {
    throw new CallbackBindingError("Agent run has an invalid governed reply marker");
  }
  if (workflow !== "draft_reply") {
    throw new CallbackBindingError("Agent run does not belong to this workflow");
  }
  if (payload.workflow_type === undefined) {
    throw new CallbackBindingError("A governed callback must name its workflow");
  }
  const attemptId = typeof run.attempt_id === "string" ? run.attempt_id : "";
  if (!payload.attempt_id || !attemptId || payload.attempt_id !== attemptId) {
    throw new CallbackBindingError("Callback does not belong to this attempt");
  }
  // The sandbox switch alone governs whether this callback may consume work. When it is off
  // (production or a disabled preview) the delivery stays outstanding for an operator instead
  // of being acknowledged or turned into a review. A missing webhook URL later does not change
  // that: an already-dispatched callback is still admissible while the sandbox remains enabled.
  if (!isGovernedReplyEnabled()) {
    throw new CallbackBindingError("Sandbox reply dispatch is unavailable");
  }
  return { proposalId: marker.proposalId, attemptId };
}

function writebackTelemetry(payload: {
  execution_metadata?: AIExecutionProvenance;
  usage?: import("@/lib/workflows/types").ProviderUsage;
  tokens_used?: number;
  model_used?: string;
}) {
  const provenance = normalizeAIExecutionProvenance(payload.execution_metadata);
  const usage = payload.usage ? providerUsageSchema.parse(payload.usage) : undefined;
  return {
    execution_metadata: provenance,
    tokens_used: usage?.totalTokens ?? payload.tokens_used ?? null,
    ...(usage ? { usage_data: normalizeAIUsage(usage) } : {}),
    model_used: payload.execution_metadata
      ? provenance.actualModel
      : payload.model_used === "deterministic-fallback"
        ? null
        : (payload.model_used ?? null),
  };
}

type BoundCallback = Parameters<typeof writebackTelemetry>[0] & {
  agent_run_id: string;
  workflow_type?: string;
  attempt_id?: string;
};
async function withInvalidOutputReceipt<T>(
  payload: BoundCallback,
  workflow: AgentWorkflowType,
  subject: { type: string; id: string },
  work: (db: Queryable, run: AgentRun) => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  let traceArgs: Record<string, unknown> | null = null;
  let traceStatus: "ok" | "error" = "error";
  let traceErrorCode: string | null = "callback_failed";
  try {
    const result = await transaction(async (db) => {
      // Bind evidence to the server's locked run, never merely to an id asserted by n8n.
      // Existing writers still apply their own state and output guards below.
      const boundRun = await getAgentRunForUpdate(payload.agent_run_id, db);
      if (!boundRun) throw new Error("Agent run not found");
      assertAgentRunSubject(boundRun, subject.type, subject.id);
      assertCallbackIdentity(boundRun, workflow, payload);
      assertGovernedReplyCallback(boundRun, workflow, payload);
      traceArgs = n8nTraceArguments(workflow, boundRun.id, {
        [`${subject.type}_id`]: boundRun.subject_id,
        attempt_id: boundRun.attempt_id,
      });
      await db.query("savepoint clientops_ai_output");
      try {
        return { ok: true as const, value: await work(db, boundRun) };
      } catch (error) {
        if (!(error instanceof AIOutputContractError)) throw error;
        await db.query("rollback to savepoint clientops_ai_output");
        const run = await getAgentRunForUpdate(payload.agent_run_id, db);
        if (!run) throw new Error("Agent run not found");
        assertAgentRunSubject(run, subject.type, subject.id);
        assertCallbackIdentity(run, workflow, payload);
        const governed = assertGovernedReplyCallback(run, workflow, payload);
        if (run.status === "failed" && run.outcome_code === "invalid_output")
          return { ok: false as const, error };
        if (run.status !== "running")
          throw new CallbackBindingError("Agent run is no longer active");
        // A correctly bound invalid output is a terminal delivery for a governed run: mark the
        // dispatch received in this same transaction so it cannot be re-delivered or closed as a
        // silent failure. Legacy runs have no dispatch receipt to update.
        if (governed) {
          await acknowledgeGovernedReplyCallback(db, run.id, governed.attemptId);
        }
        await updateAgentRunResult(
          run.id,
          {
            status: "failed",
            outcome_code: "invalid_output",
            output_data: { invalid_output_code: error.code },
            output_summary: "Invalid AI output; manual review required.",
            human_review_required: true,
            ...writebackTelemetry(payload),
          },
          db,
        );
        await createActivityLog(
          {
            actor_type: "agent",
            actor_id: run.id,
            actor_name: run.agent_name,
            action: "rejected invalid AI output",
            object_type: "agent_run",
            object_id: run.id,
            diff_data: { invalid_output_code: error.code },
          },
          db,
        );
        return { ok: false as const, error };
      }
    });
    traceStatus = result.ok ? "ok" : "error";
    traceErrorCode = result.ok ? null : "invalid_output";
    if (!result.ok) throw result.error;
    return result.value;
  } catch (error) {
    if (error instanceof CallbackBindingError) traceErrorCode = "callback_conflict";
    throw error;
  } finally {
    // Each delivery is an attempt (including replays), not another business write. This runs
    // after commit/rollback, so a rejected output or rolled-back write still leaves evidence.
    if (traceArgs) {
      await recordN8nTrace({
        source: "n8n_writeback",
        toolName: workflow,
        agentRunId: payload.agent_run_id,
        status: traceStatus,
        errorCode: traceErrorCode,
        durationMs: Date.now() - startedAt,
        args: traceArgs,
      });
    }
  }
}

/** Called only after token validation and bounded parsing; commercial data is never stored. */
export async function recordInvalidWriteback(
  body: unknown,
  workflow: AgentWorkflowType,
  schemaError?: string,
) {
  const subjectKey =
    workflow === "score_renewal_risk"
      ? "engagement_id"
      : workflow === "relationship_intelligence"
        ? "account_id"
        : "lead_id";
  const envelope = z
    .object({
      ...callbackProvenanceFields,
      agent_run_id: z.string().uuid(),
      workflow_type: z.string().optional(),
      lead_id: z.string().uuid().optional(),
      account_id: z.string().uuid().optional(),
      engagement_id: z.string().uuid().optional(),
      invalid_output_code: z.string().optional(),
    })
    .safeParse(body);
  if (!envelope.success) return;
  const payload = envelope.data;
  const subjectId = payload[subjectKey];
  if (!subjectId) return;
  try {
    await withInvalidOutputReceipt(
      payload,
      workflow,
      { type: subjectKey.replace("_id", ""), id: subjectId },
      async () => {
        throw new AIOutputContractError(
          safeOutputErrorCode(payload.invalid_output_code ?? schemaError),
        );
      },
    );
  } catch (error) {
    if (!(error instanceof AIOutputContractError) && !(error instanceof CallbackBindingError))
      throw error;
  }
}
export async function handleAIWriteback(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AIOutputContractError)
      return Response.json(
        { ok: false, error: error.code, next_action: "Manual review required" },
        { status: 400 },
      );
    if (error instanceof CallbackBindingError)
      return Response.json(
        { ok: false, error: "Callback identity or state conflict" },
        { status: 409 },
      );
    throw error;
  }
}

/**
 * Whether a qualification needs a human before it counts.
 *
 * `qualification_data` is model output relayed by n8n, so a field inside it may only ever
 * *raise* the review bar, never lower it. Treating it as authoritative let a model that
 * emitted `human_review_required: false` skip the review that the confidence threshold exists
 * to force.
 */
function getHumanReviewRequired(qualificationData: unknown, confidenceScore: number) {
  const requiredByConfidence = confidenceScore < 0.7;

  if (
    qualificationData &&
    typeof qualificationData === "object" &&
    "human_review_required" in qualificationData
  ) {
    return (
      requiredByConfidence ||
      Boolean((qualificationData as { human_review_required?: unknown }).human_review_required)
    );
  }

  return requiredByConfidence;
}

function getExistingApprovalId(outputData: unknown) {
  if (!outputData || typeof outputData !== "object") {
    return null;
  }

  const approvalId = (outputData as { approval_id?: unknown }).approval_id;
  return typeof approvalId === "string" && approvalId.length > 0 ? approvalId : null;
}

function getExistingQuoteDraftResult(outputData: unknown) {
  if (!outputData || typeof outputData !== "object") {
    return null;
  }

  const result = outputData as { quote_id?: unknown; approval_id?: unknown };
  if (typeof result.quote_id !== "string" || result.quote_id.length === 0) {
    return null;
  }

  return {
    quoteId: result.quote_id,
    approvalId: typeof result.approval_id === "string" ? result.approval_id : null,
  };
}

/**
 * No `agentParksForApproval` call here, and that is the honest shape rather than an omission:
 * `qualify_lead` carries `human_approval: false` and this writeback has no parking path to
 * gate. The score it writes is advisory — `human_review_required` flags a low-confidence
 * result for attention without withholding it — so the run always completes.
 * `__tests__/writebacks.test.ts` pins the catalogue flag to that absence, so flipping it to
 * `true` fails loudly instead of silently doing nothing.
 */
export async function writeQualificationResult(payload: QualificationWritebackPayload) {
  await withInvalidOutputReceipt(
    payload,
    "qualify_lead",
    { type: "lead", id: payload.lead_id },
    async (db, agentRun) => {
      assertAgentRunSubject(agentRun, "lead", payload.lead_id);
      assertCallbackBinding(agentRun, "qualify_lead", payload);

      // Every other writeback short-circuits on an already-settled run. Without it a redelivered
      // callback replays the model's scoring over whatever a rep has since edited by hand.
      if (agentRun.status === "completed") {
        return;
      }
      payload = parseAIOutput(qualificationWritebackSchema, payload);

      // Normalized before it is stored, not cast. The agent returns free-form model output, and
      // every reader of this column — the lead Insights tab most of all — assumes the declared
      // shape is actually there.
      const qualificationData = normalizeQualificationData(payload.qualification_data);

      await updateLead(
        payload.lead_id,
        {
          lead_score: payload.lead_score,
          qualification_data: qualificationData,
        },
        db,
      );

      await updateAgentRunResult(
        payload.agent_run_id,
        {
          status: "completed",
          output_data: qualificationData,
          output_summary: payload.output_summary,
          confidence_score: payload.confidence_score,
          human_review_required: getHumanReviewRequired(
            qualificationData,
            payload.confidence_score,
          ),
          ...writebackTelemetry(payload),
        },
        db,
      );

      await createActivityLog(
        {
          actor_type: "agent",
          actor_id: payload.agent_run_id,
          actor_name: "Lead Qualification Agent",
          action: "qualified lead",
          object_type: "lead",
          object_id: payload.lead_id,
          diff_data: {
            lead_score: payload.lead_score,
            qualification_data: qualificationData,
          },
        },
        db,
      );
    },
  );
}

export async function writeReplyDraftResult(payload: ReplyDraftWritebackPayload) {
  return withInvalidOutputReceipt(
    payload,
    "draft_reply",
    { type: "lead", id: payload.lead_id },
    async (db, agentRun) => {
      await assertLeadExists(payload.lead_id, db);
      assertAgentRunSubject(agentRun, "lead", payload.lead_id);
      assertCallbackBinding(agentRun, "draft_reply", payload);
      // A governed run keeps the stricter binding enforced by the callback wrapper; recomputing
      // it here keeps this writer correct if it is ever called through another path.
      const governed = assertGovernedReplyCallback(agentRun, "draft_reply", payload);

      if (agentRun.status === "waiting_approval" || agentRun.status === "completed") {
        const approvalId = getExistingApprovalId(agentRun.output_data);
        if (approvalId) {
          return approvalId;
        }
      }

      payload = parseAIOutput(replyDraftWritebackSchema, payload);
      // A governed reply is always a human, draft-only review: policy may allow other draft
      // replies to complete without review, but it can never bypass this one. Legacy
      // `draft_reply` runs keep the policy gate and the manual-send representation.
      const policies = await loadAgentPolicies();
      const approval = governed
        ? await createApproval(
            {
              agent_run_id: payload.agent_run_id,
              approval_type: "reply_draft_review",
              requested_by: "Reply Draft Agent",
              context_data: {
                lead_id: payload.lead_id,
                draft_message: payload.draft_message,
                confidence_score: payload.confidence_score,
                risk_notes: payload.risk_notes ?? [],
                governed_reply_proposal_id: governed.proposalId,
                attempt_id: governed.attemptId,
                context_summary: payload.context_summary,
              },
              context_summary: payload.context_summary,
              deferNotification: true,
            },
            db,
          )
        : agentParksForApproval("draft_reply", policies)
          ? await createApproval(
              {
                agent_run_id: payload.agent_run_id,
                approval_type: "message_send",
                requested_by: "Reply Draft Agent",
                context_data: {
                  lead_id: payload.lead_id,
                  draft_message: payload.draft_message,
                  confidence_score: payload.confidence_score,
                  risk_notes: payload.risk_notes ?? [],
                },
                context_summary: payload.context_summary,
                deferNotification: true,
              },
              db,
            )
          : null;

      // Forwarded, not measured. No n8n workflow sends these yet, so they stay null - the
      // Duration and Tokens columns already render "-" for null, and nothing claims
      // otherwise. When the workflows are updated the values land here with no code change.
      await updateAgentRunResult(
        payload.agent_run_id,
        {
          status: approval ? "waiting_approval" : "completed",
          output_data: {
            approval_id: approval?.id ?? null,
            draft_message: payload.draft_message,
            risk_notes: payload.risk_notes ?? [],
            ...(governed
              ? {
                  governed_reply_proposal_id: governed.proposalId,
                  attempt_id: governed.attemptId,
                }
              : {}),
          },
          output_summary: payload.context_summary,
          confidence_score: payload.confidence_score,
          human_review_required: Boolean(approval),
          ...writebackTelemetry(payload),
        },
        db,
      );
      if (approval) await notifyPendingApproval(approval, db);

      await createActivityLog(
        {
          actor_type: "agent",
          actor_id: payload.agent_run_id,
          actor_name: "Reply Draft Agent",
          action: approval ? "drafted reply for review" : "drafted reply",
          object_type: "lead",
          object_id: payload.lead_id,
          diff_data: {
            approval_id: approval?.id ?? null,
            ...(governed
              ? {
                  governed_reply_proposal_id: governed.proposalId,
                  attempt_id: governed.attemptId,
                }
              : {}),
          },
        },
        db,
      );

      // First committed result for a governed delivery: mark its dispatch received in this same
      // transaction. Replays returned above never reach this, so an already committed review can
      // never be re-acknowledged.
      if (governed) {
        await acknowledgeGovernedReplyCallback(db, agentRun.id, governed.attemptId);
      }

      return approval?.id ?? null;
    },
  );
}

export async function writeScoreRenewalRiskResult(payload: ScoreRenewalRiskWritebackPayload) {
  return withInvalidOutputReceipt(
    payload,
    "score_renewal_risk",
    { type: "engagement", id: payload.engagement_id },
    async (db, agentRun) => {
      assertAgentRunSubject(agentRun, "engagement", payload.engagement_id);
      assertCallbackBinding(agentRun, "score_renewal_risk", payload);

      if (agentRun.status === "waiting_approval") {
        const approvalId = getExistingApprovalId(agentRun.output_data);
        if (approvalId) {
          return { applied: false as const, approvalId };
        }
      }

      if (agentRun.status === "completed") {
        return { applied: true as const };
      }

      payload = parseAIOutput(scoreRenewalRiskWritebackSchema, payload);
      const engagement = await getEngagement(payload.engagement_id, db);
      const isRaiseToHigh = payload.renewal_risk === "high" && engagement.renewal_risk !== "high";
      // The condition is unchanged and stays where it was; the effective policy gates it.
      const policies = await loadAgentPolicies();
      const parksForApproval =
        agentParksForApproval("score_renewal_risk", policies) && isRaiseToHigh;

      const approval = parksForApproval
        ? await createApproval(
            {
              agent_run_id: payload.agent_run_id,
              approval_type: "cs_risk_review",
              requested_by: "Renewal Risk Agent",
              context_data: {
                engagement_id: payload.engagement_id,
                health_score: payload.health_score,
                renewal_risk: payload.renewal_risk,
                risk_reasoning: payload.risk_reasoning,
                suggested_next_action: payload.suggested_next_action,
              },
              context_summary: payload.output_summary,
              deferNotification: true,
            },
            db,
          )
        : null;

      await updateAgentRunResult(
        payload.agent_run_id,
        {
          status: parksForApproval ? "waiting_approval" : "completed",
          output_data: {
            health_score: payload.health_score,
            renewal_risk: payload.renewal_risk,
            risk_reasoning: payload.risk_reasoning,
            suggested_next_action: payload.suggested_next_action,
            ...(approval ? { approval_id: approval.id } : {}),
          },
          output_summary: payload.output_summary,
          confidence_score: payload.confidence,
          human_review_required: parksForApproval,
          ...writebackTelemetry(payload),
        },
        db,
      );
      if (approval) await notifyPendingApproval(approval, db);

      if (parksForApproval && approval) {
        await createActivityLog(
          {
            actor_type: "agent",
            actor_id: payload.agent_run_id,
            actor_name: "Renewal Risk Agent",
            action: "flagged high renewal risk for review",
            object_type: "engagement",
            object_id: payload.engagement_id,
            diff_data: { approval_id: approval.id },
          },
          db,
        );

        return { applied: false as const, approvalId: approval.id };
      }

      await applyEngagementScore(
        payload.engagement_id,
        {
          health_score: payload.health_score,
          renewal_risk: payload.renewal_risk,
          risk_reasoning: payload.risk_reasoning,
          next_action: payload.suggested_next_action,
        },
        db,
      );

      await createActivityLog(
        {
          actor_type: "agent",
          actor_id: payload.agent_run_id,
          actor_name: "Renewal Risk Agent",
          action: "scored renewal risk",
          object_type: "engagement",
          object_id: payload.engagement_id,
          diff_data: { health_score: payload.health_score, renewal_risk: payload.renewal_risk },
        },
        db,
      );

      return { applied: true as const };
    },
  );
}

export async function writeQuoteDraftResult(payload: QuoteDraftWritebackPayload) {
  return withInvalidOutputReceipt(
    payload,
    "draft_quote",
    { type: "lead", id: payload.lead_id },
    async (db, agentRun) => {
      await assertLeadExists(payload.lead_id, db);
      assertAgentRunSubject(agentRun, "lead", payload.lead_id);
      assertCallbackBinding(agentRun, "draft_quote", payload);

      if (agentRun.status === "waiting_approval" || agentRun.status === "completed") {
        const existingResult = getExistingQuoteDraftResult(agentRun.output_data);
        if (existingResult) {
          return existingResult;
        }
      }

      payload = parseAIOutput(quoteDraftWritebackSchema, payload);
      const currencies = (
        await db.query<{ currency: string }>(
          "select distinct currency from pricing_templates where active=true",
        )
      ).rows.map((row) => row.currency);
      payload = {
        ...payload,
        quote: validateQuoteDraft(payload.quote, {
          allowedCurrencies: currencies,
          minorUnitsByCurrency: CURRENCY_MINOR_UNITS,
        }),
      };
      const quote = await createQuote(
        {
          lead_id: payload.lead_id,
          created_by: agentRun.created_by ?? null,
          currency: payload.quote.currency,
          total_value: payload.quote.total_value,
          valid_until: payload.quote.valid_until ?? null,
          line_items: payload.quote.line_items,
        },
        db,
      );

      // A staff member chooses the business unit before requesting approval to send.
      await updateAgentRunResult(
        payload.agent_run_id,
        {
          status: "completed",
          output_data: {
            quote_id: quote.id,
            approval_id: null,
          },
          output_summary: payload.context_summary ?? "Draft quote created.",
          confidence_score: payload.confidence_score,
          human_review_required: false,
          ...writebackTelemetry(payload),
        },
        db,
      );

      await createActivityLog(
        {
          actor_type: "agent",
          actor_id: payload.agent_run_id,
          actor_name: "Quote Draft Agent",
          action: "created draft quote",
          object_type: "quote",
          object_id: quote.id,
          diff_data: { lead_id: payload.lead_id, approval_id: null },
        },
        db,
      );

      return { quoteId: quote.id, approvalId: null };
    },
  );
}

/**
 * Like `writeQualificationResult`, no gate: `relationship_intelligence` carries
 * `human_approval: false` and there is no parking path to gate. Signals and a suggested next
 * action are surfaced for a human to act on, not held back pending one, and no `approval_type`
 * in the `approvals` check constraint describes this run. The catalogue flag is pinned to
 * `false` in `__tests__/writebacks.test.ts` so it cannot start claiming otherwise.
 */
export async function writeRelationshipIntelligenceResult(
  payload: RelationshipIntelligenceWritebackPayload,
) {
  return withInvalidOutputReceipt(
    payload,
    "relationship_intelligence",
    { type: "account", id: payload.account_id },
    async (db, agentRun) => {
      assertAgentRunSubject(agentRun, "account", payload.account_id);
      assertCallbackBinding(agentRun, "relationship_intelligence", payload);

      if (agentRun.status === "completed") {
        return { applied: true as const };
      }

      payload = parseAIOutput(relationshipIntelligenceWritebackSchema, payload);
      await updateAccount(
        payload.account_id,
        {
          next_action: payload.next_action,
          last_activity_at: new Date().toISOString(),
        },
        db,
      );

      const signals = await upsertRelationshipSignals(
        payload.account_id,
        payload.signals.map((signal) => ({
          account_id: payload.account_id,
          source: "ai",
          ...signal,
        })),
        db,
      );

      await updateAgentRunResult(
        payload.agent_run_id,
        {
          status: "completed",
          output_data: { next_action: payload.next_action, signals },
          output_summary: payload.output_summary,
          confidence_score: payload.confidence_score,
          human_review_required: false,
          ...writebackTelemetry(payload),
        },
        db,
      );

      await createActivityLog(
        {
          actor_type: "agent",
          actor_id: payload.agent_run_id,
          actor_name: "Relationship Intelligence Agent",
          action: "analyzed account relationship",
          object_type: "account",
          object_id: payload.account_id,
          diff_data: { signal_count: signals.length, next_action: payload.next_action },
        },
        db,
      );

      return { applied: true as const, signalCount: signals.length };
    },
  );
}
