import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { evaluateAuthorization } from "@/lib/admin/policy";
import type { Capability } from "@/lib/admin/types";
const access: Readonly<Record<string, Capability>> = {
  campaign: "campaigns.view",
  quote: "quotes.view",
  lead: "leads.view",
  account: "accounts.view",
  engagement: "engagements.view",
  agent_run: "agents.view",
  human_approval: "approvals.view",
};
export function permitted(ctx: RequestAuthorization, type: string, id: string, owner: string) {
  if (!Object.hasOwn(access, type)) return false;
  return evaluateAuthorization({
    actor: ctx.actor,
    overrides: ctx.overrides,
    now: ctx.now,
    capability: access[type],
    target: { resourceType: type, resourceId: id, ownerProfileId: owner || undefined },
  }).allowed;
}
export function can(ctx: RequestAuthorization, capability: Capability) {
  return evaluateAuthorization({
    actor: ctx.actor,
    overrides: ctx.overrides,
    now: ctx.now,
    capability,
    target: {},
  }).allowed;
}
export function isOperator(ctx: RequestAuthorization) {
  return (
    (ctx.actor.role === "admin" || ctx.actor.role === "super_admin") && can(ctx, "agents.configure")
  );
}
