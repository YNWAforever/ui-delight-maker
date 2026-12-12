import { nativeCutover } from "@/lib/native-cutover";
import { salesPreview } from "@/server/native-ops/sales-preview.server";
import { createInbound, salesEnabled } from "@/server/commands/sales-brief.server";
import { resolveDispatchableAgent } from "@/lib/agents";
import {
  loadRequestAuthorization,
  requireCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { authorizeDomainLinks } from "@/server/auth/domain-links.server";
import {
  CreateLeadSchema,
  MoveLeadStageSchema,
  UpdateLeadSchema,
} from "@/lib/operations/input-schemas";
import { parseOperationInput } from "@/lib/operations/errors";
import { evaluateAuthorization } from "@/lib/admin/policy";
import { loadAgentPolicies } from "@/server/repositories/agent-policy";
import { createServerFn } from "@tanstack/react-start";
import { requireNeonAuthSession } from "@/lib/auth/neon-auth.server";
import { getN8nDispatchConfig, n8nFailureOutcome } from "@/lib/n8n";
import { dispatchAgentWorkflow } from "@/server/workflows/n8n-dispatch.server";
import { buildQualificationPayload, buildReplyDraftPayload } from "@/lib/workflows/payloads";
import {
  createAgentRun,
  findActiveRun,
  updateAgentRunResult,
} from "@/server/repositories/agent-runs";
import {
  convertWonLeadToEngagement,
  createLead as createLeadInNeon,
  getLeadWithActivity,
  listLeads,
  listLeadsPage,
  moveLeadStage as moveLeadStageInNeon,
  updateLead as updateLeadInNeon,
  type LeadPageFilters,
} from "@/server/repositories/leads";
import { summariseLeadTimeline } from "@/server/read-models/lead-timeline";
import { serializeActivityLog, serializeAgentRun } from "@/lib/serializable";
import type { Engagement, Lead } from "@/lib/types";

type GetLeadsInput = {
  status?: string;
  source?: string;
  assigned_to?: string;
  contact_id?: string;
  account_id?: string;
  source_campaign_id?: string;
};

export type LeadListItem = Lead & {
  owner_display_name?: string | null;
  /** Absent legacy responses remain read-only. */
  can_update?: boolean;
};

export const getLeads = createServerFn({ method: "GET" })
  .validator((data: unknown) => (data ?? {}) as GetLeadsInput)
  .handler(async ({ data }) => {
    await requireCapability("leads.view");
    await requireNeonAuthSession();
    return listLeads(data);
  });

export const getLeadsPage = createServerFn({ method: "GET" })
  .validator((data: unknown) => (data ?? {}) as LeadPageFilters)
  .handler(async ({ data }) => {
    const context = await loadRequestAuthorization();
    await requireCapability("leads.view", {}, context);
    await requireNeonAuthSession();
    const page = await listLeadsPage(data);
    return {
      ...page,
      can_create: evaluateAuthorization({
        actor: context.actor,
        capability: "leads.create",
        target: {},
        overrides: context.overrides,
        now: context.now,
      }).allowed,
      items: page.items.map(
        (lead): LeadListItem => ({
          ...lead,
          can_update: evaluateAuthorization({
            actor: context.actor,
            capability: "leads.update",
            target: {
              resourceType: "lead",
              resourceId: lead.id,
              ...(lead.assigned_to ? { ownerProfileId: lead.assigned_to } : {}),
            },
            overrides: context.overrides,
            now: context.now,
          }).allowed,
        }),
      ),
    };
  });

export const getLead = createServerFn({ method: "GET" })
  .validator((data: unknown) => data as { id: string })
  .handler(async ({ data }) => {
    await requireCapability("leads.view", { resourceType: "lead", resourceId: data.id });
    await requireNeonAuthSession();
    const result = await getLeadWithActivity(data.id);
    return {
      lead: result.lead,
      activityLogs: result.activityLogs.map(serializeActivityLog),
    };
  });

export const getLeadTimelineSummary = createServerFn({ method: "GET" })
  .validator((data: unknown) => data as { leadId: string })
  .handler(async ({ data }) => {
    // Gated as a read, because it is one. Deliberately NOT `agents.run`: nothing is
    // dispatched, no agent row is written, and requiring a capability the operation does
    // not need would lock out users who should see this.
    await requireCapability("leads.view", { resourceType: "lead", resourceId: data.leadId });
    return summariseLeadTimeline(data.leadId);
  });

/**
 * Authorize every parent a lead write points at, and the assignee. Checking only the lead itself
 * let a caller attach a lead to an account, contact or campaign — or hand it to a profile — that
 * they could not otherwise reach.
 */
async function authorizeLeadLinks(
  capability: "leads.create" | "leads.update",
  input: { assigned_to?: string | null },
  context: RequestAuthorization,
) {
  await authorizeDomainLinks(capability, input, context);
  if (input.assigned_to) {
    await requireCapability(capability, { ownerProfileId: input.assigned_to }, context);
  }
}

export const createLead = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseOperationInput(CreateLeadSchema, data))
  .handler(async ({ data }) => {
    const context = await loadRequestAuthorization();
    await requireCapability("leads.create", {}, context);
    await authorizeLeadLinks("leads.create", data, context);
    const { intakeKey, ...input } = data;
    if (
      salesEnabled() &&
      context.actor.role === "sales" &&
      !data.source_campaign_id &&
      !data.campaign_member_id
    ) {
      if (!intakeKey) throw new Error("Reload the lead form before saving.");
      return createInbound(context, input, intakeKey);
    }
    return createLeadInNeon({ ...input, source: data.source ?? null });
  });

export const updateLead = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseOperationInput(UpdateLeadSchema, data))
  .handler(async ({ data }) => {
    const context = await loadRequestAuthorization();
    await requireCapability("leads.update", { resourceType: "lead", resourceId: data.id }, context);
    await authorizeLeadLinks("leads.update", data.updates, context);
    return updateLeadInNeon(data.id, data.updates);
  });

export const moveLeadStage = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseOperationInput(MoveLeadStageSchema, data))
  .handler(async ({ data }) => {
    const context = await loadRequestAuthorization();
    await requireCapability("leads.update", { resourceType: "lead", resourceId: data.id }, context);
    return moveLeadStageInNeon({
      id: data.id,
      status: data.status,
      reason: data.reason,
      actorId: context.actor.profileId,
    });
  });

export const convertWonLead = createServerFn({ method: "POST" })
  .validator(
    (data: unknown) =>
      data as {
        leadId: string;
        productId: string;
        value?: number;
        billingPeriod: Engagement["billing_period"];
        startDate?: string;
        renewalDate?: string;
        quoteId?: string;
      },
  )
  .handler(async ({ data }) => {
    await requireCapability("leads.convert", { resourceType: "lead", resourceId: data.leadId });
    const session = await requireNeonAuthSession();
    return convertWonLeadToEngagement({ ...data, actorId: session.profile.id });
  });

export const triggerLeadAgent = createServerFn({ method: "POST" })
  .validator((data: unknown) => data as { leadId: string })
  .handler(async ({ data }) => {
    await requireCapability("agents.run", { resourceType: "lead", resourceId: data.leadId });
    const session = await requireNeonAuthSession();
    if (nativeCutover()) {
      const preview = await salesPreview(
        await loadRequestAuthorization(),
        "qualify_lead",
        data.leadId,
      );
      return { triggered: false as const, reason: "native_preview" as const, preview };
    }
    const existingRun = await findActiveRun(data.leadId, "qualify_lead");
    if (existingRun) {
      return {
        triggered: false,
        run: serializeAgentRun(existingRun),
        reason: "already_running" as const,
      };
    }

    const dispatchConfig = getN8nDispatchConfig(process.env.N8N_QUALIFY_LEAD_WEBHOOK_URL);
    if (!dispatchConfig) {
      return {
        triggered: false,
        reason: "missing_webhook" as const,
      };
    }

    // After the capability check, so an unauthorised caller is refused for being unauthorised
    // rather than told the agent is inactive; before createAgentRun, so no run row records a
    // dispatch that never happened.
    const policies = await loadAgentPolicies();
    const dispatchable = resolveDispatchableAgent("qualify_lead", policies);
    if (!dispatchable.dispatchable) {
      return { triggered: false, reason: dispatchable.reason };
    }

    const { run, created } = await createAgentRun({
      agent_name: dispatchable.agent.display_name,
      workflow_type: "qualify_lead",
      subject_id: data.leadId,
      input_data: { lead_id: data.leadId },
      created_by: session.profile.id,
    });

    if (!created) {
      return {
        triggered: false,
        run: serializeAgentRun(run),
        reason: "already_running" as const,
      };
    }

    try {
      await dispatchAgentWorkflow(
        dispatchConfig,
        buildQualificationPayload({ leadId: data.leadId, agentRunId: run.id }),
        { agentRunId: run.id, workflowType: "qualify_lead" },
      );
    } catch (error) {
      await updateAgentRunResult(run.id, {
        status: "failed",
        outcome_code: n8nFailureOutcome(error),
        output_data: {
          dispatch_error: error instanceof Error ? error.message : "Unknown n8n dispatch error",
        },
        output_summary: "Failed to dispatch lead qualification workflow.",
      });
      throw error;
    }

    return { triggered: true, run: serializeAgentRun(run) };
  });

export const triggerLeadReplyDraft = createServerFn({ method: "POST" })
  .validator((data: unknown) => data as { leadId: string })
  .handler(async ({ data }) => {
    await requireCapability("agents.run", { resourceType: "lead", resourceId: data.leadId });
    const session = await requireNeonAuthSession();
    if (nativeCutover()) {
      const preview = await salesPreview(
        await loadRequestAuthorization(),
        "draft_reply",
        data.leadId,
      );
      return { triggered: false as const, reason: "native_preview" as const, preview };
    }
    const existingRun = await findActiveRun(data.leadId, "draft_reply");
    if (existingRun) {
      return {
        triggered: false,
        run: serializeAgentRun(existingRun),
        reason: "already_running" as const,
      };
    }

    const dispatchConfig = getN8nDispatchConfig(process.env.N8N_DRAFT_REPLY_WEBHOOK_URL);
    if (!dispatchConfig) {
      return {
        triggered: false,
        reason: "missing_webhook" as const,
      };
    }

    // After the capability check, so an unauthorised caller is refused for being unauthorised
    // rather than told the agent is inactive; before createAgentRun, so no run row records a
    // dispatch that never happened.
    const policies = await loadAgentPolicies();
    const dispatchable = resolveDispatchableAgent("draft_reply", policies);
    if (!dispatchable.dispatchable) {
      return { triggered: false, reason: dispatchable.reason };
    }

    const { run, created } = await createAgentRun({
      agent_name: dispatchable.agent.display_name,
      workflow_type: "draft_reply",
      subject_id: data.leadId,
      input_data: { lead_id: data.leadId },
      created_by: session.profile.id,
    });

    if (!created) {
      return {
        triggered: false,
        run: serializeAgentRun(run),
        reason: "already_running" as const,
      };
    }

    try {
      await dispatchAgentWorkflow(
        dispatchConfig,
        buildReplyDraftPayload({ leadId: data.leadId, agentRunId: run.id }),
        { agentRunId: run.id, workflowType: "draft_reply" },
      );
    } catch (error) {
      await updateAgentRunResult(run.id, {
        status: "failed",
        outcome_code: n8nFailureOutcome(error),
        output_data: {
          dispatch_error: error instanceof Error ? error.message : "Unknown n8n dispatch error",
        },
        output_summary: "Failed to dispatch reply draft workflow.",
      });
      throw error;
    }

    return { triggered: true, run: serializeAgentRun(run) };
  });
