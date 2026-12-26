import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient, types as pgTypes } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/server/db/neon.server";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import type { AppSession } from "@/lib/auth/neon-auth.server";

const holder = vi.hoisted(() => ({
  pool: null as Pool | null,
  client: null as PoolClient | null,
  session: null as AppSession | null,
}));
// Session and transport seams only; policy, ownership and SQL remain real.
vi.mock("@/lib/auth/neon-auth.server", () => ({
  requireNeonAuthSession: async () => {
    if (!holder.session) throw new Error("No test session");
    return holder.session;
  },
}));
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const chain = { validator: () => chain, handler: (fn: unknown) => fn };
    return chain;
  },
}));
vi.mock("@/server/db/neon.server", () => ({
  query: async <T>(sql: string, values: readonly unknown[] = [], db?: Queryable): Promise<T[]> =>
    (await (db ?? holder.client ?? holder.pool!).query(sql, [...values])).rows as T[],
  queryOne: async <T>(
    sql: string,
    values: readonly unknown[] = [],
    db?: Queryable,
  ): Promise<T | null> =>
    ((await (db ?? holder.client ?? holder.pool!).query(sql, [...values])).rows[0] as
      | T
      | undefined) ?? null,
  transaction: async <T>(work: (db: Queryable) => Promise<T>): Promise<T> => {
    if (holder.client) return work(holder.client as unknown as Queryable);
    const client = await holder.pool!.connect();
    try {
      await client.query("begin");
      const result = await work(client as unknown as Queryable);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  },
}));

import { readWorkOverview } from "@/server/read-models/work-overview";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
import {
  acceptJobSheet,
  getJobSheet,
  getJobSheetOperationsRead,
  listJobSheetsPage,
  replaceJobSheetPortions,
  updateJobSheetHeader,
} from "@/server/repositories/job-sheets";
import {
  listAssignableProfiles,
  resolveAssignableProfile,
} from "@/server/repositories/assignable-profiles";
import { getJobSheetRead } from "@/server-functions/operations";
import {
  acceptJobSheetForAccounting,
  updateJobSheetHeader as saveHeader,
  updateJobSheetPortions as savePlan,
} from "@/server-functions/job-sheets";
import { listQuotesPage } from "@/server/repositories/quotes";
import { createQuote, updateQuote } from "@/server/repositories/quotes";
import { toPortionDrafts, buildPortionSavePayload } from "@/lib/job-sheet-editor";
import { searchWorkspace } from "@/server/repositories/workspace-search";
import { productionBulkHandler } from "@/server/operations/bulk-actions.server";

const hasDatabase = Boolean(process.env.DATABASE_TEST_URL);
const actorId = "handoff-accounting-" + randomUUID();
const inactiveId = "handoff-inactive-" + randomUUID();
const pool = () => holder.pool!;
const db = () => holder.client ?? holder.pool!;
function context(): RequestAuthorization {
  return {
    session: { profile: { id: actorId, role: "accounting", status: "active" } } as AppSession,
    actor: {
      profileId: actorId,
      role: "accounting",
      status: "active",
      managedDepartmentIds: [],
      managedTeamIds: [],
      directReportIds: [],
    },
    overrides: [],
    now: new Date(),
  };
}

const numericTypes = {
  getTypeParser: ((oid: number, format?: "text" | "binary") =>
    oid === 1700 ? Number : pgTypes.getTypeParser(oid, format)) as typeof pgTypes.getTypeParser,
};

async function seedJobSheet(
  input: {
    amount?: number;
    poNumber?: string | null;
    accountingOwner?: string | null;
    companyName?: string;
  } = {},
) {
  const leadId = randomUUID();
  const quoteId = randomUUID();
  const versionId = randomUUID();
  const sheetId = randomUUID();
  await db().query(
    "insert into leads(id,company_name,status,source) values($1,$2,'new','manual')",
    [leadId, input.companyName ?? "Handoff Fixture"],
  );
  await db().query(
    "insert into quotes(id,number,lead_id,status,total_value,currency,line_items,created_by) values($1,$2,$3,'accepted',100,'HKD','[]'::jsonb,$4)",
    [quoteId, "Q-AUDIT-" + quoteId, leadId, actorId],
  );
  await db().query(
    "insert into quote_versions(id,quote_id,version_number,reason,snapshot,created_by) values($1,$2,1,'accepted',$4::jsonb,$3)",
    [versionId, quoteId, actorId, JSON.stringify({ total_value: 100, currency: "HKD" })],
  );
  await db().query("update quotes set accepted_version_id=$1 where id=$2", [versionId, quoteId]);
  await db().query(
    "insert into job_sheets(id,number,quote_id,accepted_quote_version_id,status,total_amount,currency,po_number,accounting_owner,special_billing_instructions) values($1,$2,$3,$4,'accounting_review',$5,'HKD',$6,$7,'Bill on completion')",
    [
      sheetId,
      "JS-AUDIT-" + sheetId,
      quoteId,
      versionId,
      input.amount ?? 100,
      input.poNumber ?? null,
      input.accountingOwner ?? null,
    ],
  );
  await db().query(
    "insert into job_sheet_portions(job_sheet_id,name,amount,currency,target_invoice_date) values($1,'First portion',100,'HKD','2026-12-25')",
    [sheetId],
  );
  return sheetId;
}

describe("Job Sheet handoff on isolated PostgreSQL", () => {
  const database = `clientops_handoff_${randomUUID().replaceAll("-", "")}`;
  let admin: Pool | undefined;
  beforeAll(async () => {
    if (!hasDatabase) return;
    const url = new URL(process.env.DATABASE_TEST_URL!);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.search) {
      throw new Error("Expected disposable local PostgreSQL");
    }
    admin = new Pool({ connectionString: url.href });
    await admin.query(`create database "${database}"`);
    url.pathname = `/${database}`;
    holder.pool = new Pool({
      connectionString: url.href,
      types: numericTypes,
    });
    const migrations = await Promise.all(
      CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({ path, sql: await readFile(path, "utf8") })),
    );
    await runClientOpsMigrations(pool(), migrations);
    await pool().query(
      "insert into profiles(id,email,name,role,status) values($1,$2,'Handoff Accountant','accounting','active'),($3,$4,'Inactive Accountant','accounting','deactivated')",
      [actorId, actorId + "@audit.invalid", inactiveId, inactiveId + "@audit.invalid"],
    );
  }, 60_000);
  beforeEach(async () => {
    if (!hasDatabase) return;
    holder.client = await pool().connect();
    await holder.client.query("begin");
  });
  afterEach(async () => {
    if (!holder.client) return;
    await holder.client.query("rollback");
    holder.client.release();
    holder.client = null;
  });
  afterAll(async () => {
    await holder.pool?.end();
    holder.pool = null;
    if (admin) {
      await admin.query(`drop database if exists "${database}"`);
      await admin.end();
    }
  });

  it.runIf(hasDatabase)(
    "replays header, split and sign-off without duplicating writes",
    async () => {
      holder.session = context().session;
      const id = await seedJobSheet({ accountingOwner: actorId });
      const header = {
        id,
        expectedVersion: 0,
        accountingOwner: actorId,
        poNumber: "PO-REPLAY",
        noPoReason: null,
        clientOrder: null,
        billingInstructions: "Bill on completion",
      };
      const first = await saveHeader({ data: header });
      expect(await saveHeader({ data: header })).toEqual(first);
      const current = await getJobSheet(id);
      expect(current.jobSheet.row_version).toBe(1);
      const portions = buildPortionSavePayload(toPortionDrafts(current.portions), current.portions);
      const plan = { id, expectedVersion: 1, portions: [{ ...portions[0], name: "Ready" }] };
      const saved = await savePlan({ data: plan });
      expect(await savePlan({ data: plan })).toEqual(saved);
      expect((await getJobSheet(id)).jobSheet.row_version).toBe(2);
      await expect(saveHeader({ data: { ...header, poNumber: "STALE" } })).rejects.toThrow(
        /changed|conflict/i,
      );
      const confirmation = { data: { id, expectedVersion: 2 } };
      const locked = await acceptJobSheetForAccounting(confirmation);
      expect(locked).toMatchObject({
        jobSheetId: id,
        rowVersion: 3,
        receiptId: expect.any(String),
      });
      await expect(acceptJobSheetForAccounting(confirmation)).resolves.toEqual(locked);
      const receipts = await db().query(
        "select result from command_receipts where result->>'jobSheetId'=$1",
        [id],
      );
      expect(receipts.rows).toHaveLength(3);
      expect(JSON.stringify(receipts.rows)).not.toContain("PO-REPLAY");
      await db().query("update profiles set status='deactivated' where id=$1", [actorId]);
      await expect(acceptJobSheetForAccounting(confirmation)).rejects.toThrow();
    },
  );

  it.runIf(hasDatabase)("rejects sign-off waiting behind a concurrent plan edit", async () => {
    holder.session = context().session;
    const id = await seedJobSheet({ accountingOwner: actorId, poNumber: "PO-RACE" });
    const { jobSheet, portions } = await getJobSheet(id);
    const editor = holder.client!;
    await editor.query("commit");
    holder.client = null;
    try {
      await editor.query("begin");
      const drafts = toPortionDrafts(portions);
      drafts[0].target_invoice_date = "2027-01-05";
      await replaceJobSheetPortions(
        id,
        buildPortionSavePayload(drafts, portions),
        editor,
        jobSheet.row_version,
      );
      const pending = acceptJobSheetForAccounting({
        data: { id, expectedVersion: jobSheet.row_version },
      }).then(
        () => "locked",
        (error: Error) => error.message,
      );
      await vi.waitFor(
        async () => {
          await editor.query("select pg_stat_clear_snapshot()");
          const waiters = await editor.query(
            `select 1 from pg_stat_activity where datname=current_database()
           and pg_backend_pid()=any(pg_blocking_pids(pid))`,
          );
          expect(waiters.rowCount).toBeGreaterThan(0);
        },
        { timeout: 5000 },
      );
      await editor.query("commit");
      expect(await pending).toMatch(/changed|reload/i);
      const after = await getJobSheet(id);
      expect(after.jobSheet.locked_at).toBeNull();
      expect(after.portions[0].target_invoice_date).toBe("2027-01-05");
      expect(
        (await pool().query("select 1 from command_receipts where actor_id=$1", [actorId]))
          .rowCount,
      ).toBe(0);
    } finally {
      holder.client = editor;
    }
  });

  it.runIf(hasDatabase)(
    "refuses to lock a cancelled or foreign-currency billing plan",
    async () => {
      for (const [status, currency] of [
        ["cancelled", "HKD"],
        ["planned", "USD"],
      ] as const) {
        const sheet = await seedJobSheet({ accountingOwner: actorId, poNumber: "PO-LOCK" });
        await db().query(
          "update job_sheet_portions set status=$2, currency=$3, target_invoice_date='2026-12-25' where job_sheet_id=$1",
          [sheet, status, currency],
        );
        await expect(acceptJobSheet(sheet, { accepted_by: actorId })).rejects.toThrow();
        const saved = await getJobSheet(sheet);
        expect(saved.jobSheet.status).toBe("accounting_review");
        expect(saved.jobSheet.locked_at).toBeNull();
      }
    },
  );

  it.runIf(hasDatabase)(
    "requires a complete active schedule and retains cancelled history",
    async () => {
      const id = await seedJobSheet({ accountingOwner: actorId, poNumber: "PO-SCHEDULE" });
      await db().query(
        `insert into job_sheet_portions(job_sheet_id,name,amount,currency,status)
       values($1,'Cancelled',40,'USD','cancelled')`,
        [id],
      );
      for (const [amount, date, reason] of [
        [60, "2026-12-25", /short by/i],
        [100, null, /invoice date/i],
      ] as const) {
        await db().query(
          "update job_sheet_portions set amount=$2,target_invoice_date=$3 where job_sheet_id=$1 and status='planned'",
          [id, amount, date],
        );
        await expect(acceptJobSheet(id, { accepted_by: actorId })).rejects.toThrow(reason);
        expect((await getJobSheet(id)).jobSheet.locked_at).toBeNull();
      }
      await db().query(
        "update job_sheet_portions set target_invoice_date=current_date where job_sheet_id=$1 and status='planned'",
        [id],
      );
      await expect(acceptJobSheet(id, { accepted_by: actorId })).resolves.toMatchObject({
        status: "accepted",
      });
      expect((await getJobSheet(id)).portions).toContainEqual(
        expect.objectContaining({
          status: "cancelled",
          amount: 40,
          currency: "USD",
          target_invoice_date: null,
        }),
      );
    },
  );

  it.runIf(hasDatabase)("refuses blank instructions and a mismatched customer", async () => {
    const id = await seedJobSheet({ accountingOwner: actorId, poNumber: "PO-LINK" });
    await db().query("update job_sheets set special_billing_instructions='  ' where id=$1", [id]);
    await expect(acceptJobSheet(id, { accepted_by: actorId })).rejects.toThrow(/instructions/i);
    const { rows } = await db().query(
      "insert into accounts(name) values('Other account') returning id",
    );
    await db().query(
      "update job_sheets set special_billing_instructions='Invoice at delivery',account_id=$2 where id=$1",
      [id, rows[0].id],
    );
    await expect(acceptJobSheet(id, { accepted_by: actorId })).rejects.toThrow(/snapshot/i);
  });

  it.runIf(hasDatabase)("rejects a stale billing save and keeps the newer split", async () => {
    const sheet = await seedJobSheet({ accountingOwner: actorId, poNumber: "PO-SPLIT" });
    const opened = await getJobSheet(sheet);
    const original = opened.portions[0];
    await replaceJobSheetPortions(
      sheet,
      [
        {
          id: original.id,
          name: "First",
          source_quote_line_item_ids: [],
          description: "",
          amount: 60,
          currency: "HKD",
          target_invoice_date: null,
          billing_type: "progress",
          status: "planned",
          sort_order: 0,
        },
        {
          name: "Second",
          source_quote_line_item_ids: [],
          description: "",
          amount: 40,
          currency: "HKD",
          target_invoice_date: null,
          billing_type: "progress",
          status: "planned",
          sort_order: 1,
        },
      ],
      undefined,
      opened.jobSheet.row_version,
    );
    await expect(
      replaceJobSheetPortions(
        sheet,
        [
          {
            id: original.id,
            name: original.name,
            source_quote_line_item_ids: original.source_quote_line_item_ids,
            description: "Stale edit",
            amount: 100,
            currency: "HKD",
            target_invoice_date: null,
            billing_type: original.billing_type,
            status: "planned",
            sort_order: 0,
          },
        ],
        undefined,
        opened.jobSheet.row_version,
      ),
    ).rejects.toThrow(/changed since it was opened/);
    const saved = await getJobSheet(sheet);
    expect(saved.portions.map((portion) => portion.amount)).toEqual([60, 40]);
  });

  it.runIf(hasDatabase)("prevents dropping or reviving saved cancellation history", async () => {
    const id = await seedJobSheet({ accountingOwner: actorId, poNumber: "PO-HISTORY" });
    await db().query("update job_sheet_portions set status='cancelled' where job_sheet_id=$1", [
      id,
    ]);
    const { portions } = await getJobSheet(id);
    const drafts = buildPortionSavePayload(toPortionDrafts(portions), portions);
    await expect(replaceJobSheetPortions(id, [])).rejects.toThrow(/cancelled/i);
    await expect(
      replaceJobSheetPortions(id, [{ ...drafts[0], status: "planned" }]),
    ).rejects.toThrow(/cancelled/i);
    expect((await getJobSheet(id)).portions).toEqual(portions);
  });

  it.runIf(hasDatabase)(
    "keeps a planned invoice date when only the description changes",
    async () => {
      const sheet = await seedJobSheet({ accountingOwner: actorId });
      await db().query(
        "update job_sheet_portions set target_invoice_date='2026-12-25' where job_sheet_id=$1",
        [sheet],
      );
      const opened = await getJobSheet(sheet);
      const drafts = toPortionDrafts(opened.portions);
      drafts[0].description = "Description only";
      await replaceJobSheetPortions(
        sheet,
        buildPortionSavePayload(drafts, opened.portions),
        undefined,
        opened.jobSheet.row_version,
      );
      const stored = (
        await db().query(
          "select target_invoice_date::text as day from job_sheet_portions where job_sheet_id=$1",
          [sheet],
        )
      ).rows[0].day;
      expect(drafts[0].target_invoice_date).toBe("2026-12-25");
      expect(stored).toBe("2026-12-25");
    },
  );

  it.runIf(hasDatabase)("recomputes the quote total when only the lines change", async () => {
    const lead = (
      await db().query(
        "insert into leads(company_name,status,source) values('Total check','new','manual') returning id",
      )
    ).rows[0].id;
    const quote = await createQuote({
      lead_id: lead,
      currency: "HKD",
      created_by: actorId,
      line_items: [
        { id: "line-1", service: "Research", description: "", qty: 1, unit_price: 9.99 },
      ],
      total_value: 9.99,
    });
    const updated = await updateQuote(quote.id, {
      line_items: [
        {
          id: quote.line_items[0].id,
          service: "Research",
          description: "",
          qty: 2,
          unit_price: 9.99,
        },
      ],
    });
    expect(updated.total_value).toBe(19.98);
  });

  it.runIf(hasDatabase)(
    "scopes queue totals, currency, terms, pagination and each scheduled job day",
    async () => {
      const sheet = await seedJobSheet({ accountingOwner: actorId });
      await db().query(
        "update job_sheet_portions set target_invoice_date='2031-01-06' where job_sheet_id=$1",
        [sheet],
      );
      const portions = await db().query(
        "insert into job_sheet_portions(job_sheet_id,name,amount,target_invoice_date) values($1,'Final',50,'2031-01-08') returning id",
        [sheet],
      );
      const {
        rows: [lead],
      } = await db().query(
        "insert into leads(company_name,status,source) values('Overview company','new','manual') returning id",
      );
      const { rows: quotes } = await db().query(
        `insert into quotes(number,lead_id,created_by,total_value,currency,status,valid_until,terms_and_conditions)
      select 'Overview '||i,$1,$2,i*100,case when i=1 then 'USD' else 'HKD' end,'pending_approval','2031-01-06','Saved wording' from generate_series(1,5) i returning id`,
        [lead.id, actorId],
      );
      const ctx = context();
      ctx.actor.role = "manager";
      ctx.now = new Date("2031-01-05T17:00:00Z");
      const all = await readWorkOverview(ctx, {});
      expect(all.today).toBe("2031-01-06");
      expect(all.counts).toEqual({ approval: 5, draft: 0, job: 1 });
      expect(all.amounts).toEqual([
        { currency: "HKD", amount: "1400.00" },
        { currency: "USD", amount: "100.00" },
      ]);
      expect(all.records).toHaveLength(4);
      expect(all.records[0].terms).toBe("Saved wording");
      expect(all.week.map((d) => d.jobs)).toEqual([1, 0, 1, 0, 0, 0, 0]);
      expect((await readWorkOverview(ctx, { page: 999 })).records).toHaveLength(2);
      expect((await readWorkOverview(ctx, { weekday: 2 })).records[0]).toMatchObject({
        id: sheet,
        day: "2031-01-08",
      });
      const scoped = {
        ...ctx,
        overrides: [
          {
            profileId: actorId,
            capability: "quotes.view",
            effect: "deny",
            resourceType: "quote",
            resourceId: quotes[0].id,
          },
          {
            profileId: actorId,
            capability: "job_sheets.view",
            effect: "deny",
            resourceType: "job_sheet_portion",
            resourceId: portions.rows[0].id,
          },
        ] as const,
      };
      const hidden = await readWorkOverview(
        { ...scoped, overrides: [...scoped.overrides] },
        { weekday: 2 },
      );
      expect(hidden.counts.approval).toBe(4);
      expect(hidden.amounts).toEqual([{ currency: "HKD", amount: "1400.00" }]);
      expect(hidden.records).toEqual([]);
      expect(hidden.week[2].jobs).toBe(0);
    },
  );

  it.runIf(hasDatabase)(
    "scopes account quotations and their totals to visible records",
    async () => {
      const accountId = randomUUID();
      const otherAccountId = randomUUID();
      const leadId = randomUUID();
      const otherLeadId = randomUUID();
      const visibleQuote = randomUUID();
      const deniedQuote = randomUUID();
      await db().query(
        "insert into accounts(id,name,account_owner) values($1,'Selected company',$3),($2,'Other company',$3)",
        [accountId, otherAccountId, actorId],
      );
      await db().query(
        "insert into leads(id,company_name,status,source,account_id) values($1,'Selected company','new','manual',$3),($2,'Other company','new','manual',$4)",
        [leadId, otherLeadId, accountId, otherAccountId],
      );
      await db().query(
        `insert into quotes(id,number,lead_id,account_id,created_by,total_value,currency,status) values
       ($1,'QA-SCOPED-1',$3,$5,$7,120,'HKD','draft'),($2,'QA-SCOPED-2',$3,$5,$7,230,'USD','draft'),
       ($8,'QA-OTHER',$4,$6,$7,390,'HKD','draft')`,
        [
          visibleQuote,
          deniedQuote,
          leadId,
          otherLeadId,
          accountId,
          otherAccountId,
          actorId,
          randomUUID(),
        ],
      );
      const actor = context();
      actor.overrides = [
        {
          profileId: actorId,
          capability: "quotes.view",
          effect: "deny",
          resourceType: "quote",
          resourceId: deniedQuote,
        },
      ];
      const filters = {
        account_id: accountId,
        accountContext: actor,
        search: "QA-SCOPED",
        searchScope: { leads: false, clients: true },
      };
      const visible = await listQuotesPage(filters);
      expect(visible.items.map((row) => row.id)).toEqual([visibleQuote]);
      expect(visible.total).toBe(1);
      expect(visible.aggregates).toEqual([
        { status: "draft", count: 1, currency: "HKD", total: 120 },
      ]);
      const missing = await listQuotesPage({ ...filters, account_id: randomUUID() });
      actor.overrides.push({
        profileId: actorId,
        capability: "accounts.view",
        effect: "deny",
        resourceType: "account",
        resourceId: accountId,
      });
      expect(await listQuotesPage(filters)).toEqual(missing);
      expect(missing).toMatchObject({ items: [], aggregates: [], total: 0 });
    },
  );

  it.runIf(hasDatabase)("finds Job Sheets by number within the reader's visibility", async () => {
    const sheetId = await seedJobSheet({ accountingOwner: actorId });
    const ctx = context();
    await db().query("update job_sheets set job_number=$2 where id=$1", [sheetId, "JS-SEARCH-89"]);
    const reference = `JS-AUDIT-${sheetId}`;
    for (const term of ["JS-SEARCH-89", reference]) {
      expect(await searchWorkspace(term, 20, ctx)).toContainEqual({
        id: sheetId,
        type: "Job Sheet",
        title: "JS-SEARCH-89",
        subtitle: "accounting review",
        href: `/job-sheets/${sheetId}`,
        matchedOn: "job sheet",
      });
    }
    ctx.overrides = [
      {
        profileId: actorId,
        capability: "job_sheets.view",
        effect: "deny",
        resourceType: "job_sheet",
        resourceId: sheetId,
      },
    ];
    expect(await searchWorkspace(reference, 20, ctx)).toEqual([]);
  });

  async function readAs(
    role:
      | "super_admin"
      | "admin"
      | "manager"
      | "sales"
      | "client_success"
      | "accounting"
      | "read_only",
    id: string,
  ) {
    const profileId = "billing-role-" + randomUUID();
    await db().query(
      "insert into profiles(id,email,name,role,status) values($1,$2,'Billing role fixture',$3,'active')",
      [profileId, profileId + "@audit.invalid", role],
    );
    if (role === "manager") {
      await db().query("update profiles set manager_profile_id=$1 where id=$2", [
        profileId,
        actorId,
      ]);
    }
    holder.session = { profile: { id: profileId, role, status: "active" } } as AppSession;
    return { profileId, read: await getJobSheetRead({ data: { id } }) };
  }

  it
    .runIf(hasDatabase)
    .each([
      "super_admin",
      "admin",
      "manager",
      "sales",
      "client_success",
      "accounting",
      "read_only",
    ] as const)("returns actual sheet and portion action capabilities for %s", async (role) => {
    const id = await seedJobSheet({ accountingOwner: actorId });
    const { read } = await readAs(role, id);
    const allowed = ["super_admin", "admin", "accounting"].includes(role);
    expect(read.canUpdateHeader).toBe(allowed);
    expect(read.canUpdateInvoiceByPortion[read.portions[0].id]).toBe(allowed);
  });

  it.runIf(hasDatabase)(
    "applies portion-scoped deny while the accounting sheet remains editable",
    async () => {
      const id = await seedJobSheet({ accountingOwner: actorId });
      const { profileId, read } = await readAs("accounting", id);
      await db().query(
        `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
      values($1,'job_sheets.update_billing','deny','job_sheet_portion',$2,'Isolated portion deny',$1)`,
        [profileId, read.portions[0].id],
      );
      const after = await getJobSheetRead({ data: { id } });
      expect(after.canUpdateHeader).toBe(true);
      expect(after.canUpdateInvoiceByPortion[read.portions[0].id]).toBe(false);
    },
  );

  it.runIf(hasDatabase)(
    "applies portion-scoped allow without granting read_only sheet planning",
    async () => {
      const id = await seedJobSheet({ accountingOwner: actorId });
      const { profileId, read } = await readAs("read_only", id);
      await db().query(
        `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
      values($1,'job_sheets.update_billing','allow','job_sheet_portion',$2,'Isolated portion allow',$3)`,
        [profileId, read.portions[0].id, actorId],
      );
      const after = await getJobSheetRead({ data: { id } });
      expect(after.canUpdateHeader).toBe(false);
      expect(after.canUpdateInvoiceByPortion[read.portions[0].id]).toBe(true);
    },
  );

  it.runIf(hasDatabase)("keeps an unowned sheet outside manager visibility", async () => {
    const id = await seedJobSheet();
    await expect(readAs("manager", id)).rejects.toThrow("outside your management scope");
  });

  it.runIf(hasDatabase)("ignores expired and revoked portion grants", async () => {
    const id = await seedJobSheet({ accountingOwner: actorId });
    const { profileId, read } = await readAs("read_only", id);
    await db().query(
      `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by,expires_at,revoked_at)
      values($1,'job_sheets.update_billing','allow','job_sheet_portion',$2,'Expired fixture',$3,now()-interval '1 day',null),
            ($1,'job_sheets.update_billing','allow','job_sheet_portion',$2,'Revoked fixture',$3,null,now())`,
      [profileId, read.portions[0].id, actorId],
    );
    const after = await getJobSheetRead({ data: { id } });
    expect(after.canUpdateInvoiceByPortion[read.portions[0].id]).toBe(false);
  });
  it.runIf(hasDatabase)(
    "keeps a manual job number in the handoff and locks it on acceptance",
    async () => {
      const id = await seedJobSheet();
      const repository = await import("@/server/repositories/job-sheets");
      const updateHeader = (
        repository as unknown as {
          updateJobSheetHeader?: (
            id: string,
            input: {
              accountingOwner: string;
              jobNumber?: string;
              poNumber: string | null;
              noPoReason: string | null;
              clientOrder: string | null;
              billingInstructions: string | null;
            },
            actorId: string,
          ) => Promise<unknown>;
        }
      ).updateJobSheetHeader;
      expect(updateHeader).toBeTypeOf("function");
      await updateHeader!(
        id,
        {
          accountingOwner: actorId,
          jobNumber: " 00073-HK ",
          poNumber: null,
          noPoReason: "The client does not issue purchase orders for this service.",
          clientOrder: null,
          billingInstructions: "Bill at the agreed milestone.",
        },
        actorId,
      );
      const accepted = await acceptJobSheet(id, { accepted_by: actorId });
      expect(accepted.status).toBe("accepted");
      expect(accepted.no_po_reason).toMatch(/does not issue purchase orders/);
      const reopened = await repository.getJobSheetOperationsRead(id);
      expect(reopened.jobSheet.job_number).toBe("00073-HK");
      await expect(
        updateHeader!(
          id,
          {
            accountingOwner: actorId,
            jobNumber: "Changed",
            poNumber: null,
            noPoReason: reopened.jobSheet.no_po_reason ?? null,
            clientOrder: null,
            billingInstructions: reopened.jobSheet.special_billing_instructions ?? null,
          },
          actorId,
        ),
      ).rejects.toThrow(/locked/i);
      const activity = await db().query(
        "select action from job_sheet_activity where job_sheet_id=$1 order by created_at desc limit 1",
        [id],
      );
      expect(activity.rows[0].action).toBe("header_updated");
    },
  );

  it.runIf(hasDatabase)(
    "keeps a locked portion out of a mixed invoice-date bulk preview",
    async () => {
      const unlockedSheet = await seedJobSheet({ poNumber: "PO-OPEN", accountingOwner: actorId });
      const lockedSheet = await seedJobSheet({ poNumber: "PO-LOCKED", accountingOwner: actorId });
      await acceptJobSheet(lockedSheet, { accepted_by: actorId });
      const ids = (
        await db().query(
          "select id,job_sheet_id,row_version from job_sheet_portions where job_sheet_id=any($1::uuid[])",
          [[unlockedSheet, lockedSheet]],
        )
      ).rows as Array<{ id: string; job_sheet_id: string; row_version: number }>;
      const action = { type: "job_sheet.invoice_date", targetInvoiceDate: "2026-10-15" } as never;
      const open = ids.find((row) => row.job_sheet_id === unlockedSheet)!;
      const locked = ids.find((row) => row.job_sheet_id === lockedSheet)!;
      const openPreview = await productionBulkHandler.preview(context(), open.id, action);
      const lockedPreview = await productionBulkHandler.preview(context(), locked.id, action);
      expect(openPreview.eligible).toBe(true);
      expect(lockedPreview).toMatchObject({ eligible: false, status: "stale" });
      const before = await getJobSheet(unlockedSheet);
      await productionBulkHandler.apply(
        context(),
        open.id,
        action,
        openPreview.version,
        db() as unknown as Queryable,
      );
      const drafts = toPortionDrafts(before.portions);
      drafts[0].description = "Edited before the bulk change";
      await expect(
        replaceJobSheetPortions(
          unlockedSheet,
          buildPortionSavePayload(drafts, before.portions),
          undefined,
          before.jobSheet.row_version,
        ),
      ).rejects.toThrow(/changed since it was opened/);
      const after = await db().query(
        "select target_invoice_date::text as target_invoice_date from job_sheet_portions where id=$1",
        [open.id],
      );
      expect(after.rows[0].target_invoice_date).toBe("2026-10-15");
    },
  );

  it.runIf(hasDatabase)(
    "rejects a drifted Job Sheet amount against the accepted quote snapshot",
    async () => {
      const id = await seedJobSheet({
        amount: 101,
        poNumber: "PO-DRIFT",
        accountingOwner: actorId,
      });
      await expect(acceptJobSheet(id, { accepted_by: actorId })).rejects.toThrow(
        /accepted quote snapshot/i,
      );
      const row = (await db().query("select status from job_sheets where id=$1", [id])).rows[0];
      expect(row.status).toBe("accounting_review");
    },
  );

  it.runIf(hasDatabase)(
    "assigns only the open sheet from a mixed locked bulk selection",
    async () => {
      const openId = await seedJobSheet({ poNumber: "PO-OPEN", accountingOwner: actorId });
      const lockedId = await seedJobSheet({ poNumber: "PO-LOCKED", accountingOwner: actorId });
      await acceptJobSheet(lockedId, { accepted_by: actorId });
      const action = { type: "job_sheet.assign", profileId: actorId } as const;
      const openPreview = await productionBulkHandler.preview(context(), openId, action);
      const lockedPreview = await productionBulkHandler.preview(context(), lockedId, action);
      expect(openPreview.eligible).toBe(true);
      expect(lockedPreview).toMatchObject({ eligible: false, status: "stale" });
      await productionBulkHandler.apply(
        context(),
        openId,
        action,
        openPreview.version,
        db() as unknown as Queryable,
      );
      const rows = (
        await db().query("select id,accounting_owner from job_sheets where id=any($1::uuid[])", [
          [openId, lockedId],
        ])
      ).rows as Array<{ id: string; accounting_owner: string }>;
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.id === openId)?.accounting_owner).toBe(actorId);
      await expect(
        productionBulkHandler.apply(
          context(),
          lockedId,
          action,
          lockedPreview.version,
          db() as unknown as Queryable,
        ),
      ).rejects.toThrow(/locked|stale/i);
    },
  );

  it.runIf(hasDatabase)("offers only active accounting-eligible owners", async () => {
    const result = await listAssignableProfiles(
      { purpose: "job_sheet_owner", query: "Handoff", limit: 50 },
      context(),
    );
    expect(result.items.map((item) => item.id)).toContain(actorId);
    expect(result.items.map((item) => item.id)).not.toContain(inactiveId);
    expect(
      await resolveAssignableProfile({ purpose: "job_sheet_owner", id: inactiveId }, context()),
    ).toBeNull();
  });

  it.runIf(hasDatabase)("filters the page by company name and quote number", async () => {
    const first = await seedJobSheet({ companyName: "Harbour One" });
    await seedJobSheet({ companyName: "Harbour Two" });
    const quote = (
      await db().query(
        "select q.number from quotes q join job_sheets js on js.quote_id=q.id where js.id=$1",
        [first],
      )
    ).rows[0].number as string;
    const byCompany = await listJobSheetsPage(
      { company: "Harbour One", page: 1, limit: 50 } as never,
      context(),
    );
    expect(byCompany.items.map((row) => row.id)).toEqual([first]);
    const byQuote = await listJobSheetsPage(
      { quoteNumber: quote, page: 1, limit: 50 } as never,
      context(),
    );
    expect(byQuote.items.map((row) => row.id)).toEqual([first]);
  });

  it.runIf(hasDatabase)(
    "hydrates the handoff read and keeps accepted metadata editable",
    async () => {
      const id = await seedJobSheet({ poNumber: "PO-HYDRATE", accountingOwner: actorId });
      await updateJobSheetHeader(
        id,
        {
          accountingOwner: actorId,
          poNumber: "PO-HYDRATE",
          noPoReason: null,
          clientOrder: "CLIENT-ORDER",
          billingInstructions: "Milestone invoice",
        },
        actorId,
      );
      const before = await getJobSheetOperationsRead(id);
      expect(before.jobSheet.row_version).toBeGreaterThan(0);
      expect(before.quote?.versionNumber).toBe(1);
      expect(before.companyName).toBe("Handoff Fixture");
      expect(before.accountingOwnerName).toBe("Handoff Accountant");
      expect(before.portions[0]?.row_version).toBe(0);
      expect(before.portions[0]?.xero_confirmed_at).toBeNull();
      expect(before.portions[0]?.xero_corrected_at).toBeNull();
      await acceptJobSheet(id, { accepted_by: actorId });
      const alternateOwner = `alternate-accounting-${randomUUID()}`;
      await db().query(
        "insert into profiles(id,email,name,role,status) values($1,$2,'Alternate Accounting','accounting','active')",
        [alternateOwner, alternateOwner + "@audit.invalid"],
      );
      await expect(
        updateJobSheetHeader(
          id,
          {
            accountingOwner: alternateOwner,
            poNumber: "PO-HYDRATE",
            noPoReason: null,
            clientOrder: "CLIENT-ORDER",
            billingInstructions: "Milestone invoice",
          },
          actorId,
        ),
      ).rejects.toThrow(/locked/i);
      await expect(
        updateJobSheetHeader(
          id,
          {
            accountingOwner: actorId,
            poNumber: "PO-CHANGED",
            noPoReason: null,
            clientOrder: "CLIENT-ORDER",
            billingInstructions: "Milestone invoice",
          },
          actorId,
        ),
      ).rejects.toThrow(/locked/i);
      const after = await updateJobSheetHeader(
        id,
        {
          accountingOwner: actorId,
          poNumber: "PO-HYDRATE",
          noPoReason: null,
          clientOrder: "CLIENT-ORDER",
          billingInstructions: "Revised internal billing note",
        },
        actorId,
      );
      expect(after.special_billing_instructions).toBe("Revised internal billing note");
      expect(after.po_number).toBe("PO-HYDRATE");
    },
  );

  it.runIf(hasDatabase)(
    "filters owner, PO, status and Hong Kong creation date on PostgreSQL",
    async () => {
      const id = await seedJobSheet({ poNumber: "PO-T16-FILTER", accountingOwner: actorId });
      await seedJobSheet({ poNumber: "PO-OTHER", accountingOwner: null });
      const created = (
        await db().query(
          "select (created_at at time zone 'Asia/Hong_Kong')::date::text as local_day from job_sheets where id=$1",
          [id],
        )
      ).rows[0].local_day as string;
      const page = await listJobSheetsPage(
        {
          accountingOwner: actorId,
          po: "T16-FILTER",
          status: "accounting_review",
          createdFrom: created,
          createdTo: created,
          page: 1,
          limit: 50,
        },
        context(),
      );
      expect(page.items.map((row) => row.id)).toEqual([id]);
      expect(page.total).toBe(1);
    },
  );

  it.runIf(hasDatabase)("blocks direct SQL commercial header edits after acceptance", async () => {
    const id = await seedJobSheet({ poNumber: "PO-ORIGINAL", accountingOwner: actorId });
    await acceptJobSheet(id, { accepted_by: actorId });
    await db().query("savepoint reject_po_change");
    await expect(
      db().query("update job_sheets set po_number='PO-CHANGED' where id=$1", [id]),
    ).rejects.toThrow(/locked|accepted|commercial/i);
    await db().query("rollback to savepoint reject_po_change");
    const alternateOwner = `direct-sql-accounting-${randomUUID()}`;
    await db().query(
      "insert into profiles(id,email,name,role,status) values($1,$2,'Alternate Direct SQL Owner','accounting','active')",
      [alternateOwner, alternateOwner + "@audit.invalid"],
    );
    await db().query("savepoint reject_owner_change");
    await expect(
      db().query("update job_sheets set accounting_owner=$2 where id=$1", [id, alternateOwner]),
    ).rejects.toThrow(/locked|accepted|commercial/i);
    await db().query("rollback to savepoint reject_owner_change");
    expect(
      (await db().query("select accounting_owner from job_sheets where id=$1", [id])).rows[0]
        .accounting_owner,
    ).toBe(actorId);
  });

  it.runIf(hasDatabase)("rejects an inactive accounting owner before acceptance", async () => {
    const id = await seedJobSheet({ poNumber: "PO-AUDIT", accountingOwner: inactiveId });
    await expect(acceptJobSheet(id, { accepted_by: actorId })).rejects.toThrow(/owner|active/i);
    const row = (await db().query("select status from job_sheets where id=$1", [id])).rows[0];
    expect(row.status).toBe("accounting_review");
  });

  it.runIf(hasDatabase)("rejects acceptance without a PO or documented exception", async () => {
    const id = await seedJobSheet({ accountingOwner: actorId });
    await expect(acceptJobSheet(id, { accepted_by: actorId })).rejects.toThrow(/PO|reason/i);
    const row = (await db().query("select status from job_sheets where id=$1", [id])).rows[0];
    expect(row.status).toBe("accounting_review");
  });
});
