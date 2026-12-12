import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { audienceInput } from "@/lib/campaign-audience";
import { loadRequestAuthorization, requireCapability } from "@/server/auth/authorization.server";
import { queryOne } from "@/server/db/neon.server";
import {
  campaignPilotEnabled,
  requirePilotCampaign,
} from "@/server/repositories/campaign-sessions";
import {
  previewAudience,
  exportAudience,
  draftSchema,
  saveOutreachDraft,
  deliverySchema,
  recordDelivery,
} from "@/server/commands/campaign-outreach.server";
export const latestOutreach = createServerFn({ method: "GET" })
  .validator((v: unknown) => z.uuid().parse(v))
  .handler(async ({ data }) => {
    if (!campaignPilotEnabled()) return null;
    const ctx = await loadRequestAuthorization();
    await requireCapability("campaigns.view", {}, ctx);
    const c = await requirePilotCampaign(ctx, data);
    if (!c.can_prepare) return null;
    return {
      draft: await queryOne<{ version: number; content: z.infer<typeof draftSchema> }>(
        "select version,content from campaign_outreach_drafts where campaign_id=$1 and owner_id=$2 order by version desc limit 1",
        [data, ctx.actor.profileId],
      ),
    };
  });
export const checkAudience = createServerFn({ method: "POST" })
  .validator((v: unknown) => audienceInput.parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("campaigns.view", {}, ctx);
    return previewAudience(ctx, data);
  });
export const downloadAudience = createServerFn({ method: "POST" })
  .validator((v: unknown) =>
    z.strictObject({ input: audienceInput, version: z.string().length(64) }).parse(v),
  )
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("campaigns.view", {}, ctx);
    return exportAudience(ctx, data.input, data.version);
  });
export const saveOutreach = createServerFn({ method: "POST" })
  .validator((v: unknown) => draftSchema.parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("campaigns.view", {}, ctx);
    return saveOutreachDraft(ctx, data);
  });
export const importDelivery = createServerFn({ method: "POST" })
  .validator((v: unknown) => deliverySchema.parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("campaigns.view", {}, ctx);
    return recordDelivery(ctx, data);
  });
