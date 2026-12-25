import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { AdminError } from "@/lib/admin/errors";
import { loadRequestAuthorization, requireCapability } from "@/server/auth/authorization.server";
import { reissueExpiredQuotationReview } from "@/server/commands/quotation-draft.server";
import { leadConfig } from "@/server/mcp/lead-draft-access.server";
import { quotationManagerIdentity } from "@/server/mcp/quotation-request.server";
import {
  getSalesProject,
  listAssignedQuotationReviews,
  listSalesProjects,
} from "@/server/native-ops/sales-project.server";

const projectInput = z.strictObject({ id: z.uuid() });
const projectPageInput = z.strictObject({ page: z.number().int().min(1).max(10000).optional() });
const reviewQueueInput = z.strictObject({
  pendingPage: z.number().int().min(1).max(10000).optional(),
  decidedPage: z.number().int().min(1).max(10000).optional(),
});

export const salesProjects = createServerFn({ method: "POST" })
  .validator((value: unknown) => projectPageInput.parse(value ?? {}))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("leads.view", {}, ctx);
    await requireCapability("agents.run", {}, ctx);
    return listSalesProjects(ctx, data.page);
  });

export const salesProject = createServerFn({ method: "POST" })
  .validator((value: unknown) => projectInput.parse(value))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("leads.view", {}, ctx);
    await requireCapability("agents.run", {}, ctx);
    return getSalesProject(ctx, data.id);
  });

export const renewSalesProjectReview = createServerFn({ method: "POST" })
  .validator((value: unknown) => projectInput.parse(value))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("quotes.create", {}, ctx);
    await requireCapability("agents.run", {}, ctx);
    const result = await reissueExpiredQuotationReview(ctx.actor.profileId, data.id);
    return { review_url: result.reviewUrl, expires_at: result.expiresAt };
  });

export const quotationReviewQueue = createServerFn({ method: "POST" })
  .validator((value: unknown) => reviewQueueInput.parse(value ?? {}))
  .handler(async ({ data }) => {
    const config = leadConfig();
    if (!config)
      throw new AdminError("FORBIDDEN", "Quotation reviews are unavailable in this browser");
    try {
      const identity = await quotationManagerIdentity(config.owner);
      return await listAssignedQuotationReviews(config.owner, identity.actor, identity.pilot, data);
    } catch (error) {
      if (error instanceof AdminError) throw error;
      throw new AdminError("FORBIDDEN", "Quotation reviews are unavailable in this browser");
    }
  });
