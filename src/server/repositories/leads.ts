import { buildFilters, buildUpdate } from "@/server/db/query-builders";
import { query, queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { createClient } from "@/server/repositories/clients";
import { createClientContact } from "@/server/repositories/client-contacts";
import { createEngagement } from "@/server/repositories/engagements";
import type { ActivityLog, Engagement, Lead, LeadStatus, Quote } from "@/lib/types";
import {
  normalizePagination,
  parseCount,
  type PaginatedResult,
  type PaginationInput,
} from "@/server/repositories/pagination";

export type LeadFilters = {
  status?: string;
  source?: string;
  assigned_to?: string;
  contact_id?: string;
  account_id?: string;
  source_campaign_id?: string;
};

export type LeadPageFilters = LeadFilters & PaginationInput;

type CreateLeadInput = Pick<Lead, "company_name" | "source"> &
  Partial<
    Pick<
      Lead,
      | "contact_name"
      | "contact_email"
      | "contact_phone"
      | "assigned_to"
      | "contact_id"
      | "account_id"
      | "source_campaign_id"
      | "campaign_member_id"
      | "enquiry_text"
    >
  >;

type UpdateLeadInput = Partial<
  Pick<
    Lead,
    | "status"
    | "assigned_to"
    | "lead_score"
    | "qualification_data"
    | "contact_id"
    | "account_id"
    | "source_campaign_id"
    | "campaign_member_id"
  >
>;

const leadUpdateColumns: Array<keyof UpdateLeadInput & string> = [
  "status",
  "assigned_to",
  "lead_score",
  "qualification_data",
  "contact_id",
  "account_id",
  "source_campaign_id",
  "campaign_member_id",
];

export async function listLeads(filters: LeadFilters = {}) {
  const where = buildFilters([
    ["status", filters.status],
    ["source", filters.source],
    ["assigned_to", filters.assigned_to],
    ["contact_id", filters.contact_id],
    ["account_id", filters.account_id],
    ["source_campaign_id", filters.source_campaign_id],
  ]);

  return query<Lead>(
    `
      select *
      from leads
      ${where.sql}
      order by created_at desc
    `,
    where.values,
  );
}

export async function listLeadsPage(
  filters: LeadPageFilters = {},
): Promise<PaginatedResult<Lead & { owner_display_name: string | null }>> {
  const where = buildFilters([
    ["l.status", filters.status],
    ["l.source", filters.source],
    ["l.assigned_to", filters.assigned_to],
    ["l.contact_id", filters.contact_id],
    ["l.account_id", filters.account_id],
    ["l.source_campaign_id", filters.source_campaign_id],
  ]);
  const { page, limit, offset } = normalizePagination(filters);

  const [items, count] = await Promise.all([
    query<Lead & { owner_display_name: string | null }>(
      `
        select l.*, nullif(trim(p.name), '') as owner_display_name
        from leads l
        left join profiles p on p.id = l.assigned_to
        ${where.sql}
        order by l.created_at desc, l.id desc
        limit $${where.values.length + 1} offset $${where.values.length + 2}
      `,
      [...where.values, limit, offset],
    ),
    queryOne<{ total: number | string }>(
      `
        select count(*) as total
        from leads l
        ${where.sql}
      `,
      where.values,
    ),
  ]);

  return { items, total: parseCount(count), page, limit };
}

export async function getLeadWithActivity(id: string) {
  const [lead, activityLogs] = await Promise.all([
    queryOne<Lead>("select * from leads where id = $1", [id]),
    query<ActivityLog>(
      `
        select *
        from activity_logs
        where object_type = 'lead'
          and object_id = $1
        order by created_at desc
        limit 20
      `,
      [id],
    ),
  ]);

  if (!lead) throw new Error("Lead not found");
  return { lead, activityLogs };
}

export type LeadQuoteSummary = Pick<
  Quote,
  "id" | "number" | "status" | "total_value" | "currency" | "valid_until" | "created_at"
> & { lineItemCount: number };

type LeadQuoteSummaryRow = Omit<LeadQuoteSummary, "lineItemCount"> & {
  line_item_count: number | string;
};

export async function getLeadWorkspaceData(id: string) {
  const activityLimit = 20;
  const quoteLimit = 25;
  const [lead, activityLogs, quoteRows] = await Promise.all([
    queryOne<Lead & { owner_display_name: string | null }>(
      `
        select l.id, l.contact_id, l.account_id, l.source_campaign_id, l.campaign_member_id,
               l.company_name, l.contact_name, l.contact_email, l.contact_phone, l.source, l.status,
               l.assigned_to, l.lead_score, l.qualification_data, l.enquiry_text, l.created_at, l.updated_at,
               nullif(trim(p.name), '') as owner_display_name
        from leads l
        left join profiles p on p.id = l.assigned_to
        where l.id = $1
      `,
      [id],
    ),
    query<ActivityLog>(
      `
        select id, actor_type, actor_id, actor_name, action, object_type, object_id,
               diff_data, created_at
        from activity_logs
        where object_type = 'lead'
          and object_id = $1
        order by created_at desc, id desc
        limit $2
      `,
      [id, activityLimit],
    ),
    query<LeadQuoteSummaryRow>(
      `
        select q.id, q.number, q.status, q.total_value, q.currency, q.valid_until, q.created_at,
               (select count(*) from quote_line_items qli where qli.quote_id = q.id) as line_item_count
        from quotes q
        where lead_id = $1
        order by created_at desc, id desc
        limit $2
      `,
      [id, quoteLimit],
    ),
  ]);

  if (!lead) throw new Error("Lead not found");
  const quotes = quoteRows.map(({ line_item_count, ...quote }) => ({
    ...quote,
    lineItemCount: Number(line_item_count),
  }));
  return { lead, activityLogs, quotes };
}

export async function assertLeadExists(id: string, db?: Queryable) {
  const lead = await queryOne<Pick<Lead, "id">>("select id from leads where id = $1", [id], db);

  if (!lead) throw new Error("Lead not found");
}

export async function createLead(input: CreateLeadInput, db?: Queryable) {
  const lead = await queryOne<Lead>(
    `
      insert into leads
        (company_name, source, enquiry_text, contact_name, contact_email, contact_phone, assigned_to, contact_id, account_id, source_campaign_id, campaign_member_id)
      values
        ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      returning *
    `,
    [
      input.company_name,
      input.source,
      input.enquiry_text ?? null,
      input.contact_name ?? null,
      input.contact_email ?? null,
      input.contact_phone ?? null,
      input.assigned_to ?? null,
      input.contact_id ?? null,
      input.account_id ?? null,
      input.source_campaign_id ?? null,
      input.campaign_member_id ?? null,
    ],
    db,
  );

  if (!lead) throw new Error("Failed to create lead");
  return lead;
}

export async function updateLead(id: string, updates: UpdateLeadInput, db?: Queryable) {
  const normalizedUpdates = {
    ...updates,
    qualification_data:
      updates.qualification_data === undefined
        ? undefined
        : JSON.stringify(updates.qualification_data),
  };
  const update = buildUpdate(normalizedUpdates, leadUpdateColumns, 1);

  const lead = await queryOne<Lead>(
    `
      update leads
      set ${update.sql}
      where id = $${update.nextIndex}
      returning *
    `,
    [...update.values, id],
    db,
  );

  if (!lead) throw new Error("Lead not found");
  return lead;
}

export async function moveLeadStage(input: {
  id: string;
  status: LeadStatus;
  actorId: string;
  reason?: string;
}) {
  return transaction(async (client) => {
    const leadResult = await client.query<Lead>(
      "update leads set status = $1 where id = $2 returning *",
      [input.status, input.id],
    );
    const lead = leadResult.rows[0];
    if (!lead) throw new Error("Lead not found");

    await client.query(
      `
        insert into activity_logs
          (actor_type, actor_id, action, object_type, object_id, diff_data)
        values
          ('user', $1, $2, 'lead', $3, $4::jsonb)
      `,
      [
        input.actorId,
        `moved lead to ${input.status.replace(/_/g, " ")}`,
        input.id,
        JSON.stringify({ status: input.status, reason: input.reason ?? null }),
      ],
    );

    return lead;
  });
}

export async function convertWonLeadToEngagement(input: {
  leadId: string;
  actorId: string;
  productId: string;
  value?: number;
  billingPeriod: Engagement["billing_period"];
  startDate?: string;
  renewalDate?: string;
  quoteId?: string;
}) {
  return transaction(async (client) => {
    const leadResult = await client.query<Lead>("select * from leads where id = $1", [
      input.leadId,
    ]);
    const lead = leadResult.rows[0];
    if (!lead) throw new Error("Lead not found");

    const normalizedCompanyName = lead.company_name.trim();

    // The existing-client check below is check-then-insert: two concurrent conversions (or a
    // conversion and a CSV import) for the same company name could both miss and each insert a
    // client. A transaction-scoped advisory lock keyed by the normalised name serialises only
    // writers touching that company; `pg_advisory_xact_lock` releases at commit/rollback.
    await client.query("select pg_advisory_xact_lock(hashtextextended(lower(trim($1)), 0))", [
      normalizedCompanyName,
    ]);

    const existingClientResult = await client.query<{ id: string }>(
      "select id from clients where lower(trim(company_name)) = lower(trim($1)) limit 1",
      [normalizedCompanyName],
    );
    let clientId = existingClientResult.rows[0]?.id ?? null;

    if (!clientId) {
      const newClient = await createClient({ company_name: normalizedCompanyName }, client);
      clientId = newClient.id;
    }

    if (lead.contact_name || lead.contact_email) {
      // A lead without an email used to be compared with `email = ''`, which never matches a
      // stored NULL and duplicated the contact on every conversion. Match `email is null` when
      // the lead has no email and `lower(email) = lower($2)` when it does, so the dedupe is
      // NULL-safe and case-insensitive.
      const existingContact = await client.query<{ id: string }>(
        `
          select id
          from client_contacts
          where client_id = $1
            and case
                  when $2::text is null then email is null
                  else lower(email) = lower($2)
                end
        `,
        [clientId, lead.contact_email ?? null],
      );
      if (existingContact.rows.length === 0) {
        await createClientContact(
          {
            client_id: clientId,
            name: lead.contact_name ?? "Unnamed",
            email: lead.contact_email ?? undefined,
          },
          client,
        );
      }
    }

    const engagement = await createEngagement(
      {
        client_id: clientId,
        product_id: input.productId,
        value: input.value,
        billing_period: input.billingPeriod,
        start_date: input.startDate,
        renewal_date: input.renewalDate,
        lead_id: input.leadId,
        quote_id: input.quoteId,
      },
      client,
    );

    await client.query(
      `
        insert into activity_logs
          (actor_type, actor_id, action, object_type, object_id, diff_data)
        values ('user', $1, 'converted won lead to engagement', 'engagement', $2, $3::jsonb)
      `,
      [
        input.actorId,
        engagement.id,
        JSON.stringify({ lead_id: input.leadId, client_id: clientId }),
      ],
    );

    return { clientId, engagementId: engagement.id };
  });
}
