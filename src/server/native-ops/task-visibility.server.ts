import type { RequestAuthorization } from "@/server/auth/authorization.server";
import {
  allowedLead,
  leadColumns,
  leadScope,
  ownedLeadLinks,
  visible,
  type LeadLinks,
} from "./briefing-access.server";

export type TaskRelationships = LeadLinks & {
  lead_id: string | null;
  account_id: string | null;
  client_id: string | null;
  contact_id: string | null;
  deal_id: string | null;
  project_id: string | null;
  accounts: (string | null)[];
};

// Both batched readers use t for tasks, m for the callback member and $1 for the owner.
// Keep account order stable for subjectFor and Client 360.
export const taskRelationshipColumns = `t.lead_id,t.account_id,t.client_id,t.contact_id,t.deal_id,t.project_id,
 array[cl.account_id,tc.account_id,d.account_id,pr.account_id,m.account_id] accounts,${leadColumns}`;

export const taskRelationshipJoins = `
 left join leads l on t.lead_id=l.id ${ownedLeadLinks}
 left join clients cl on t.client_id=cl.id left join accounts a on a.id=t.account_id
 left join account_contacts tc on tc.id=t.contact_id left join accounts ca on ca.id=tc.account_id
 left join deals d on d.id=t.deal_id left join accounts da on da.id=d.account_id
 left join projects pr on pr.id=t.project_id left join accounts pa on pa.id=pr.account_id
 left join accounts cla on cla.id=cl.account_id`;

export const taskRelationshipScope = `
 (t.lead_id is null or (l.assigned_to=$1 and ${leadScope}))
 and (t.client_id is null or (cl.account_owner=$1 and (cl.account_id is null or cla.account_owner=$1)))
 and (t.account_id is null or a.account_owner=$1) and (t.contact_id is null or ca.account_owner=$1)
 and (t.deal_id is null or coalesce(da.account_owner,d.owner)=$1) and (t.project_id is null or coalesce(pa.account_owner,pr.owner)=$1)`;

export function allowedTask(ctx: RequestAuthorization, r: TaskRelationships, id: string) {
  return (
    visible(ctx, "task", id) &&
    (!r.lead_id || allowedLead(ctx, r, r.lead_id)) &&
    (!r.client_id || visible(ctx, "client", r.client_id)) &&
    (!r.account_id || visible(ctx, "account", r.account_id)) &&
    r.accounts.every((account) => !account || visible(ctx, "account", account)) &&
    (!r.contact_id || visible(ctx, "account_contact", r.contact_id)) &&
    (!r.deal_id || visible(ctx, "deal", r.deal_id)) &&
    (!r.project_id || visible(ctx, "project", r.project_id))
  );
}
