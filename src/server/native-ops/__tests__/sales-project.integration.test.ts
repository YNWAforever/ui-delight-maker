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
import {
  clientSessionActors,
  clientSessionPool,
  readOnlySession,
  sessionTestTransaction,
} from "@/server/mcp/__tests__/client-session-fixture";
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

  async function preparedProject() {
    const owner = actor.sales.actor.profileId;
    const suffix = randomUUID().slice(0, 8);
    const lead = await prepareLeadDraft(owner, {
      company: "Disposable Atlas " + suffix,
      source: "email",
      enquiry: "Plan a launch webinar",
      next_step: "Confirm the date",
    });
    const savedLead = await reviewLeadDraft(owner, lead.review_id, "save");
    const brief = await prepareCampaignBrief(owner, {
      lead_receipt: savedLead.receipt!,
      title: "Launch webinar " + suffix,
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
          unit_price: 3000,
          discount: 0,
          reason: "UAT disposable rate",
        },
      ],
    });
    return { owner, briefId: briefRow.id as string, quote };
  }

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
});
