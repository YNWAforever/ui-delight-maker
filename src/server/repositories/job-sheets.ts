import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { buildVisibilityScope } from "@/server/auth/visibility-scope.server";
import { buildDefaultPortionsFromLineItems, canAcceptJobSheet } from "@/lib/quote-to-cash";
import type { NewJobSheetPortion } from "@/lib/quote-to-cash";
import { escapeLikePattern } from "@/lib/sql-like";
import type { JobSheet, JobSheetPortion, JsonValue, QuoteLineItemRecord } from "@/lib/types";
import { query, queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import {
  normalizePagination,
  parseCount,
  type PaginatedResult,
  type PaginationInput,
} from "@/server/repositories/pagination";

export type JobSheetFilters = {
  status?: string;
  client_id?: string;
  account_id?: string;
  company?: string;
  quoteNumber?: string;
  accountingOwner?: string;
  po?: string;
  createdFrom?: string;
  createdTo?: string;
};

export type JobSheetPageFilters = JobSheetFilters & PaginationInput;

export type CreateJobSheetFromAcceptedQuoteInput = {
  quote_id: string;
  accepted_quote_version_id: string;
  account_id?: string | null;
  client_id?: string | null;
  contact_id?: string | null;
  sales_owner?: string | null;
  total_amount: number;
  currency: string;
  created_by?: string | null;
};

export type AcceptJobSheetInput = {
  accepted_by: string;
};

export type UpdateJobSheetHeaderInput = {
  accountingOwner: string;
  jobNumber?: string | null;
  poNumber: string | null;
  noPoReason: string | null;
  clientOrder: string | null;
  billingInstructions: string | null;
  acceptedScopeSummary?: string | null;
};

export type JobSheetDetail = {
  jobSheet: JobSheet;
  portions: JobSheetPortion[];
};

function getJobSheetOrThrow(row: JobSheet | null): JobSheet {
  if (!row) {
    throw new Error("Job sheet not found");
  }

  return row;
}

function readQuoteVersionLineItems(snapshot: JsonValue): QuoteLineItemRecord[] {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return [];
  }

  const { line_items } = snapshot as { line_items?: JsonValue };
  return Array.isArray(line_items) ? (line_items as unknown as QuoteLineItemRecord[]) : [];
}

export async function listJobSheetPortions(
  jobSheetId: string,
  db?: Queryable,
): Promise<JobSheetPortion[]> {
  return query<JobSheetPortion>(
    `
      select id, job_sheet_id, name, source_quote_line_item_ids, description,
             amount, currency, target_invoice_date::text as target_invoice_date, billing_type, status,
             xero_invoice_number, xero_invoice_reference, xero_invoice_date,
             xero_confirmed_at, xero_confirmed_by, xero_corrected_at,
             xero_corrected_by, xero_correction_reason,
             xero_notes, internal_note, sort_order, row_version, created_at, updated_at
      from job_sheet_portions
      where job_sheet_id = $1
      order by sort_order, created_at, id
    `,
    [jobSheetId],
    db,
  );
}

async function getJobSheetById(id: string, db?: Queryable): Promise<JobSheet> {
  return getJobSheetByIdWithOptions(id, db);
}

async function getJobSheetByIdWithOptions(
  id: string,
  db?: Queryable,
  options: { forUpdate?: boolean } = {},
): Promise<JobSheet> {
  return getJobSheetOrThrow(
    await queryOne<JobSheet>(
      `select * from job_sheets where id = $1${options.forUpdate ? " for update" : ""}`,
      [id],
      db,
    ),
  );
}

async function createDefaultPortionsFromAcceptedVersion(
  jobSheet: JobSheet,
  acceptedQuoteVersionId: string,
  db: Queryable,
): Promise<void> {
  const quoteVersion = await queryOne<{ id: string; snapshot: JsonValue }>(
    "select id, snapshot from quote_versions where id = $1",
    [acceptedQuoteVersionId],
    db,
  );

  if (!quoteVersion) {
    throw new Error("Quote version not found");
  }

  const defaultPortions = buildDefaultPortionsFromLineItems(
    readQuoteVersionLineItems(quoteVersion.snapshot),
    jobSheet.currency,
  );

  if (defaultPortions.length === 0) {
    return;
  }

  await replaceJobSheetPortions(jobSheet.id, defaultPortions, db);
}

export type JobSheetListItem = Pick<
  JobSheet,
  | "id"
  | "number"
  | "job_number"
  | "quote_id"
  | "status"
  | "locked_at"
  | "po_number"
  | "client_order_number"
  | "created_at"
  | "total_amount"
  | "currency"
> & {
  has_xero_customer_reference: boolean;
  quote_number: string | null;
  company_name: string | null;
  accounting_owner: string | null;
};

const JOB_SHEET_LIST_COLUMNS =
  "js.id, js.number, js.job_number, js.quote_id, js.status, js.locked_at, js.po_number, js.client_order_number, js.created_at, js.total_amount, js.currency, js.accounting_owner, q.number as quote_number, coalesce(c.company_name,a.name,l.company_name) as company_name, (js.xero_customer_reference is not null) as has_xero_customer_reference";
const JOB_SHEET_LIST_FROM =
  "from job_sheets js left join quotes q on q.id=js.quote_id left join leads l on l.id=q.lead_id left join clients c on c.id=js.client_id left join accounts a on a.id=js.account_id";

function visibleJobSheetWhere(filters: JobSheetFilters, context: RequestAuthorization) {
  const values: unknown[] = [];
  const conditions: string[] = [];
  const add = (sql: string, value: unknown) => {
    values.push(value);
    conditions.push(sql.replace("?", "$" + values.length));
  };
  if (filters.status) add("js.status=?", filters.status);
  if (filters.client_id) add("js.client_id=?", filters.client_id);
  if (filters.account_id) add("js.account_id=?", filters.account_id);
  if (filters.company?.trim())
    add(
      "coalesce(c.company_name,a.name,l.company_name) ilike ?",
      "%" + escapeLikePattern(filters.company) + "%",
    );
  if (filters.quoteNumber?.trim())
    add("q.number ilike ?", "%" + escapeLikePattern(filters.quoteNumber) + "%");
  if (filters.accountingOwner) add("js.accounting_owner=?", filters.accountingOwner);
  if (filters.po?.trim()) add("js.po_number ilike ?", "%" + escapeLikePattern(filters.po) + "%");
  if (filters.createdFrom)
    add("(js.created_at at time zone 'Asia/Hong_Kong')::date>=?::date", filters.createdFrom);
  if (filters.createdTo)
    add("(js.created_at at time zone 'Asia/Hong_Kong')::date<=?::date", filters.createdTo);
  const scope = buildVisibilityScope(context, "job_sheet", "js");
  conditions.push(
    scope.sql.replace(/\$(\d+)/g, (_, index: string) => "$" + (Number(index) + values.length)),
  );
  return { sql: "where " + conditions.join(" and "), values: [...values, ...scope.values] };
}

export async function listJobSheets(
  filters: JobSheetFilters = {},
  context: RequestAuthorization,
): Promise<JobSheetListItem[]> {
  const where = visibleJobSheetWhere(filters, context);
  return query<JobSheetListItem>(
    `select ${JOB_SHEET_LIST_COLUMNS}
     ${JOB_SHEET_LIST_FROM}
     ${where.sql}
     order by js.created_at desc, js.id desc`,
    where.values,
  );
}

export async function listJobSheetsPage(
  filters: JobSheetPageFilters = {},
  context: RequestAuthorization,
): Promise<PaginatedResult<JobSheetListItem>> {
  const where = visibleJobSheetWhere(filters, context);
  const { page, limit, offset } = normalizePagination(filters);
  const [items, count] = await Promise.all([
    query<JobSheetListItem>(
      `select ${JOB_SHEET_LIST_COLUMNS}
       ${JOB_SHEET_LIST_FROM}
       ${where.sql}
       order by js.created_at desc, js.id desc
       limit $${where.values.length + 1} offset $${where.values.length + 2}`,
      [...where.values, limit, offset],
    ),
    queryOne<{ total: number | string }>(
      `select count(*) as total ${JOB_SHEET_LIST_FROM} ${where.sql}`,
      where.values,
    ),
  ]);
  return { items, total: parseCount(count), page, limit };
}
export async function getJobSheet(id: string): Promise<JobSheetDetail> {
  const jobSheet = await getJobSheetById(id);
  const portions = await listJobSheetPortions(id);

  return { jobSheet, portions };
}

export async function createJobSheetFromAcceptedQuote(
  input: CreateJobSheetFromAcceptedQuoteInput,
  db?: Queryable,
): Promise<JobSheet> {
  const work = async (client: Queryable) => {
    const jobSheet = await queryOne<JobSheet>(
      `
        insert into job_sheets
          (
            number,
            quote_id,
            accepted_quote_version_id,
            account_id,
            client_id,
            contact_id,
            sales_owner,
            status,
            total_amount,
            currency,
            created_by
          )
        values
          (
            'JS-' || to_char(now(), 'YYYY') || '-' || lpad(nextval('job_sheet_number_seq')::text, 4, '0'),
            $1,
            $2,
            $3,
            $4,
            $5,
            $6,
            'accounting_review',
            $7,
            $8,
            $9
          )
        on conflict (quote_id, accepted_quote_version_id)
        do update set updated_at = job_sheets.updated_at
        returning *
      `,
      [
        input.quote_id,
        input.accepted_quote_version_id,
        input.account_id ?? null,
        input.client_id ?? null,
        input.contact_id ?? null,
        input.sales_owner ?? null,
        input.total_amount,
        input.currency,
        input.created_by ?? null,
      ],
      client,
    );

    if (!jobSheet) {
      throw new Error("Failed to create job sheet");
    }

    const lockedJobSheet = await getJobSheetByIdWithOptions(jobSheet.id, client, {
      forUpdate: true,
    });
    const existingPortions = await listJobSheetPortions(lockedJobSheet.id, client);
    if (existingPortions.length === 0) {
      await createDefaultPortionsFromAcceptedVersion(
        lockedJobSheet,
        input.accepted_quote_version_id,
        client,
      );
    }

    return lockedJobSheet;
  };

  if (db) {
    return work(db);
  }

  return transaction(work);
}

export async function replaceJobSheetPortions(
  jobSheetId: string,
  portions: NewJobSheetPortion[],
  db?: Queryable,
  expectedVersion?: number,
): Promise<JobSheetPortion[]> {
  const work = async (client: Queryable) => {
    const jobSheet = await getJobSheetByIdWithOptions(jobSheetId, client, { forUpdate: true });

    if (jobSheet.status === "accepted" || jobSheet.locked_at) {
      throw new Error("Accepted job sheet commercial fields are immutable");
    }
    if (expectedVersion !== undefined && jobSheet.row_version !== expectedVersion) {
      throw new Error("Billing plan changed since it was opened");
    }

    const existing =
      (await query<JobSheetPortion>(
        `
          /* Stable updates replace the former delete from job_sheet_portions rewrite. */
          select id, job_sheet_id, name, source_quote_line_item_ids, description,
                 amount, currency, target_invoice_date, billing_type, status,
                 xero_invoice_number, xero_invoice_reference, xero_invoice_date,
                 xero_notes, internal_note, sort_order, created_at, updated_at
          from job_sheet_portions
          where job_sheet_id = $1
          order by sort_order, created_at
          for update
        `,
        [jobSheetId],
        client,
      )) ?? [];

    const existingById = new Map(existing.map((portion) => [portion.id, portion]));
    const usedIds = new Set<string>();
    const matched = portions.map((portion) => {
      if (!portion.id) return { portion, current: null };
      const current = existingById.get(portion.id);
      if (!current) {
        throw new Error("Billing portion ID does not belong to this job sheet");
      }
      if (usedIds.has(current.id)) {
        throw new Error("Billing portion ID is duplicated in the update");
      }
      usedIds.add(current.id);
      return { portion, current };
    });
    const removed = existing.filter((portion) => !usedIds.has(portion.id));
    const hasXeroData = (portion: JobSheetPortion) =>
      portion.status === "entered_in_xero" ||
      Boolean(
        portion.xero_invoice_number ||
        portion.xero_invoice_reference ||
        portion.xero_invoice_date ||
        portion.xero_notes,
      );
    if (removed.some(hasXeroData)) {
      throw new Error("Cannot remove or replace a billing portion after Xero details are saved");
    }

    const saved: JobSheetPortion[] = [];
    for (const { portion, current } of matched) {
      if (current) {
        const row = await queryOne<JobSheetPortion>(
          /*
           * Once a portion is entered in Xero its commercial terms are settled outside this
           * system, so they stop being editable here — the same rule the `removed.some(hasXeroData)`
           * guard above applies to deletion, and the same rule `status` already had. Previously
           * only `status` was protected, so an invoice raised in Xero for 40,000 could be quietly
           * re-labelled 4,000 in ClientOps and the two systems would disagree with nothing to
           * show for it. Name, description and sort order stay editable: they are presentation,
           * not money.
           */
          `
            update job_sheet_portions
            set name = $1,
                source_quote_line_item_ids = case
                  when status = 'entered_in_xero' then source_quote_line_item_ids
                  else $2::uuid[]
                end,
                description = $3,
                amount = case when status = 'entered_in_xero' then amount else $4 end,
                currency = case when status = 'entered_in_xero' then currency else $5 end,
                target_invoice_date = case
                  when status = 'entered_in_xero' then target_invoice_date
                  else $6
                end,
                billing_type = case
                  when status = 'entered_in_xero' then billing_type
                  else $7
                end,
                status = case when status = 'entered_in_xero' then status else $8 end,
                sort_order = $9
            where id = $10 and job_sheet_id = $11
            returning *
          `,
          [
            portion.name,
            portion.source_quote_line_item_ids,
            portion.description,
            portion.amount,
            portion.currency,
            portion.target_invoice_date ?? null,
            portion.billing_type,
            portion.status,
            portion.sort_order,
            current.id,
            jobSheetId,
          ],
          client,
        );
        if (!row) throw new Error("Job sheet portion not found during update");
        saved.push(row);
        continue;
      }

      const row = await queryOne<JobSheetPortion>(
        `
          insert into job_sheet_portions
            (job_sheet_id, name, source_quote_line_item_ids, description, amount, currency,
             target_invoice_date, billing_type, status, sort_order)
          values ($1, $2, $3::uuid[], $4, $5, $6, $7, $8, $9, $10)
          returning *
        `,
        [
          jobSheetId,
          portion.name,
          portion.source_quote_line_item_ids,
          portion.description,
          portion.amount,
          portion.currency,
          portion.target_invoice_date ?? null,
          portion.billing_type,
          portion.status,
          portion.sort_order,
        ],
        client,
      );
      if (!row) throw new Error("Failed to insert job sheet portion");
      saved.push(row);
    }

    if (removed.length > 0) {
      await query(
        "delete from job_sheet_portions where job_sheet_id = $1 and id = any($2::uuid[])",
        [jobSheetId, removed.map((portion) => portion.id)],
        client,
      );
    }

    await query("update job_sheets set updated_at = now() where id = $1", [jobSheetId], client);

    return saved;
  };

  if (db) return work(db);
  return transaction(work);
}
function trimmed(value: string | null | undefined, max: number): string | null {
  const clean = value?.trim() || null;
  if (clean && clean.length > max) throw new Error("Job Sheet header field is too long");
  return clean;
}

async function requireActiveAccountingOwner(id: string, db: Queryable): Promise<void> {
  const owner = await queryOne<{ id: string }>(
    "select id from profiles where id=$1 and status='active' and role in ('accounting','admin','super_admin') for share",
    [id],
    db,
  );
  if (!owner) throw new Error("An active accounting owner is required");
}

export async function updateJobSheetHeader(
  id: string,
  input: UpdateJobSheetHeaderInput,
  actorId: string,
  connection?: Queryable,
): Promise<JobSheet> {
  const work = async (db: Queryable) => {
    const current = await getJobSheetByIdWithOptions(id, db, { forUpdate: true });
    await requireActiveAccountingOwner(input.accountingOwner, db);
    const poNumber = trimmed(input.poNumber, 100);
    const noPoReason = poNumber ? null : trimmed(input.noPoReason, 500);
    const clientOrder = trimmed(input.clientOrder, 100);
    const billingInstructions = trimmed(input.billingInstructions, 2000);
    const acceptedScopeSummary =
      input.acceptedScopeSummary === undefined
        ? current.accepted_scope_summary
        : trimmed(input.acceptedScopeSummary, 2000);
    const changes = {
      accounting_owner: input.accountingOwner,
      job_number:
        input.jobNumber === undefined
          ? (current.job_number ?? null)
          : trimmed(input.jobNumber, 100),
      po_number: poNumber,
      no_po_reason: noPoReason,
      client_order_number: clientOrder,
      special_billing_instructions: billingInstructions,
      accepted_scope_summary: acceptedScopeSummary,
    };
    const changedFields = Object.entries(changes)
      .filter(([key, value]) => (current[key as keyof JobSheet] ?? null) !== value)
      .map(([key]) => key);
    if (!changedFields.length) return current;
    if (
      (current.status === "accepted" || current.locked_at) &&
      changedFields.some((field) =>
        [
          "job_number",
          "po_number",
          "no_po_reason",
          "client_order_number",
          "accepted_scope_summary",
        ].includes(field),
      )
    ) {
      throw new Error("Accepted Job Sheet commercial handoff fields are locked");
    }
    const updated = await queryOne<JobSheet>(
      `update job_sheets set accounting_owner=$2,po_number=$3,no_po_reason=$4,
       client_order_number=$5,special_billing_instructions=$6,accepted_scope_summary=$7,job_number=$8,
       updated_at=now() where id=$1 returning *`,
      [
        id,
        changes.accounting_owner,
        changes.po_number,
        changes.no_po_reason,
        changes.client_order_number,
        changes.special_billing_instructions,
        changes.accepted_scope_summary,
        changes.job_number,
      ],
      db,
    );
    await queryOne(
      `insert into job_sheet_activity(job_sheet_id,actor_id,action,diff_data)
       values($1,$2,'header_updated',$3::jsonb) returning id`,
      [id, actorId, JSON.stringify({ changed_fields: changedFields })],
      db,
    );
    return getJobSheetOrThrow(updated);
  };
  return connection ? work(connection) : transaction(work);
}

const acceptedSnapshotMatches = `coalesce(
  q.status='accepted' and q.accepted_version_id=js.accepted_quote_version_id
  and qv.id=js.accepted_quote_version_id and qv.quote_id=q.id and qv.reason='accepted'
  and qv.snapshot->>'id'=q.id::text and qv.snapshot->>'number'=q.number
  and qv.snapshot->>'issued_version_id'=q.issued_version_id::text
  and qv.snapshot->>'accepted_by'=q.accepted_by and q.accepted_at is not null
  and jsonb_typeof(qv.snapshot#>'{acceptance_evidence,reference}')='string'
  and nullif(btrim(qv.snapshot#>>'{acceptance_evidence,reference}'),'') is not null
  and qv.snapshot->'total_value'=to_jsonb(js.total_amount) and js.total_amount=q.total_value
  and qv.snapshot->>'currency'=js.currency and js.currency=q.currency
  and qv.snapshot->'line_items'=q.line_items
  and (qv.snapshot->>'lead_id') is not distinct from q.lead_id::text
  and (qv.snapshot->>'client_id') is not distinct from js.client_id::text
  and (qv.snapshot->>'account_id') is not distinct from js.account_id::text
  and (qv.snapshot->>'contact_id') is not distinct from js.contact_id::text
  and js.client_id is not distinct from q.client_id
  and js.account_id is not distinct from q.account_id
  and js.contact_id is not distinct from q.contact_id, false)`;

export async function acceptJobSheet(
  id: string,
  input: AcceptJobSheetInput,
  connection?: Queryable,
): Promise<JobSheet> {
  const work = async (client: Queryable) => {
    const jobSheet = await getJobSheetByIdWithOptions(id, client, { forUpdate: true });

    if (jobSheet.status !== "accounting_review" || jobSheet.locked_at) {
      throw new Error("Job sheet is already accepted or locked");
    }

    if (!jobSheet.accounting_owner) {
      throw new Error("An active accounting owner is required before acceptance");
    }
    await requireActiveAccountingOwner(jobSheet.accounting_owner, client);

    const version = await queryOne<{ matches: boolean }>(
      `select ${acceptedSnapshotMatches} as matches
       from quote_versions qv join quotes q on q.id=qv.quote_id
       join job_sheets js on js.quote_id=q.id and js.accepted_quote_version_id=qv.id
       where js.id=$1 for share of q`,
      [id],
      client,
    );
    if (!version?.matches) {
      throw new Error("Accepted quote snapshot needs reconciliation");
    }
    if (!jobSheet.special_billing_instructions?.trim()) {
      throw new Error("Confirm the billing instructions before acceptance.");
    }

    const portions = await listJobSheetPortions(id, client);
    const acceptance = canAcceptJobSheet({
      totalAmount: jobSheet.total_amount,
      portions,
      requirePoNumber: false,
      requirePoOrReason: true,
      poNumber: jobSheet.po_number,
      noPoReason: jobSheet.no_po_reason,
      clientOrderNumber: jobSheet.client_order_number,
      currency: jobSheet.currency,
    });

    if (!acceptance.ok) {
      throw new Error(acceptance.reasons.join(" "));
    }

    const acceptedJobSheet = await queryOne<JobSheet>(
      `
        update job_sheets
        set status = 'accepted',
            accepted_by = $1,
            accepted_at = now(),
            locked_at = now()
        where id = $2
          and status = 'accounting_review'
          and locked_at is null
        returning *
      `,
      [input.accepted_by, id],
      client,
    );

    if (!acceptedJobSheet) {
      throw new Error("Job sheet not found or already accepted");
    }

    return acceptedJobSheet;
  };
  return connection ? work(connection) : transaction(work);
}

type JobSheetOperationsRow = JobSheet & {
  owner_active: boolean;
  snapshot_matches: boolean;
  quote_number: string | null;
  quote_status: string | null;
  accepted_version_number: number | null;
  client_company_name: string | null;
  company_name: string | null;
  sales_owner_name: string | null;
  accounting_owner_name: string | null;
};

export type JobSheetOperationsRead = JobSheetDetail & {
  accountingOwnerActive: boolean;
  acceptedSnapshotMatches: boolean;
  quote: {
    id: string;
    number: string | null;
    status: string | null;
    versionNumber: number | null;
  } | null;
  client: { id: string; company_name: string } | null;
  companyName: string | null;
  salesOwnerName: string | null;
  accountingOwnerName: string | null;
};

export async function getJobSheetOperationsRead(id: string): Promise<JobSheetOperationsRead> {
  const row = await queryOne<JobSheetOperationsRow>(
    `
      select js.id, js.number, js.job_number, js.quote_id, js.accepted_quote_version_id,
             js.account_id, js.client_id, js.contact_id, js.sales_owner,
             js.accounting_owner, js.status, js.accepted_scope_summary,
             js.po_number, js.no_po_reason, js.row_version, js.client_order_number, js.xero_customer_reference,
             js.accounting_notes, js.special_billing_instructions,
             js.total_amount, js.currency, js.accepted_at, js.accepted_by,
             js.locked_at, js.created_by, js.created_at, js.updated_at,
             q.number as quote_number, q.status as quote_status,
             coalesce(ap.status='active' and ap.role in ('accounting','admin','super_admin'), false) as owner_active,
             ${acceptedSnapshotMatches} as snapshot_matches,
             qv.version_number as accepted_version_number,
             c.company_name as client_company_name,
             coalesce(c.company_name,a.name,l.company_name) as company_name,
             sp.name as sales_owner_name,ap.name as accounting_owner_name
      from job_sheets js
      left join quotes q on q.id = js.quote_id
      left join quote_versions qv on qv.id = js.accepted_quote_version_id
      left join clients c on c.id = js.client_id
      left join accounts a on a.id = js.account_id
      left join leads l on l.id = q.lead_id
      left join profiles sp on sp.id = js.sales_owner
      left join profiles ap on ap.id = js.accounting_owner
      where js.id = $1
    `,
    [id],
  );
  if (!row) throw new Error("Job sheet not found");

  const {
    owner_active,
    snapshot_matches,
    quote_number,
    quote_status,
    accepted_version_number,
    client_company_name,
    company_name,
    sales_owner_name,
    accounting_owner_name,
    ...jobSheet
  } = row;
  const portions = await listJobSheetPortions(id);

  return {
    jobSheet,
    portions,
    accountingOwnerActive: owner_active,
    acceptedSnapshotMatches: snapshot_matches,
    companyName: company_name,
    salesOwnerName: sales_owner_name,
    accountingOwnerName: accounting_owner_name,
    quote: jobSheet.quote_id
      ? {
          id: jobSheet.quote_id,
          number: quote_number ?? null,
          status: quote_status ?? null,
          versionNumber: accepted_version_number ?? null,
        }
      : null,
    client:
      jobSheet.client_id && client_company_name
        ? { id: jobSheet.client_id, company_name: client_company_name }
        : null,
  };
}
