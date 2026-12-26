import { query, transaction } from "@/server/db/neon.server";
import {
  callbackEndpointJoins,
  callbackHeld,
  callbackNotHeld,
  lockContactHolds,
} from "@/server/commands/callback-holds.server";
import { createTask } from "@/server/repositories/tasks";
import { loadProfileAuthorizations } from "@/server/auth/authorization.server";
import { evaluateAuthorization } from "@/lib/admin/policy";
import { OperationError } from "@/lib/operations/errors";
import { DateOnlySchema } from "@/lib/operations/input-schemas";
import { salesCallLogEnabled } from "@/lib/sales-call-log";
import { leadConfig } from "@/server/mcp/lead-draft-access.server";
import { eligibleLeadIds } from "@/server/native-ops/briefing-access.server";
import type { CampaignMember } from "@/lib/types";

type CampaignFollowUpMember = Pick<
  CampaignMember,
  | "id"
  | "campaign_id"
  | "account_id"
  | "contact_id"
  | "raw_company_name"
  | "raw_contact_name"
  | "raw_email"
  | "interests"
  | "notes"
  | "follow_up_owner"
>;

export type CreateCampaignFollowUpTasksInput = {
  campaignId: string;
  actorId: string;
  dueDate?: string;
};

export type CreateCampaignFollowUpTasksResult = {
  createdTasks: number;
  skippedMembers: number;
};

function attendeeLabel(member: CampaignFollowUpMember) {
  return (
    member.raw_contact_name?.trim() ||
    member.raw_email?.trim() ||
    member.raw_company_name?.trim() ||
    "event attendee"
  );
}

function buildTaskDescription(member: CampaignFollowUpMember) {
  const parts = [
    member.raw_company_name?.trim() ? `Company: ${member.raw_company_name.trim()}` : null,
    member.raw_email?.trim() ? `Email: ${member.raw_email.trim()}` : null,
    member.interests && member.interests.length > 0
      ? `Interests: ${member.interests.join(", ")}`
      : null,
    member.notes?.trim() ? `Notes: ${member.notes.trim()}` : null,
    `Campaign member: ${member.id}`,
  ].filter(Boolean);

  return parts.join("\n");
}

export async function createCampaignFollowUpTasks(
  input: CreateCampaignFollowUpTasksInput,
): Promise<CreateCampaignFollowUpTasksResult> {
  return transaction(async (db) => {
    await lockContactHolds(db);
    if (salesCallLogEnabled()) {
      const due = DateOnlySchema.safeParse(input.dueDate);
      if (!due.success) throw new OperationError("INVALID_INPUT", "Choose a follow-up due date.");
      const pilotOwner = leadConfig()?.owner;
      if (!pilotOwner) throw new OperationError("FORBIDDEN", "Sales handoff is unavailable.");
      const eligible = await query<{
        id: string;
        account_id: string;
        contact_id: string;
        owner: string;
        lead_ids: string[];
        today: string;
      }>(
        `select m.id,m.account_id,m.contact_id,p.id owner,
          array(select l.id from leads l where l.campaign_member_id=m.id and l.status not in ('won','lost')) lead_ids,
          (clock_timestamp() at time zone coalesce(zone.name,'Asia/Singapore'))::date::text today
         from campaign_members m
         join campaigns c on c.id=m.campaign_id and c.status<>'archived'
         join profiles p on p.id=coalesce(m.follow_up_owner,$2)
           and p.id=$3 and p.status='active' and p.role='sales'
         left join pg_timezone_names zone on zone.name=p.timezone
         join account_contacts matched on matched.id=m.contact_id and matched.active
           and matched.account_id=m.account_id
         join accounts a on a.id=m.account_id and a.account_owner=p.id
         ${callbackEndpointJoins(true)}
         where m.campaign_id=$1 and m.follow_up_status='not_started'
           and not (${callbackHeld})
           and not exists(select 1 from campaign_participation cp where cp.member_id=m.id)
           and not exists(select 1 from campaign_sales_task_links sl where sl.member_id=m.id)
           and not exists(select 1 from campaign_members twin where twin.campaign_id=m.campaign_id
             and twin.id<>m.id and twin.contact_id=m.contact_id)
         order by m.id for update of m for share of c,p,a,matched`,
        [input.campaignId, input.actorId, pilotOwner],
        db,
      );
      const authorizations = await loadProfileAuthorizations(
        db,
        eligible.map(({ owner }) => owner),
      );
      let createdTasks = 0;
      let skippedMembers = 0;
      for (const member of eligible) {
        const ctx = authorizations.get(member.owner);
        const permits = (
          capability: "accounts.view" | "contacts.view" | "tasks.view" | "campaigns.view",
          resourceType?: string,
          resourceId?: string,
        ) =>
          !!ctx &&
          evaluateAuthorization({
            ...ctx,
            capability,
            target: { resourceType, resourceId, ownerProfileId: member.owner },
          }).allowed;
        if (
          due.data < member.today ||
          member.lead_ids.length > 1 ||
          !permits("accounts.view", "account", member.account_id) ||
          !permits("contacts.view", "account_contact", member.contact_id) ||
          !permits("campaigns.view", "campaign", input.campaignId) ||
          !permits("campaigns.view", "campaign_member", member.id) ||
          !permits("tasks.view")
        ) {
          skippedMembers++;
          continue;
        }
        const [leadId] = member.lead_ids;
        if (
          leadId &&
          (!ctx ||
            !(await eligibleLeadIds(ctx, db, [leadId])).has(leadId) ||
            !(
              await query<{ id: string }>(
                `select id from leads where id=$1 and assigned_to=$2 and campaign_member_id=$3
               and account_id=$4 and contact_id=$5 and status not in ('won','lost') for share`,
                [leadId, member.owner, member.id, member.account_id, member.contact_id],
                db,
              )
            ).length)
        ) {
          skippedMembers++;
          continue;
        }
        const task = await createTask(
          {
            title: "Follow up with event attendee",
            description: "Internal Sales handoff from the campaign.",
            assigned_to: member.owner,
            ...(leadId && { lead_id: leadId }),
            account_id: member.account_id,
            contact_id: member.contact_id,
            due_date: due.data,
          },
          db,
        );
        await db.query("insert into campaign_sales_task_links(member_id,task_id) values($1,$2)", [
          member.id,
          task.id,
        ]);
        await db.query(
          "update campaign_members set follow_up_status='task_created',follow_up_owner=$2 where id=$1",
          [member.id, member.owner],
        );
        createdTasks++;
      }
      return { createdTasks, skippedMembers };
    }
    const members = await query<CampaignFollowUpMember>(
      `
        select id, campaign_id, account_id, contact_id, raw_company_name, raw_contact_name,
               raw_email, interests, notes, follow_up_owner
        from campaign_members
        where campaign_id = $1
          and follow_up_status = 'not_started'
          and not exists (select 1 from campaign_participation p where p.member_id=campaign_members.id)
          and ${callbackNotHeld(
            "campaign_members.id",
            "coalesce((select c.email from account_contacts c where c.id=campaign_members.contact_id),raw_email)",
            "coalesce((select c.whatsapp from account_contacts c where c.id=campaign_members.contact_id),raw_phone)",
          )}
        order by created_at asc
        for update
      `,
      [input.campaignId],
      db,
    );

    let createdTasks = 0;
    let skippedMembers = 0;

    for (const member of members) {
      const owner = member.follow_up_owner ?? input.actorId;
      const task = await createTask(
        {
          title: `Follow up event attendee: ${attendeeLabel(member)}`,
          description: buildTaskDescription(member),
          assigned_to: owner,
          contact_id: member.contact_id,
          account_id: member.account_id,
          priority: "medium",
        },
        db,
      );

      if (!task) {
        skippedMembers += 1;
        continue;
      }

      await query(
        `
          update campaign_members
          set follow_up_status = 'task_created',
              follow_up_owner = coalesce(follow_up_owner, $2)
          where id = $1
            and follow_up_status = 'not_started'
        `,
        [member.id, owner],
        db,
      );
      createdTasks += 1;
    }

    return { createdTasks, skippedMembers };
  });
}
