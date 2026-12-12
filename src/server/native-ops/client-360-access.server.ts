import { evaluateAuthorization } from "@/lib/admin/policy";
import type { Capability } from "@/lib/admin/types";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import type { Queryable } from "@/server/db/neon.server";
import { query } from "@/server/db/neon.server";
import { can } from "./access.server";
import {
  allowedLead,
  leadColumns,
  leadScope,
  ownedLeadLinks,
  refFor,
  visible,
  type LeadLinks,
} from "./briefing-access.server";
import { localDay } from "@/lib/sales-briefing";
import type { ClientChoice, Kind, Subject } from "@/lib/client-360";
import { companySectionCapabilities } from "@/server/company-workspace/capabilities";

type RecordRow = {
  id: string;
  name: string;
  stage: string;
  updated: string;
  account_id: string | null;
};
type Lead = RecordRow & LeadLinks;
export type Target = {
  choice: ClientChoice;
  kind: Kind;
  id: string;
  stage: string;
  aliases: string[];
  leads: Lead[];
  clients: RecordRow[];
};
export const owns = (ids: string[], id?: string | null) => !id || ids.includes(id);
export function displayName(raw: string | null, kind: string) {
  const name = (raw ?? "")
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ")
    .trim()
    .slice(0, 96);
  if (!name || /@|https?:|www\.|\+?\d[\d ()-]{7,}\d|(?:HKD|USD|CNY|HK\$)\s*\d/i.test(name))
    return kind;
  return name;
}
export function sourceRef(ctx: RequestAuthorization, kind: string, id: string) {
  return kind + " · " + refFor(ctx.actor.profileId, id).slice(0, 6).toUpperCase();
}
export function section(
  ctx: RequestAuthorization,
  t: Target,
  k: keyof typeof companySectionCapabilities,
) {
  if (t.kind !== "account") return true;
  return companySectionCapabilities[k].every(
    (capability: Capability) =>
      evaluateAuthorization({
        actor: ctx.actor,
        overrides: ctx.overrides,
        now: ctx.now,
        capability,
        target: { resourceType: "account", resourceId: t.id, ownerProfileId: ctx.actor.profileId },
      }).allowed,
  );
}
export async function clientDirectory(ctx: RequestAuthorization, db: Queryable, zone: string) {
  const owner = ctx.actor.profileId;
  const roots: Target[] = [];
  const accountMap = new Map<string, Target>();
  const make = (row: RecordRow, kind: Kind): Target => {
    const name = displayName(row.name, kind === "lead" ? "Enquiry" : "Company");
    const t: Target = {
      kind,
      id: row.id,
      stage: row.stage,
      aliases: [name],
      leads: [],
      clients: [],
      choice: {
        name,
        scope: kind === "lead" ? "lead_only" : kind,
        date: localDay(row.updated, zone),
        reference: refFor(owner, "360:" + kind + ":" + row.id),
      },
    };
    roots.push(t);
    return t;
  };
  if (can(ctx, "accounts.view")) {
    const accounts = await query<RecordRow>(
      "select id,name,lifecycle_stage stage,updated_at updated from accounts where account_owner=$1 order by id",
      [owner],
      db,
    );
    for (const a of accounts)
      if (visible(ctx, "account", a.id)) accountMap.set(a.id, make(a, "account"));
    const clients = await query<RecordRow>(
      "select id,company_name as name,onboarding_status stage,account_id,updated_at updated from clients where account_owner=$1 order by id",
      [owner],
      db,
    );
    for (const c of clients) {
      if (!visible(ctx, "client", c.id)) continue;
      const t = c.account_id ? accountMap.get(c.account_id) : make(c, "client");
      if (!t || !section(ctx, t, "commercial")) continue;
      t.clients.push(c);
      t.aliases.push(displayName(c.name, "Client"));
    }
  }
  if (can(ctx, "leads.view")) {
    const leads = await query<Lead>(
      `select l.id,l.company_name as name,l.status stage,l.account_id,l.updated_at updated,${leadColumns}
  from leads l ${ownedLeadLinks} where l.assigned_to=$1 and ${leadScope} order by l.id`,
      [owner],
      db,
    );
    for (const l of leads) {
      if (!allowedLead(ctx, l, l.id)) continue;
      const t = l.account_id ? accountMap.get(l.account_id) : make(l, "lead");
      if (!t || !section(ctx, t, "commercial")) continue;
      t.leads.push(l);
      t.aliases.push(displayName(l.name, "Enquiry"));
    }
  }
  return roots.sort(
    (a, b) =>
      a.choice.name.localeCompare(b.choice.name) ||
      a.choice.reference.localeCompare(b.choice.reference),
  );
}
export function linked(t: Target, s: Subject) {
  if (s.kind === "lead") return t.leads.some((l) => l.id === s.id);
  if (s.kind === "client") return t.clients.some((c) => c.id === s.id);
  return t.kind === "account" && t.id === s.id;
}
export type Link = {
  lead_id?: string | null;
  client_id?: string | null;
  account_id?: string | null;
};
export function belongs(t: Target, row: Link) {
  // All populated links must agree. Absent links never justify a match.
  return (
    !!(row.account_id || row.client_id || row.lead_id) &&
    (!row.account_id || (t.kind === "account" && row.account_id === t.id)) &&
    (!row.client_id || t.clients.some((c) => c.id === row.client_id)) &&
    (!row.lead_id || t.leads.some((l) => l.id === row.lead_id))
  );
}
