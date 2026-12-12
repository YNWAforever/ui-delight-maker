import { resolveReportIssues } from "@/server/imports/webinar.server";
import {
  listConsultations,
  saveCallbacks,
  callbackRequest,
} from "@/server/commands/campaign-callbacks.server";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { loadRequestAuthorization, requireCapability } from "@/server/auth/authorization.server";
import { query, transaction } from "@/server/db/neon.server";
import {
  campaignPilotEnabled,
  requirePilotCampaign,
  getParticipationSummary,
  unavailable,
} from "@/server/repositories/campaign-sessions";
import { finalizeAttendance } from "@/server/imports/webinar.server";
const base = z.strictObject({ campaignId: z.uuid() });
export const getWebinars = createServerFn({ method: "GET" })
  .validator((v: unknown) => base.parse(v))
  .handler(async ({ data }) => {
    if (!campaignPilotEnabled()) return null;
    const ctx = await loadRequestAuthorization();
    await requireCapability("campaigns.view", {}, ctx);
    const campaign = await requirePilotCampaign(ctx, data.campaignId);
    const sessions = await query<{
      id: string;
      title: string;
      starts_at: string;
      ends_at: string;
      timezone: string;
    }>(
      "select id,title,starts_at,ends_at,timezone from campaign_sessions where campaign_id=$1 order by starts_at desc",
      [campaign.id],
    );
    return { sessions, canReconcile: !!campaign.can_reconcile, canPrepare: !!campaign.can_prepare };
  });
export const getWebinarSummary = createServerFn({ method: "GET" })
  .validator((v: unknown) => z.uuid().parse(v))
  .handler(async ({ data }) => {
    if (!campaignPilotEnabled()) return unavailable();
    const ctx = await loadRequestAuthorization();
    await requireCapability("campaigns.view", {}, ctx);
    return getParticipationSummary(ctx, data);
  });
const createSchema = base.extend({
  id: z.uuid(),
  title: z.string().trim().min(1).max(160),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  timezone: z.string().max(80),
});
export const createWebinar = createServerFn({ method: "POST" })
  .validator((v: unknown) => createSchema.parse(v))
  .handler(async ({ data }) => {
    if (!campaignPilotEnabled()) return unavailable();
    new Intl.DateTimeFormat("en", { timeZone: data.timezone });
    const ctx = await loadRequestAuthorization();
    await requireCapability("campaigns.view", {}, ctx);
    return transaction(async (db) => {
      await requirePilotCampaign(ctx, data.campaignId, db, "reconcile");
      await db.query(
        "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$2,$3,$4,$5,$6) on conflict(id) do nothing",
        [data.id, data.campaignId, data.title, data.startsAt, data.endsAt, data.timezone],
      );
      return { id: data.id };
    });
  });
export const completeWebinar = createServerFn({ method: "POST" })
  .validator((v: unknown) =>
    z
      .strictObject({
        id: z.uuid(),
        version: z.int().nonnegative(),
        reportComplete: z.literal(true),
      })
      .parse(v),
  )
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("campaigns.view", {}, ctx);
    return finalizeAttendance(ctx, data.id, data.version);
  });
export const getConsultations = createServerFn({ method: "GET" })
  .validator((v: unknown) => z.uuid().parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("campaigns.view", {}, ctx);
    return listConsultations(ctx, data);
  });
export const confirmCallbacks = createServerFn({ method: "POST" })
  .validator((v: unknown) => callbackRequest.parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("tasks.create", {}, ctx);
    return saveCallbacks(ctx, data);
  });
export const confirmCorrections = createServerFn({ method: "POST" })
  .validator((v: unknown) =>
    z
      .strictObject({ id: z.uuid(), version: z.int().nonnegative(), reviewed: z.literal(true) })
      .parse(v),
  )
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("campaigns.view", {}, ctx);
    return resolveReportIssues(ctx, data.id, data.version);
  });
