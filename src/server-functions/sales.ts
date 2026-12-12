import { consultationCandidates } from "@/server/commands/sales-brief.server";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { loadRequestAuthorization, requireCapability } from "@/server/auth/authorization.server";
import { salesEnabled, saveBrief, qualifyConsultation } from "@/server/commands/sales-brief.server";
import {
  salesOverview,
  salesCatalog,
  saveSalesQuote,
  getSalesReview,
  getSalesHandoff,
  withdrawSalesQuote,
} from "@/server/commands/sales-quote.server";
import { targetSchema, draftInput, briefInput, intakeInput } from "@/lib/sales-scope";
export const fetchSalesWorkspace = createServerFn({ method: "GET" })
  .validator((v: unknown) => targetSchema.parse(v))
  .handler(async ({ data }) => {
    if (!salesEnabled()) return null;
    const ctx = await loadRequestAuthorization();
    await requireCapability(data.clientId ? "accounts.view" : "leads.view", {}, ctx);
    const workspace = await salesOverview(ctx, data);
    return { ...workspace, catalog: await salesCatalog(ctx) };
  });
export const confirmBrief = createServerFn({ method: "POST" })
  .validator((v: unknown) => briefInput.parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability(data.clientId ? "accounts.update" : "leads.update", {}, ctx);
    return saveBrief(ctx, data);
  });
export const confirmLeadIntake = createServerFn({ method: "POST" })
  .validator((v: unknown) => intakeInput.parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("leads.create", {}, ctx);
    return qualifyConsultation(ctx, data);
  });
export const confirmSalesDraft = createServerFn({ method: "POST" })
  .validator((v: unknown) => draftInput.parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("quotes.create", {}, ctx);
    return saveSalesQuote(ctx, data);
  });
export const fetchSalesReview = createServerFn({ method: "GET" })
  .validator((v: unknown) => z.uuid().parse(v))
  .handler(async ({ data }) => {
    if (!salesEnabled()) return null;
    const ctx = await loadRequestAuthorization();
    await requireCapability("quotes.view", { resourceType: "quote", resourceId: data }, ctx);
    const review = await getSalesReview(ctx, data);
    if (!review) return null;
    return {
      ...review,
      isOwner: review.owner === ctx.actor.profileId,
      canWithdraw: review.status === "approved" && review.reviewer?.id === ctx.actor.profileId,
      handoff: review.owner === ctx.actor.profileId ? await getSalesHandoff(ctx, data) : null,
    };
  });
export const confirmWithdrawal = createServerFn({ method: "POST" })
  .validator((v: unknown) => z.uuid().parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("quotes.approve", { resourceType: "quote", resourceId: data }, ctx);
    return withdrawSalesQuote(ctx, data);
  });
export const getLeadCandidates = createServerFn({ method: "GET" })
  .validator((v: unknown) => z.uuid().parse(v))
  .handler(async ({ data }) => {
    const ctx = await loadRequestAuthorization();
    await requireCapability("leads.create", {}, ctx);
    return consultationCandidates(ctx, data);
  });
