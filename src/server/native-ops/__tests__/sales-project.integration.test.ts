import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The project reader shares the existing briefing/quotation module graph. Load
// that graph before this narrow test entry so its module order matches the app.
import "../client-session-commercial.server";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import {
  managerQuotation,
  prepareQuotation,
  reissueExpiredQuotationReview,
  reviewQuotation,
} from "@/server/commands/quotation-draft.server";
import { prepareCampaignBrief, reviewCampaignBrief } from "@/server/commands/campaign-brief.server";
import { prepareLeadDraft, reviewLeadDraft } from "@/server/commands/lead-draft.server";
import { conversion, readOfficialConversion } from "@/server/commands/official-quotation.server";
import { accountingInTransaction } from "@/server/commands/quotation-handoff.server";
import * as handoff from "@/server/commands/quotation-handoff.server";
import { issueQuoteInTransaction } from "@/server/commands/quote-lifecycle.server";
import { transaction } from "@/server/db/neon.server";
import { leadConsent } from "@/server/mcp/lead-draft-access.server";
import {
  clientSessionActors,
  clientSessionPool,
  readOnlySession,
  sessionTestTransaction,
} from "@/server/mcp/__tests__/client-session-fixture";
import { acceptJobSheet, updateJobSheetHeader } from "@/server/repositories/job-sheets";
import {
  getSalesProject,
  listAssignedQuotationReviews,
  listSalesProjects,
} from "../sales-project.server";

const origin = "https://clientops-uat-20260930.vercel.app";

describe.runIf(!!process.env.DATABASE_TEST_URL)("sales project reads", () => {
  let pool: Pool,
    db: PoolClient,
    actor: Awaited<ReturnType<typeof clientSessionActors>>,
    managerAuth: RequestAuthorization,
    manager: string,
    otherManager: string;

  beforeAll(async () => {
    pool = await clientSessionPool(true);
  }, 60_000);

  beforeEach(async () => {
    db = await sessionTestTransaction(pool);
    actor = await clientSessionActors(db);
    managerAuth = await actor.actor("manager");
    manager = managerAuth.actor.profileId;
    otherManager = (await actor.actor("manager")).actor.profileId;
    vi.stubEnv("CLIENTOPS_QUOTATION_REVIEWER", manager);
    vi.stubEnv("CLIENTOPS_QUOTATION_PILOT_BRIEF", "");
    vi.stubEnv("CLIENTOPS_PRIVATE_QUOTATION_REVIEWER_DRAFTS", randomUUID());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await db.query("rollback");
    db.release();
  });

  afterAll(async () => {
    await pool?.end();
  });

  const sql = async (text: string, ...params: unknown[]) => (await db.query(text, params)).rows;

  async function preparedProject({
    unitPrice = 3000,
    title,
    leadReceipt,
  }: { unitPrice?: number; title?: string; leadReceipt?: string } = {}) {
    const owner = actor.sales.actor.profileId;
    const suffix = randomUUID().slice(0, 8);
    if (!leadReceipt) {
      const lead = await prepareLeadDraft(owner, {
        company: "Disposable Atlas " + suffix,
        source: "email",
        enquiry: "Plan a launch webinar",
        next_step: "Confirm the date",
      });
      const savedLead = await reviewLeadDraft(owner, lead.review_id, "save");
      leadReceipt = savedLead.receipt!;
    }
    const brief = await prepareCampaignBrief(owner, {
      lead_receipt: leadReceipt,
      title: title ?? "Launch webinar " + suffix,
      objective: "Fill the launch seats",
      audience: "Subscribers",
      deliverables: "Email and WhatsApp invitations",
      timeline: "January",
      kpis: "80 registrations",
      budget: "HKD 24,000",
      email_subject: "Join the launch",
      email_body: "Register here",
      whatsapp_message: "Join us",
      reminders: "One reminder",
      registration_plan: "Webinar form",
      attendance_plan: "Check attendance",
      open_questions: "Confirm date",
    });
    const savedBrief = await reviewCampaignBrief(owner, brief.review_id, "save");
    const [briefRow] = await sql(
      "select id from sales_campaign_briefs where owner_id=$1 and review_id=$2",
      owner,
      brief.review_id,
    );
    const quote = await prepareQuotation(owner, {
      campaign_receipt: savedBrief.receipt!,
      business_unit: "fimmick",
      currency: "HKD",
      valid_days: 30,
      payment_terms: "On delivery",
      rights: "One event",
      exclusions: "No sending",
      lines: [
        {
          service: "Copy",
          description: "Invitation copy",
          quantity: 1,
          unit_price: unitPrice,
          discount: 0,
          reason: "UAT disposable rate",
        },
      ],
    });
    return { owner, briefId: briefRow.id as string, leadReceipt, quote };
  }

  async function approvedProject(options?: Parameters<typeof preparedProject>[0]) {
    vi.stubEnv("CLIENTOPS_OFFICIAL_QUOTATIONS", "true");
    await sql("update profiles set manager_profile_id=$1 where id=$2", manager, actor.owner);
    const project = await preparedProject(options);
    const result = await reviewQuotation(project.owner, project.quote.review_id, "submit");
    const draftId = result.quotationId!;
    const decision = await managerQuotation(manager, draftId);
    await managerQuotation(manager, draftId, {
      action: "approve",
      digest: decision.digest,
      notes: "",
    });
    return { ...project, draftId, company: decision.offer!.company };
  }

  it("reads official conversion evidence without locks or document output", async () => {
    const { owner, draftId } = await approvedProject();
    const read = async (checksReadiness: boolean) => {
      const statements = vi.spyOn(db, "query");
      const transactions = vi.mocked(transaction).mock.calls.length;
      try {
        const result = await readOnlySession(db, () => readOfficialConversion(db, owner, draftId));
        const queries = statements.mock.calls.map(([statement]) => String(statement));
        expect(queries.join("\n")).not.toMatch(/pg_advisory|for\s+(update|share)|m\.pdf\s+as/i);
        expect(queries.some((statement) => statement.includes("from quote_templates"))).toBe(
          checksReadiness,
        );
        expect(vi.mocked(transaction).mock.calls).toHaveLength(transactions);
        return result;
      } finally {
        statements.mockRestore();
      }
    };
    await expect(read(true)).resolves.toEqual({ state: "ready" });
    const preview = await conversion(owner, draftId);
    const converted = await conversion(owner, draftId, {
      digest: preview.digest,
      expires: Date.now() + 60_000,
    });
    const [record] = await sql(
      "select quote_id, created_at from official_quotation_conversions where draft_id=$1",
      draftId,
    );
    await expect(read(false)).resolves.toEqual({
      state: "converted",
      id: record.quote_id,
      number: converted.number,
      status: "approved",
      currency: "HKD",
      total: 3000,
      conversionReceipt: converted.receipt,
      convertedAt: record.created_at.toISOString(),
    });

    await db.query("savepoint inconsistent_conversion");
    try {
      await sql("update command_receipts set result=result-'quote' where id=$1", converted.receipt);
      await expect(read(false)).resolves.toEqual({ state: "unavailable" });
    } finally {
      await db.query("rollback to savepoint inconsistent_conversion");
      await db.query("release savepoint inconsistent_conversion");
    }
    await expect(read(false)).resolves.toMatchObject({ state: "converted" });
  });

  it("withholds official conversion evidence when an existing company needs reconciliation", async () => {
    const { owner, draftId, company } = await approvedProject();
    await sql(
      "insert into leads(company_name,status,source,assigned_to) values($1,'new','manual',$2)",
      company.toLowerCase(),
      owner,
    );
    await expect(
      readOnlySession(db, () => readOfficialConversion(db, owner, draftId)),
    ).resolves.toEqual({ state: "unavailable" });
  });

  it("propagates operational errors while checking official conversion evidence", async () => {
    const { owner, draftId } = await approvedProject();
    const failure = new Error("Test database read failed");
    await expect(
      readOfficialConversion({ query: async () => Promise.reject(failure) }, owner, draftId),
    ).rejects.toBe(failure);
  });

  async function convertProject(project: Awaited<ReturnType<typeof approvedProject>>) {
    const preview = await conversion(project.owner, project.draftId);
    const confirmation = {
      digest: preview.digest,
      expires: Date.now() + 60_000,
    };
    const result = await conversion(project.owner, project.draftId, confirmation);
    await expect(conversion(project.owner, project.draftId, confirmation)).resolves.toMatchObject({
      number: result.number,
      receipt: result.receipt,
    });
    const [record] = await sql(
      `update official_quotation_conversions set created_at=clock_timestamp()
       where draft_id=$1 returning quote_id`,
      project.draftId,
    );
    return { ...result, quoteId: record.quote_id as string };
  }

  it("projects the exact project official quotation and its permitted next action", async () => {
    const project = await approvedProject();
    const read = () => readOnlySession(db, () => getSalesProject(actor.sales, project.briefId));
    vi.stubEnv("CLIENTOPS_SALES_PROJECT_HANDOFF", "false");
    await expect(read()).resolves.toMatchObject({ stage: "approved", primary_action: null });
    vi.stubEnv("CLIENTOPS_SALES_PROJECT_HANDOFF", "true");
    await expect(read()).resolves.toMatchObject({
      stage: "conversion_required",
      primary_action: {
        kind: "navigate",
        audience: "you",
        label: "Review official quotation",
        url: `${origin}/api/quotation-conversion?id=${project.draftId}`,
      },
    });

    const official = await convertProject(project);
    await expect(read()).resolves.toMatchObject({
      stage: "issuance_required",
      next_owner: "Authorized issuer",
      waiting: true,
      primary_action: null,
      official_quote: { number: official.number, issued_version: null },
      amount: { currency: "HKD", value: 3000 },
      last_receipt: { receipt: official.receipt },
      timeline: expect.arrayContaining([
        expect.objectContaining({ kind: "official_converted", receipt: official.receipt }),
      ]),
    });
    const admin = await actor.actor("admin");
    await sql(
      `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
       values ($1,'quotes.issue','allow','quote',$2,'Disposable issuance check',$3)`,
      project.owner,
      official.quoteId,
      admin.actor.profileId,
    );
    await expect(read()).resolves.toMatchObject({
      stage: "issuance_required",
      primary_action: {
        kind: "navigate",
        audience: "you",
        label: "Open quotation",
        url: `/quotes/${official.quoteId}`,
      },
    });
    for (const unauthorized of [actor.other, managerAuth]) {
      await expect(
        readOnlySession(db, () => getSalesProject(unauthorized, project.briefId)),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    vi.mocked(leadConsent).mockResolvedValueOnce("f".repeat(64));
    await expect(read()).rejects.toMatchObject({ code: "FORBIDDEN" });
    vi.stubEnv("APP_BASE_URL", "https://invalid.example.test");
    await expect(read()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("does not use an inconsistent project official quotation or offer to convert again", async () => {
    const project = await approvedProject();
    const official = await convertProject(project);
    vi.stubEnv("CLIENTOPS_SALES_PROJECT_HANDOFF", "true");
    await sql("update command_receipts set result=result-'quote' where id=$1", official.receipt);
    const read = await readOnlySession(db, () => getSalesProject(actor.sales, project.briefId));
    expect(read).toMatchObject({
      stage: "reconciliation_required",
      primary_action: null,
      attention: true,
    });
    expect(read.official_quote).toBeUndefined();
    expect(JSON.stringify(read)).not.toContain(official.number);
  });

  it("keeps project official quotation evidence on the exact approved brief", async () => {
    const first = await approvedProject({ title: "Same project title" });
    const firstQuote = await convertProject(first);
    const second = await approvedProject({ title: "Same project title", unitPrice: 4200 });
    const secondQuote = await convertProject(second);
    vi.stubEnv("CLIENTOPS_SALES_PROJECT_HANDOFF", "true");
    const read = () => readOnlySession(db, () => getSalesProject(actor.sales, first.briefId));
    const actual = await read();
    expect(actual).toMatchObject({
      official_quote: { number: firstQuote.number },
      amount: { currency: "HKD", value: 3000 },
    });
    expect(JSON.stringify(actual)).not.toContain(secondQuote.number);
    expect(actual.timeline.some((event) => event.receipt === secondQuote.receipt)).toBe(false);

    await sql("update profiles set manager_profile_id=$1 where id=$2", otherManager, first.owner);
    await expect(read()).resolves.toMatchObject({
      stage: "reconciliation_required",
      primary_action: null,
      amount: null,
    });
  });

  it("does not inherit quote or job facts between two projects for the same company", async () => {
    const first = await approvedProject({ title: "Webinar" });
    const firstQuote = await convertProject(first);
    const second = await approvedProject({
      leadReceipt: first.leadReceipt,
      title: "Workshop",
      unitPrice: 4200,
    });
    expect(second.company).toBe(first.company);
    vi.stubEnv("CLIENTOPS_SALES_PROJECT_HANDOFF", "true");
    const read = await readOnlySession(db, () => getSalesProject(actor.sales, second.briefId));
    expect(read).toMatchObject({ stage: "reconciliation_required", primary_action: null });
    expect(read.official_quote).toBeUndefined();
    expect(read.job_sheet).toBeUndefined();
    expect(read.timeline.some((event) => event.receipt === firstQuote.receipt)).toBe(false);
  });

  async function issueProject() {
    const project = await approvedProject();
    const official = await convertProject(project);
    const issuer = await actor.actor("admin");
    const accounting = await actor.actor("accounting");
    vi.stubEnv("CLIENTOPS_SALES_PROJECT_HANDOFF", "true");
    vi.stubEnv("CLIENTOPS_QUOTATION_HANDOFF", "true");
    const input = { id: official.quoteId, idempotencyKey: randomUUID() };
    const issued = await issueQuoteInTransaction(db, issuer, input);
    await expect(issueQuoteInTransaction(db, issuer, input)).resolves.toMatchObject({
      version: { id: issued.version.id },
    });
    const [receipt] = await sql(
      "select id from command_receipts where scope='quote.issue' and idempotency_key=$1",
      input.idempotencyKey,
    );
    return {
      project,
      official,
      accounting,
      issued,
      issuanceReceipt: receipt.id as string,
      read: () => readOnlySession(db, () => getSalesProject(actor.sales, project.briefId)),
    };
  }

  it("shows the exact project Accounting handoff and separate verified lock", async () => {
    const { official, accounting, issued, issuanceReceipt, read } = await issueProject();
    const waiting = await read();
    expect(waiting).toMatchObject({
      stage: "acceptance_required",
      next_owner: "Accounting",
      official_quote: { number: official.number, issued_version: issued.version.version_number },
      primary_action: {
        kind: "navigate",
        audience: "accounting",
        label: "Accounting review",
        url: `${origin}/api/quotation-acceptance?id=${official.quoteId}&version=${issued.version.id}`,
      },
      timeline: expect.arrayContaining([
        expect.objectContaining({
          kind: "quotation_issued",
          receipt: issuanceReceipt,
          label: "Quotation issued",
          at: new Date(issued.version.created_at).toISOString(),
        }),
      ]),
    });
    expect(waiting.job_sheet).toBeUndefined();
    expect(JSON.stringify(waiting)).not.toMatch(/"label":"[^"]*(?:sent|acceptance verified)/i);

    const proof = {
      kind: "purchase_order",
      reference: "INTERNAL-TEST-ACCEPTANCE-REFERENCE",
      verified: true,
    } as const;
    await expect(
      accountingInTransaction(db, accounting, official.quoteId, randomUUID(), proof),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const accepted = await accountingInTransaction(
      db,
      accounting,
      official.quoteId,
      issued.version.id,
      proof,
    );
    const replay = await accountingInTransaction(
      db,
      accounting,
      official.quoteId,
      issued.version.id,
      proof,
    );
    expect(replay).toMatchObject({ job_id: accepted.job_id, receipt: accepted.receipt });
    expect(accepted.receipt).not.toBe(official.receipt);
    expect(accepted.receipt).not.toBe(issuanceReceipt);
    expect(accepted.receipt).not.toBe(official.decision);
    expect(issuanceReceipt).not.toBe(official.decision);
    const [snapshot] = await sql(
      `select v.snapshot->>'accepted_at' accepted_at from quote_versions v
       join quotes q on q.accepted_version_id=v.id where q.id=$1`,
      official.quoteId,
    );
    await sql(
      "update quotes set accepted_at=accepted_at+interval '1 hour' where id=$1",
      official.quoteId,
    );
    const review = await read();
    expect(review).toMatchObject({
      stage: "accounting_review",
      job_sheet: { number: accepted.job_number, status: "accounting_review" },
      primary_action: { url: `/job-sheets/${accepted.job_id}` },
      last_receipt: { receipt: accepted.receipt, at: snapshot.accepted_at },
      timeline: expect.arrayContaining([
        expect.objectContaining({
          kind: "client_acceptance_verified",
          at: snapshot.accepted_at,
          receipt: accepted.receipt,
        }),
      ]),
    });
    expect(JSON.stringify(review)).not.toContain(proof.reference);

    const accountant = accounting.actor.profileId;
    await updateJobSheetHeader(
      accepted.job_id!,
      {
        accountingOwner: accountant,
        poNumber: "TEST-PO-01",
        noPoReason: null,
        clientOrder: null,
        billingInstructions: "INTERNAL-TEST-BILLING-INSTRUCTIONS",
      },
      accountant,
    );
    await expect(read()).resolves.toMatchObject({ stage: "accounting_review" });
    await expect(acceptJobSheet(accepted.job_id!, { accepted_by: accountant })).rejects.toThrow(
      /invoice date/i,
    );
    await sql(
      `insert into job_sheet_portions(job_sheet_id,name,amount,currency,status)
       values($1,'Historical portion',40,'USD','cancelled')`,
      accepted.job_id,
    );
    await sql(
      `update job_sheet_portions set target_invoice_date=current_date+7
       where job_sheet_id=$1 and status='planned'`,
      accepted.job_id,
    );
    await expect(read()).resolves.toMatchObject({ stage: "ready_for_accounting" });
    const lockedSheet = await acceptJobSheet(accepted.job_id!, { accepted_by: accountant });
    await expect(acceptJobSheet(accepted.job_id!, { accepted_by: accountant })).rejects.toThrow(
      /already accepted or locked/,
    );
    const issuedEvidence = await handoff.issuedRecord(db, official.quoteId);
    expect(issuedEvidence).toMatchObject({ valid: true });
    vi.spyOn(handoff, "issuedRecord").mockResolvedValueOnce({ ...issuedEvidence!, valid: false });
    const locked = await read();
    expect(locked).toMatchObject({
      stage: "accounting_accepted",
      job_sheet: { number: accepted.job_number, status: "accepted" },
      last_receipt: { receipt: accepted.receipt },
      timeline: expect.arrayContaining([
        expect.objectContaining({
          kind: "job_sheet_locked",
          at: new Date(lockedSheet.accepted_at!).toISOString(),
          receipt: null,
        }),
      ]),
    });
    expect(JSON.stringify(locked)).not.toContain("INTERNAL-TEST-BILLING-INSTRUCTIONS");
    expect(
      await sql(
        `select status,amount,currency,target_invoice_date from job_sheet_portions
         where job_sheet_id=$1 and status='cancelled'`,
        accepted.job_id,
      ),
    ).toEqual([{ status: "cancelled", amount: 40, currency: "USD", target_invoice_date: null }]);
    expect(
      await sql(
        `select
          (select count(*)::int from official_quotation_conversions where quote_id=$1) conversions,
          (select count(*)::int from quote_versions where quote_id=$1 and reason='issued') issued,
          (select count(*)::int from quote_versions where quote_id=$1 and reason='accepted') accepted,
          (select count(*)::int from job_sheets where quote_id=$1) jobs`,
        official.quoteId,
      ),
    ).toEqual([{ conversions: 1, issued: 1, accepted: 1, jobs: 1 }]);

    await sql(
      `insert into permission_overrides(profile_id,capability,effect,resource_type,resource_id,reason,granted_by)
       values($1,'job_sheets.view','deny','job_sheet',$2,'Disposable visibility check',$3)`,
      actor.owner,
      accepted.job_id,
      accountant,
    );
    const restricted = await read();
    expect(restricted).toMatchObject({ stage: "reconciliation_required", primary_action: null });
    expect(restricted.job_sheet).toBeUndefined();
    expect(restricted.timeline.some((event) => event.kind === "job_sheet_locked")).toBe(false);
    expect(JSON.stringify(restricted)).not.toContain(accepted.job_number);
  });

  it("withholds project handoff evidence when disabled or expired", async () => {
    const { official, read } = await issueProject();
    vi.stubEnv("CLIENTOPS_QUOTATION_HANDOFF", "false");
    await expect(read()).resolves.toMatchObject({
      stage: "acceptance_required",
      primary_action: null,
      timeline: expect.arrayContaining([expect.objectContaining({ kind: "quotation_issued" })]),
    });
    vi.stubEnv("CLIENTOPS_QUOTATION_HANDOFF", "true");
    await sql("update quotes set status='expired' where id=$1", official.quoteId);
    await expect(read()).resolves.toMatchObject({
      stage: "quotation_expired",
      primary_action: null,
    });
  });

  it("withholds incomplete project handoff evidence instead of suggesting a second job", async () => {
    const { accounting, official, issued, read } = await issueProject();
    const accepted = await accountingInTransaction(
      db,
      accounting,
      official.quoteId,
      issued.version.id,
      { kind: "client_email", reference: "Disposable client email", verified: true },
    );
    await sql("update command_receipts set result=result-'jobSheet' where id=$1", accepted.receipt);
    const result = await read();
    expect(result).toMatchObject({ stage: "reconciliation_required", primary_action: null });
    expect(result.job_sheet).toBeUndefined();
    expect(result.timeline.some((event) => event.kind === "client_acceptance_verified")).toBe(
      false,
    );
    expect(await sql("select id from job_sheets where quote_id=$1", official.quoteId)).toEqual([
      { id: accepted.job_id },
    ]);
  });

  it("withholds project handoff evidence for a sheet linked to a different account", async () => {
    const { accounting, official, issued, read } = await issueProject();
    const accepted = await accountingInTransaction(
      db,
      accounting,
      official.quoteId,
      issued.version.id,
      { kind: "client_email", reference: "Disposable client email", verified: true },
    );
    await expect(read()).resolves.toMatchObject({
      stage: "accounting_review",
      job_sheet: { number: accepted.job_number },
    });
    const [unrelated] = await sql(
      "insert into accounts(name,account_owner) values('Unrelated disposable account',$1) returning id",
      actor.owner,
    );
    await sql("update job_sheets set account_id=$1 where id=$2", unrelated.id, accepted.job_id);

    const result = await read();
    expect(result).toMatchObject({
      stage: "reconciliation_required",
      primary_action: null,
      attention: true,
    });
    expect(result.job_sheet).toBeUndefined();
    expect(result.timeline.some((event) => event.kind === "client_acceptance_verified")).toBe(
      false,
    );
    expect(JSON.stringify(result)).not.toContain(accepted.job_number);
  });

  it("rejects project handoff evidence for a mismatched issued snapshot", async () => {
    const { official, issued, issuanceReceipt, read } = await issueProject();
    const evidence = await handoff.issuedRecord(db, official.quoteId);
    expect(evidence).toMatchObject({ id: issued.version.id, matches: true });
    const compare = vi.spyOn(handoff, "issuedRecord");
    compare.mockResolvedValueOnce({ ...evidence!, matches: false });
    await expect(read()).resolves.toMatchObject({
      stage: "reconciliation_required",
      primary_action: null,
      official_quote: { issued_version: null },
    });
    compare.mockResolvedValueOnce({ ...evidence!, valid: false });
    await expect(read()).resolves.toMatchObject({
      stage: "quotation_expired",
      primary_action: null,
    });
    await expect(read()).resolves.toMatchObject({ stage: "acceptance_required" });
    await sql(
      "update command_receipts set result=jsonb_set(result,'{version,id}',to_jsonb($2::text)) where id=$1",
      issuanceReceipt,
      randomUUID(),
    );
    const legacy = await read();
    expect(legacy).toMatchObject({
      stage: "acceptance_required",
      timeline: expect.arrayContaining([
        expect.objectContaining({ kind: "quotation_issued", receipt: null }),
      ]),
    });
    expect(legacy.timeline.some((event) => event.receipt === issuanceReceipt)).toBe(false);
    expect(await sql("select id from job_sheets where quote_id=$1", official.quoteId)).toEqual([]);
  });

  it("shows saved, submitted and decided stages with distinct receipts, then advances on a fresh read", async () => {
    const p = await preparedProject();
    const saved = await reviewQuotation(p.owner, p.quote.review_id, "save");
    expect(saved).toMatchObject({
      status: "draft",
      briefId: p.briefId,
      offer: { reviewer_id: null, total: 3000, currency: "HKD" },
    });
    expect(saved.receipt).toEqual(expect.any(String));
    vi.stubEnv("CLIENTOPS_PRIVATE_QUOTATION_REVIEWER_DRAFTS", saved.quotationId!);

    const project = () => readOnlySession(db, () => getSalesProject(actor.sales, p.briefId));
    const initial = await project();
    expect(initial).toMatchObject({
      read_only: true,
      project: {
        id: p.briefId,
        company: expect.stringMatching(/^Disposable Atlas/),
        title: expect.stringMatching(/^Launch webinar/),
      },
      stage: "draft",
      stage_label: "Draft saved",
      next_owner: "You",
      waiting: false,
      attention: false,
      amount: { currency: "HKD", value: 3000 },
      reviewer: manager,
      manager_notes: null,
      last_receipt: {
        label: "Quotation draft saved",
        receipt: saved.receipt,
      },
    });
    expect(initial.primary_action).toEqual({
      kind: "open_review",
      label: "Review and submit for approval",
      url: origin + "/api/quotation-review?id=" + p.quote.review_id,
    });
    expect(initial.timeline.map((event) => event.label)).toEqual([
      "Campaign brief saved",
      "Quotation draft saved",
    ]);
    expect(initial.timeline[1].receipt).toBe(saved.receipt);

    const listed = await readOnlySession(db, () => listSalesProjects(actor.sales));
    expect(listed.items).toEqual([
      expect.objectContaining({
        id: p.briefId,
        stage: "draft",
        stage_label: "Draft saved",
        amount: { currency: "HKD", value: 3000 },
      }),
    ]);
    await expect(
      readOnlySession(db, () => getSalesProject(actor.other, p.briefId)),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      readOnlySession(db, () => getSalesProject(managerAuth, p.briefId)),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const queueBefore = await readOnlySession(db, () =>
      listAssignedQuotationReviews(p.owner, manager),
    );
    expect(queueBefore.pending).toEqual([]);
    expect(queueBefore.decided).toEqual([]);
    expect(
      (await readOnlySession(db, () => listAssignedQuotationReviews(p.owner, otherManager)))
        .pending,
    ).toEqual([]);

    await sql(
      "update sales_quotation_reviews set expires_at=now()-interval '1 hour' where id=$1",
      p.quote.review_id,
    );
    const reopened = await project();
    expect(reopened.primary_action).toEqual(initial.primary_action);
    const preview = await reviewQuotation(p.owner, p.quote.review_id);
    expect(preview.assignedSubmission?.reviewerId).toBe(manager);
    const confirmation = {
      ...preview.assignedSubmission!,
      expires: Date.now() + 60_000,
    };
    await expect(
      reviewQuotation(p.owner, p.quote.review_id, "submit-assigned", {
        ...confirmation,
        reviewerId: otherManager,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const submitted = await reviewQuotation(
      p.owner,
      p.quote.review_id,
      "submit-assigned",
      confirmation,
    );
    expect(submitted.status).toBe("pending_manager");
    expect(submitted.submissionReceipt).toEqual(expect.any(String));
    expect(submitted.submissionReceipt).not.toBe(saved.receipt);

    const pending = await project();
    expect(pending).toMatchObject({
      stage: "pending_manager",
      stage_label: "Submitted for approval",
      next_owner: manager,
      reviewer: manager,
      waiting: true,
      attention: false,
      primary_action: null,
      last_receipt: {
        label: "Submitted for manager approval",
        receipt: submitted.submissionReceipt,
      },
    });
    expect(pending.timeline.map((event) => event.label)).toEqual([
      "Campaign brief saved",
      "Quotation draft saved",
      "Submitted for manager approval",
    ]);
    expect(pending.timeline.at(-1)?.receipt).toBe(submitted.submissionReceipt);

    const pendingQueue = await readOnlySession(db, () =>
      listAssignedQuotationReviews(p.owner, manager),
    );
    expect(pendingQueue.pending).toEqual([
      expect.objectContaining({
        status: "pending_manager",
        currency: "HKD",
        total: 3000,
        business_unit: "fimmick",
        submission_receipt: submitted.submissionReceipt,
        decision_receipt: null,
        decision_at: null,
        notes: null,
        review_url: origin + "/api/quotation-approval?id=" + saved.quotationId,
      }),
    ]);
    expect(pendingQueue.decided).toEqual([]);

    const managerView = await managerQuotation(manager, saved.quotationId!);
    expect(managerView.status).toBe("pending_manager");
    const decision = await managerQuotation(manager, saved.quotationId!, {
      action: "approve",
      digest: managerView.digest,
      notes: "Approved for the UAT run",
    });
    expect(decision.status).toBe("approved");
    expect(decision.decisionReceipt).toEqual(expect.any(String));
    expect(decision.decisionReceipt).not.toBe(submitted.submissionReceipt);

    const approved = await project();
    expect(approved).toMatchObject({
      stage: "approved",
      stage_label: "Approved by manager",
      next_owner: "You",
      waiting: false,
      attention: false,
      manager_notes: "Approved for the UAT run",
      last_receipt: {
        label: "Approved by manager",
        receipt: decision.decisionReceipt,
      },
      primary_action: null,
    });
    expect(approved.timeline.map((event) => [event.kind, event.receipt])).toEqual([
      ["brief_saved", expect.any(String)],
      ["draft_saved", saved.receipt],
      ["submitted", submitted.submissionReceipt],
      ["approved", decision.decisionReceipt],
    ]);
    expect(approved.timeline.slice(-2).map((event) => event.receipt)).not.toEqual([
      submitted.submissionReceipt,
      submitted.submissionReceipt,
    ]);

    const decidedQueue = await readOnlySession(db, () =>
      listAssignedQuotationReviews(p.owner, manager),
    );
    expect(decidedQueue.pending).toEqual([]);
    expect(decidedQueue.decided).toEqual([
      expect.objectContaining({
        status: "approved",
        submission_receipt: submitted.submissionReceipt,
        decision_receipt: decision.decisionReceipt,
        notes: "Approved for the UAT run",
      }),
    ]);
    const replay = await managerQuotation(manager, saved.quotationId!, {
      action: "approve",
      digest: managerView.digest,
      notes: "Approved for the UAT run",
    });
    expect(replay.decisionReceipt).toBe(decision.decisionReceipt);
    expect(
      await sql(
        `select count(*)::int count from command_receipts
         where actor_id=$1 and scope='sales.quotation.decision' and idempotency_key=$2`,
        manager,
        saved.quotationId,
      ),
    ).toEqual([{ count: 1 }]);
    expect(
      await sql(
        `select
          (select count(*)::int from quotes where created_by=$1) quotes,
          (select count(*)::int from job_sheets where sales_owner=$1) jobs,
          (select count(*)::int from sales_quotation_drafts where owner_id=$1) drafts`,
        p.owner,
      ),
    ).toEqual([{ quotes: 0, jobs: 0, drafts: 1 }]);
  });

  it("reissues an expired review only while its source and reviewer still match", async () => {
    const p = await preparedProject();
    await sql(
      "update sales_quotation_reviews set expires_at=now()-interval '1 minute' where id=$1",
      p.quote.review_id,
    );
    const project = () => readOnlySession(db, () => getSalesProject(actor.sales, p.briefId));
    const expired = await project();
    expect(expired).toMatchObject({
      stage: "review_expired",
      stage_label: "Quotation review expired",
      attention: true,
      waiting: false,
      last_receipt: { label: "Campaign brief saved" },
      primary_action: {
        kind: "refresh_review",
        label: "Prepare fresh quotation review",
      },
    });
    const fresh = await reissueExpiredQuotationReview(p.owner, p.briefId);
    expect(fresh.reviewId).not.toBe(p.quote.review_id);
    expect(fresh.reviewUrl).toBe(origin + "/api/quotation-review?id=" + fresh.reviewId);
    expect(
      await sql(
        `select id,state,sealed is null empty from sales_quotation_reviews
         where owner_id=$1 and brief_id=$2 order by created_at,id`,
        p.owner,
        p.briefId,
      ),
    ).toEqual([
      { id: p.quote.review_id, state: "superseded", empty: true },
      { id: fresh.reviewId, state: "pending", empty: false },
    ]);
    const ready = await project();
    expect(ready).toMatchObject({
      stage: "review_ready",
      stage_label: "Quotation review ready",
      attention: false,
      primary_action: {
        kind: "open_review",
        label: "Review quotation draft",
        url: fresh.reviewUrl,
      },
    });

    await sql(
      "update sales_quotation_reviews set expires_at=now()-interval '1 minute' where id=$1",
      fresh.reviewId,
    );
    await sql(
      `update sales_campaign_briefs
       set brief=jsonb_set(brief,'{deliverables}',to_jsonb('Changed scope'::text))
       where id=$1`,
      p.briefId,
    );
    const changed = await project();
    expect(changed.primary_action).toBeNull();
    expect(changed.next_step).toMatch(/no longer matches|expired/i);
    await expect(reissueExpiredQuotationReview(p.owner, p.briefId)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("withholds a stale expired review when the assigned reviewer changes", async () => {
    const p = await preparedProject();
    await sql(
      "update sales_quotation_reviews set expires_at=now()-interval '1 minute' where id=$1",
      p.quote.review_id,
    );
    await sql("update profiles set manager_profile_id=$1 where id=$2", otherManager, p.owner);
    const project = () => readOnlySession(db, () => getSalesProject(actor.sales, p.briefId));
    const changed = await project();
    expect(changed).toMatchObject({
      stage: "review_expired",
      attention: true,
      primary_action: null,
    });
    expect(changed.next_step).toMatch(/no longer matches/i);
    await expect(reissueExpiredQuotationReview(p.owner, p.briefId)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("withholds the refresh action when repricing no longer matches the expired offer", async () => {
    await sql("update profiles set manager_profile_id=$1 where id=$2", manager, actor.owner);
    const p = await preparedProject();
    await sql(
      "update sales_quotation_reviews set expires_at=now()-interval '1 minute' where id=$1",
      p.quote.review_id,
    );
    await sql("update profiles set name='Renamed manager' where id=$1", manager);
    const project = await readOnlySession(db, () => getSalesProject(actor.sales, p.briefId));
    expect(project.primary_action).toBeNull();
    expect(project.next_step).toMatch(/no longer matches/i);
    await expect(reissueExpiredQuotationReview(p.owner, p.briefId)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("keeps another brief's expired preparation recoverable while preparing a second brief", async () => {
    await sql("update profiles set manager_profile_id=$1 where id=$2", manager, actor.owner);
    const old = await preparedProject();
    const first = await preparedProject();
    await sql(
      "update sales_quotation_reviews set expires_at=now()-interval '3 hours' where id=$1",
      old.quote.review_id,
    );
    await sql(
      "update sales_quotation_reviews set expires_at=now()-interval '1 minute' where id=$1",
      first.quote.review_id,
    );
    const before = await readOnlySession(db, () => getSalesProject(actor.sales, first.briefId));
    expect(before.primary_action?.kind).toBe("refresh_review");
    await preparedProject();
    expect(
      await sql("select id from sales_quotation_reviews where id=$1", old.quote.review_id),
    ).toEqual([]);
    const after = await readOnlySession(db, () => getSalesProject(actor.sales, first.briefId));
    expect(after.stage).toBe("review_expired");
    expect(after.primary_action?.kind).toBe("refresh_review");
    await expect(reissueExpiredQuotationReview(first.owner, first.briefId)).resolves.toMatchObject({
      reviewId: expect.any(String),
    });
  });

  it("distinguishes an ordinary line manager from a pilot-only reviewer", async () => {
    await sql("update profiles set manager_profile_id=$1 where id=$2", manager, actor.owner);
    const project = await preparedProject();
    const pilot = randomUUID();
    vi.stubEnv("CLIENTOPS_QUOTATION_PILOT_BRIEF", pilot);
    const submit = () => reviewQuotation(project.owner, project.quote.review_id, "submit");
    const submitted = await submit();
    expect(submitted.submissionReceipt).toEqual(expect.any(String));
    expect(submitted.submissionReceipt).not.toBe(submitted.receipt);
    expect((await submit()).submissionReceipt).toBe(submitted.submissionReceipt);
    const queue = (brief: string) =>
      readOnlySession(db, () => listAssignedQuotationReviews(project.owner, manager, brief));
    const view = (brief: string) =>
      managerQuotation(manager, submitted.quotationId!, undefined, brief);
    expect((await queue(pilot)).pending_total).toBe(1);
    expect((await view(pilot)).status).toBe("pending_manager");

    await sql("update profiles set manager_profile_id=null where id=$1", actor.owner);
    vi.stubEnv("CLIENTOPS_QUOTATION_PILOT_BRIEF", project.briefId);
    expect((await queue(pilot)).pending_total).toBe(0);
    await expect(view(pilot)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await queue(project.briefId)).pending_total).toBe(1);
    expect((await view(project.briefId)).status).toBe("pending_manager");
  });

  it("submits a saved draft after the preparation expires and records a submission receipt", async () => {
    await sql("update profiles set manager_profile_id=$1 where id=$2", manager, actor.owner);
    const p = await preparedProject();
    const saved = await reviewQuotation(p.owner, p.quote.review_id, "save");
    await sql(
      "update sales_quotation_reviews set expires_at=now()-interval '1 hour' where id=$1",
      p.quote.review_id,
    );
    const submitted = await reviewQuotation(p.owner, p.quote.review_id, "submit");
    expect(submitted.status).toBe("pending_manager");
    expect(submitted.submissionReceipt).toEqual(expect.any(String));
    expect(submitted.submissionReceipt).not.toBe(saved.receipt);
    const project = await readOnlySession(db, () => getSalesProject(actor.sales, p.briefId));
    expect(project.stage).toBe("pending_manager");
    expect(project.last_receipt?.receipt).toBe(submitted.submissionReceipt);
  });

  it("does not treat unverified quotation evidence as a missing draft", async () => {
    await sql("update profiles set manager_profile_id=$1 where id=$2", manager, actor.owner);
    const p = await preparedProject();
    await reviewQuotation(p.owner, p.quote.review_id, "save");
    const saved = await reviewQuotation(p.owner, p.quote.review_id, "submit");
    expect(saved.status).toBe("pending_manager");
    const preview = await managerQuotation(manager, saved.quotationId!);
    const decided = await managerQuotation(manager, saved.quotationId!, {
      action: "approve",
      digest: preview.digest,
      notes: "Checked",
    });
    await sql(
      "update command_receipts set result=result-'status' where id=$1",
      decided.decisionReceipt,
    );
    const project = await readOnlySession(db, () => getSalesProject(actor.sales, p.briefId));
    const listed = await readOnlySession(db, () => listSalesProjects(actor.sales));
    expect(project.attention).toBe(true);
    expect(project.next_step).toMatch(/could not be verified/);
    expect(project.stage_label).toBe("Quotation evidence needs review");
    expect(listed.items[0]?.stage_label).toBe("Quotation evidence needs review");
  });

  it("reads pending quotation reviews without an extra query per review", async () => {
    await sql("update profiles set manager_profile_id=$1 where id=$2", manager, actor.owner);
    const addPending = async () => {
      const project = await preparedProject();
      await reviewQuotation(project.owner, project.quote.review_id, "save");
      await reviewQuotation(project.owner, project.quote.review_id, "submit");
    };
    const first = await preparedProject();
    await reviewQuotation(first.owner, first.quote.review_id, "save");
    await reviewQuotation(first.owner, first.quote.review_id, "submit");
    const oneSpy = vi.spyOn(db, "query");
    const one = await readOnlySession(db, () => listAssignedQuotationReviews(first.owner, manager));
    const oneCount = oneSpy.mock.calls.length;
    oneSpy.mockRestore();
    expect(one.pending).toHaveLength(1);
    expect(one.pending_total).toBe(1);

    for (let index = 1; index < 26; index++) await addPending();
    const queue = (page: number) =>
      readOnlySession(db, () =>
        listAssignedQuotationReviews(first.owner, manager, undefined, {
          pendingPage: page,
          decidedPage: page,
        }),
      );
    const manySpy = vi.spyOn(db, "query");
    const pending = await queue(1);
    const manyCount = manySpy.mock.calls.length;
    manySpy.mockRestore();
    expect(manyCount).toBeLessThanOrEqual(oneCount + 2);
    expect(pending.pending_total).toBe(26);
    expect(pending.pending).toHaveLength(25);
    const last = await queue(2);
    expect(last.pending).toHaveLength(1);
    const reviews = [...pending.pending, ...last.pending];
    expect(new Set(reviews.map((review) => review.id)).size).toBe(26);

    const projects = await readOnlySession(db, () => listSalesProjects(actor.sales));
    const remaining = await readOnlySession(db, () => listSalesProjects(actor.sales, 2));
    expect(projects.total).toBe(26);
    expect(projects.items).toHaveLength(25);
    expect(remaining.items).toHaveLength(1);
    expect(new Set([...projects.items, ...remaining.items].map((item) => item.id)).size).toBe(26);

    for (const review of reviews) {
      const { digest } = await managerQuotation(manager, review.id);
      await managerQuotation(manager, review.id, { action: "approve", digest, notes: "" });
    }
    const decided = await queue(1);
    const finalPage = await queue(2);
    expect(finalPage.pending_total).toBe(0);
    expect(finalPage.pending_page).toBe(1);
    expect(finalPage.decided_total).toBe(26);
    expect(finalPage.decided).toHaveLength(1);
    expect(new Set([...decided.decided, ...finalPage.decided].map((item) => item.id))).toEqual(
      new Set(reviews.map((item) => item.id)),
    );
  }, 60_000);
});
