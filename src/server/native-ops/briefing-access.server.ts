import { createHash } from "node:crypto";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import type { Queryable } from "@/server/db/neon.server";
import type { BriefingDay, Signal } from "@/lib/sales-briefing";
import { evaluateAuthorization } from "@/lib/admin/policy";
import type { Capability } from "@/lib/admin/types";
import { permitted } from "./access.server";

export type Reader = (
  ctx: RequestAuthorization,
  day: BriefingDay,
  db: Queryable,
  snapshot?: ReturnType<typeof import("./briefing-deals.server").briefingQuotes>,
) => Promise<Signal[]>;
const special: Record<string, Capability> = {
  sales_brief: "quotes.view",
  account_contact: "contacts.view",
  campaign_member: "campaigns.view",
  campaign_session: "campaigns.view",
  project: "engagements.view",
  deal: "accounts.view",
  job_sheet: "job_sheets.view",
  touchpoint: "engagements.view",
  success_touchpoint: "engagements.view",
  client_contact: "contacts.view",
};
export function visible(ctx: RequestAuthorization, type: string, id: string) {
  const owner = ctx.actor.profileId;
  const target = { resourceType: type, resourceId: id, ownerProfileId: owner };
  const check = (capability: Capability) =>
    evaluateAuthorization({
      actor: ctx.actor,
      overrides: ctx.overrides,
      now: ctx.now,
      target,
      capability,
    }).allowed;
  return (
    check("agents.run") &&
    (Object.hasOwn(special, type) ? check(special[type]) : permitted(ctx, type, id, owner))
  );
}
export function refFor(owner: string, key: string) {
  return createHash("sha256")
    .update(JSON.stringify(["daily", owner, key]))
    .digest("hex")
    .slice(0, 24);
}
export function displayRef(ctx: RequestAuthorization, kind: string, id: string) {
  return kind + " · " + refFor(ctx.actor.profileId, id).slice(0, 6).toUpperCase();
}
export const stamp = (value: string | Date) => new Date(value).toISOString();
export const ownedLeadLinks = `
 left join accounts la on la.id=l.account_id
 left join account_contacts lc on lc.id=l.contact_id
 left join accounts lca on lca.id=lc.account_id
 left join campaign_members lm on lm.id=l.campaign_member_id
 left join campaigns ls on ls.id=l.source_campaign_id
 left join campaigns lmc on lmc.id=lm.campaign_id`;
export const leadScope = `
 (l.account_id is null or la.account_owner=$1)
 and (l.contact_id is null or lca.account_owner=$1)
 and (l.source_campaign_id is null or ls.owner=$1)
 and (l.campaign_member_id is null or (lmc.owner=$1 and coalesce(lm.follow_up_owner,$1)=$1))`;
export const leadColumns = `l.account_id as linked_account,l.contact_id as linked_contact,lca.id as contact_account,
  l.source_campaign_id as linked_campaign,l.campaign_member_id as member,lmc.id as member_campaign`;
export type LeadLinks = {
  linked_account: string | null;
  linked_contact: string | null;
  contact_account: string | null;
  linked_campaign: string | null;
  member: string | null;
  member_campaign: string | null;
};
export function allowedLead(ctx: RequestAuthorization, row: LeadLinks, id: string) {
  return (
    visible(ctx, "lead", id) &&
    (!row.linked_account || !row.contact_account || row.linked_account === row.contact_account) &&
    (!row.linked_account || visible(ctx, "account", row.linked_account)) &&
    (!row.linked_contact || visible(ctx, "account_contact", row.linked_contact)) &&
    (!row.contact_account || visible(ctx, "account", row.contact_account)) &&
    (!row.linked_campaign || visible(ctx, "campaign", row.linked_campaign)) &&
    (!row.member || visible(ctx, "campaign_member", row.member)) &&
    (!row.member_campaign || visible(ctx, "campaign", row.member_campaign))
  );
}
export async function eligibleLeadIds(ctx: RequestAuthorization, db: Queryable, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const rows = await db.query<LeadLinks & { id: string }>(
    `select l.id,${leadColumns} from leads l ${ownedLeadLinks}
  where l.assigned_to=$1 and l.id=any($2::uuid[]) and ${leadScope}`,
    [ctx.actor.profileId, ids],
  );
  return new Set(rows.rows.filter((row) => allowedLead(ctx, row, row.id)).map((row) => row.id));
}
// Only carry identifiers across server reads. A conflicting link cannot resolve by precedence.
export function subjectFor(
  row: import("@/lib/client-360").Subject & {
    linked_account?: string | null;
    contact_account?: string | null;
    accounts?: (string | null)[];
  },
): import("@/lib/client-360").Subject | undefined {
  const { lead_id, client_id, account_id } = row;
  if (!lead_id && !client_id && !account_id) return;
  const accounts = new Set(
    [account_id, row.linked_account, row.contact_account, ...(row.accounts ?? [])].filter(Boolean),
  );
  if (accounts.size > 1) return;
  if (lead_id && row.linked_account === null && (accounts.size || client_id)) return;
  if (client_id && row.accounts?.[0] === null && (accounts.size || lead_id)) return;
  return { lead_id, client_id, account_id };
}
