import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import {
  loadClientSessionCatalog,
  matchClientSessionCatalog,
} from "../client-session-directory.server";
import { readPrivateSalesEvidence, verifyPrivateSalesStep } from "../client-session-private.server";
import type { ClientSessionEvidence } from "../client-session-evidence.types";
import {
  clientSessionActors,
  clientSessionPool,
} from "@/server/mcp/__tests__/client-session-fixture";
import * as access from "@/server/mcp/lead-draft-access.server";
import * as database from "@/server/db/neon.server";
import { prepareLeadDraft, reviewLeadDraft } from "@/server/commands/lead-draft.server";
import { prepareCampaignBrief, reviewCampaignBrief } from "@/server/commands/campaign-brief.server";
import {
  prepareQuotation,
  reviewQuotation,
  managerQuotation,
} from "@/server/commands/quotation-draft.server";
import { conversion } from "@/server/commands/official-quotation.server";

const reviewId = (url: string) => new URL(url).searchParams.get("id")!;

describe.runIf(Boolean(process.env.DATABASE_TEST_URL))("private client sessions", () => {
  let pool: Pool,
    db: PoolClient,
    f: Awaited<ReturnType<typeof clientSessionActors>>,
    manager: string;
  beforeAll(async () => {
    pool = await clientSessionPool();
  }, 60000);
  beforeEach(async () => {
    db = await pool.connect();
    await db.query("begin");
    f = await clientSessionActors(db);
    manager = (await f.actor("manager")).actor.profileId;
    await db.query("update profiles set manager_profile_id=$1 where id=$2", [manager, f.owner]);
    vi.stubEnv("CLIENTOPS_OFFICIAL_QUOTATIONS", "true");
    // Keep real command writes and session reads on this test's rollback connection.
    vi.spyOn(database, "transaction").mockImplementation((work) => work(db));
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

  const catalog = (ctx = f.sales) => loadClientSessionCatalog(ctx, db, f.day);
  async function read(ctx = f.sales) {
    return readPrivateSalesEvidence(ctx, db, f.day, await catalog(ctx));
  }
  async function find(title: string) {
    const item = (await read()).find((e) => e.work.title === title);
    if (!item) throw Error("Expected authorized work");
    return item;
  }
  function check(item: ClientSessionEvidence, review_id: string, receipt?: string) {
    return verifyPrivateSalesStep(
      f.sales,
      db,
      f.day,
      item.work,
      item.step!,
      { review_id },
      receipt,
    );
  }
  async function lead(company = "Disposable Pier") {
    const preview = await prepareLeadDraft(f.owner, {
      company,
      source: "email",
      enquiry: "Plan event",
      next_step: "Agree scope",
    });
    const id = reviewId(preview.review_url);
    const { receipt } = await reviewLeadDraft(f.owner, id, "save");
    return { id, receipt: receipt!, item: await find(company) };
  }
  function previewBrief(lead_receipt: string, title: string) {
    return prepareCampaignBrief(f.owner, {
      lead_receipt,
      title,
      objective: "Registrations",
      audience: "Subscribers",
      deliverables: "One invitation",
      timeline: "January",
      kpis: "Attendance",
      budget: "Unknown",
      email_subject: "Webinar",
      email_body: "Register here",
      whatsapp_message: "Sign up",
      reminders: "One",
      registration_plan: "Form",
      attendance_plan: "Check in",
      open_questions: "Date",
    });
  }
  async function brief(lead_receipt: string, title = "January webinar") {
    const preview = await previewBrief(lead_receipt, title);
    const id = reviewId(preview.review_url);
    const { receipt } = await reviewCampaignBrief(f.owner, id, "save");
    return { id, receipt: receipt!, item: await find(title) };
  }
  function previewQuote(campaign_receipt: string, rate_id?: string) {
    return prepareQuotation(f.owner, {
      campaign_receipt,
      business_unit: "fimmick",
      currency: "HKD",
      valid_days: 30,
      payment_terms: "On delivery",
      rights: "One event",
      exclusions: "No sending",
      lines: [
        {
          service: "Copy",
          description: "Invitation",
          quantity: 1,
          unit_price: 3000,
          discount: 0,
          reason: "Private price",
          ...(rate_id && { rate_id }),
        },
      ],
    });
  }
  async function quote() {
    const source = await brief((await lead()).receipt);
    const preview = await previewQuote(source.receipt);
    const id = reviewId(preview.review_url);
    const pending = await find(source.item.work.title);
    expect(pending.step?.link?.url).toBe(preview.review_url);
    expect(pending.step?.expectation).toEqual({ review_id: id });
    expect((await check(pending, id)).outcome).toBe("unverified");
    const saved = await reviewQuotation(f.owner, id, "save");
    const item = await find("Private quotation");
    return { id, saved, item, source, pending };
  }

  it("pins each lead save to its own review and receipt, then follows only that lead's saved brief", async () => {
    const a = await lead(),
      b = await lead("Disposable Harbour");
    const saved = { ...a.item, step: { ...a.item.step!, action: "lead_draft" as const } };
    expect(await check(saved, a.id, a.receipt)).toMatchObject({
      outcome: "verified",
      evidence: { receipt: a.receipt, resulting_stage: "saved" },
    });
    expect((await check(saved, b.id, b.receipt)).outcome).toBe("unverified");
    expect((await check(saved, a.id, b.receipt)).outcome).toBe("unverified");
    expect(a.item.step?.call).toEqual({
      name: "prepare_campaign_brief",
      arguments: { lead_receipt: a.receipt },
    });
    const one = await brief(a.receipt),
      two = await brief(a.receipt, "February workshop");
    expect(one.item.work.reference).not.toBe(two.item.work.reference);
    for (const child of [one, two]) {
      expect(child.item.work).toMatchObject({ kind: "brief", stage: "saved", date: f.day.date });
      expect(child.item.step?.call).toEqual({
        name: "prepare_quotation_draft",
        arguments: { campaign_receipt: child.receipt },
      });
      expect(await check(a.item, child.id, child.receipt)).toMatchObject({
        outcome: "verified",
        evidence: { receipt: child.receipt },
      });
      expect((await check(b.item, child.id, child.receipt)).outcome).toBe("unverified");
    }
    expect((await check(a.item, two.id, one.receipt)).outcome).toBe("unverified");
    const c = await catalog();
    const node = c.nodes.get(one.item.work.reference)!;
    if (node.locator.source !== "brief") throw Error("Expected brief");
    node.locator.receiptId = "";
    const items = await readPrivateSalesEvidence(f.sales, db, f.day, c);
    const missing = items.find((e) => e.work.reference === node.reference);
    expect(missing?.step?.call).toBeUndefined();
    expect(missing?.step).toMatchObject({
      action: "read_only",
      reason: expect.stringMatching(/\?$/),
    });
  });

  it("withholds a quotation review exactly when its catalogue rate stops matching", async () => {
    const rate = randomUUID();
    await db.query(
      "insert into pricing_templates(id,service,currency,unit_price,active) values($1,'Copy','HKD',3000,true)",
      [rate],
    );
    const source = await brief((await lead()).receipt);
    const preview = await previewQuote(source.receipt, rate);
    const id = reviewId(preview.review_url);
    const open = async () => ({
      offered: (await find(source.item.work.title)).step?.link?.url === preview.review_url,
      accepted: await reviewQuotation(f.owner, id).then(
        () => true,
        () => false,
      ),
    });
    expect(await open()).toEqual({ offered: true, accepted: true });
    for (const change of [
      "service='Artwork'",
      "currency='USD'",
      "unit_price=2000",
      "active=false",
    ]) {
      await db.query("savepoint rate_change");
      await db.query(`update pricing_templates set ${change} where id=$1`, [rate]);
      expect(await open(), change).toEqual({ offered: false, accepted: false });
      await db.query("rollback to savepoint rate_change");
    }
    await db.query("update pricing_templates set service=' COPY ' where id=$1", [rate]);
    expect(await open()).toEqual({ offered: true, accepted: true });
  });

  it("separates the exact draft save, manager submission, decision and official conversion", async () => {
    const { id, saved, item, source, pending } = await quote();
    expect(item.work).toMatchObject({ kind: "quotation", stage: "draft" });
    expect(item.step).toMatchObject({
      action: "quotation_submission",
      amount: { currency: "HKD", value: 3000 },
      link: { audience: "you" },
    });
    expect((await find(source.item.work.title)).step?.call).toBeUndefined();
    expect(await check(pending, id, saved.receipt)).toMatchObject({
      outcome: "verified",
      evidence: { resulting_stage: "draft", receipt: saved.receipt },
    });
    expect((await check(pending, randomUUID(), saved.receipt)).outcome).toBe("unverified");
    expect((await check(item, id, saved.receipt)).outcome).toBe("unverified");
    const submitted = await reviewQuotation(f.owner, id, "submit");
    expect(submitted.receipt).toBe(saved.receipt);
    expect(submitted.submissionReceipt).toEqual(expect.any(String));
    expect(submitted.submissionReceipt).not.toBe(saved.receipt);
    expect((await check(item, id, saved.receipt)).outcome).toBe("unverified");
    expect(await check(item, id, submitted.submissionReceipt!)).toMatchObject({
      outcome: "verified",
      evidence: { resulting_stage: "pending_manager" },
    });
    const waiting = await find("Private quotation");
    expect(waiting.step).toMatchObject({ owner: "Manager", action: "waiting" });
    expect(waiting.step?.call).toBeUndefined();
    const draft = saved.quotationId!;
    const { digest } = await managerQuotation(manager, draft);
    const approval = await managerQuotation(manager, draft, {
      digest,
      action: "approve",
      notes: "",
    });
    expect((await check(waiting, id, saved.receipt)).outcome).toBe("unverified");
    expect((await check(waiting, id, approval.decisionReceipt!)).outcome).toBe("verified");
    expect((await check(item, id, submitted.submissionReceipt!)).evidence?.resulting_stage).toBe(
      "approved_internally",
    );
    expect((await check(item, id, saved.receipt)).outcome).toBe("unverified");
    const approved = await find("Private quotation");
    expect(approved.step?.link?.url).toContain("/api/quotation-conversion?");
    expect((await check(approved, id, approval.decisionReceipt!)).outcome).not.toBe("verified");
    const view = await conversion(f.owner, draft);
    const converted = await conversion(f.owner, draft, {
      digest: view.digest,
      expires: Date.now() + 60000,
    });
    const items = await read();
    expect(items.every((e) => e.actionReferences.length === 0)).toBe(true);
    const quotes = items.filter((e) => e.work.kind === "quotation");
    expect(quotes).toHaveLength(1);
    expect(quotes[0].locator).toMatchObject({ source: "quote", privateQuoteId: draft });
    expect(quotes[0].work).toMatchObject({ stage: "converted", next_owner: "Authorized issuer" });
    expect(matchClientSessionCatalog(await catalog(), item.work.reference).matches).toEqual([
      quotes[0].work.reference,
    ]);
    expect(await check(approved, id, converted.receipt)).toMatchObject({
      outcome: "verified",
      evidence: { resulting_stage: "converted", receipt: converted.receipt },
    });
    expect((await check(approved, id, saved.receipt)).outcome).toBe("unverified");
    const official = quotes[0].locator;
    if (official.source !== "quote") throw Error("Expected official quote");
    f.sales.overrides.push({
      profileId: f.owner,
      capability: "leads.view",
      effect: "deny",
      resourceType: "lead",
      resourceId: official.leadId!,
    });
    expect((await read()).filter((e) => e.work.kind === "quotation")).toEqual([]);
    expect((await check(approved, id, converted.receipt)).outcome).toBe("unavailable");
  });

  it("withholds a reassigned manager action and verifies changes separately from submission", async () => {
    const { id, saved, item, source } = await quote();
    await reviewQuotation(f.owner, id, "submit");
    await db.query("update profiles set manager_profile_id=null where id=$1", [f.owner]);
    expect((await find(item.work.title)).step?.link).toBeUndefined();
    expect((await check(item, id, saved.receipt)).outcome).not.toBe("verified");
    await db.query("update profiles set manager_profile_id=$1 where id=$2", [manager, f.owner]);
    const draft = saved.quotationId!;
    const { digest } = await managerQuotation(manager, draft);
    await managerQuotation(manager, draft, { digest, action: "reject", notes: "Secret feedback" });
    const changes = await find(item.work.title);
    expect(changes.work.stage).toBe("changes_requested");
    expect(changes.step?.call?.arguments).toEqual({ campaign_receipt: source.receipt });
    expect((await read()).filter((e) => e.step?.action === "prepare_quotation_draft")).toHaveLength(
      1,
    );
    expect((await check(changes, id, saved.receipt)).outcome).toBe("unverified");
    expect(JSON.stringify(await read())).not.toContain("Secret feedback");
  });

  async function rejectQuote(receipt: string) {
    const id = reviewId((await previewQuote(receipt)).review_url);
    const saved = await reviewQuotation(f.owner, id, "submit");
    const draft = saved.quotationId!;
    const { digest } = await managerQuotation(manager, draft);
    await managerQuotation(manager, draft, { digest, action: "reject", notes: "Revise scope" });
    const item = (await read()).find((row) => row.locator.id === draft)!;
    return { id, receipt: saved.receipt!, item };
  }

  it("verifies only the immediate successor of the selected rejected quotation", async () => {
    const source = await brief((await lead()).receipt);
    const first = await rejectQuote(source.receipt);
    const second = await rejectQuote(source.receipt);
    expect((await check(second.item, first.id, first.receipt)).outcome).toBe("unverified");
    expect(second.item.step?.call?.name).toBe("prepare_quotation_draft");
    const next = reviewId((await previewQuote(source.receipt)).review_url);
    expect((await check(second.item, next)).outcome).toBe("unverified");
    const saved = await reviewQuotation(f.owner, next, "save");
    expect((await check(first.item, next, saved.receipt)).outcome).toBe("unverified");
    expect((await check(second.item, next, first.receipt)).outcome).toBe("unverified");
    expect(await check(second.item, next, saved.receipt)).toMatchObject({
      outcome: "verified",
      evidence: { receipt: saved.receipt, resulting_stage: "draft" },
    });
  });

  it("blocks both new and revised quotations without an active business-unit template", async () => {
    const parent = await lead();
    const fresh = await brief(parent.receipt);
    const prior = await brief(parent.receipt, "Workshop");
    const rejected = await rejectQuote(prior.receipt);
    expect(rejected.item.step?.call?.name).toBe("prepare_quotation_draft");
    await db.query(
      "update quote_templates set active=false where active and business_unit is not null",
    );
    const items = await read();
    for (const target of [fresh.item, rejected.item]) {
      const step = items.find((e) => e.work.reference === target.work.reference)?.step;
      expect(step?.call).toBeUndefined();
      expect(step).toMatchObject({
        action: "read_only",
        reason: expect.stringMatching(/template/i),
      });
    }
  });

  it("propagates a catalogue failure before offering a quotation on a saved brief", async () => {
    await brief((await lead()).receipt);
    const connection: database.Queryable = {
      query(sql, values) {
        if (sql.includes("from pricing_templates")) throw Error("Catalogue unavailable");
        return (db as database.Queryable).query(sql, values);
      },
    };
    await expect(
      readPrivateSalesEvidence(f.sales, connection, f.day, await catalog()),
    ).rejects.toThrow("Catalogue unavailable");
  });

  it("keeps a pending brief pinned to the current review and blocks an expired draft submission", async () => {
    const { item } = await quote();
    const later = new Date(Date.now() + 7200000).toISOString();
    const expired = await readPrivateSalesEvidence(
      f.sales,
      db,
      { ...f.day, now: later },
      await catalog(),
    );
    expect(
      expired.find((e) => e.work.reference === item.work.reference)?.step?.link,
    ).toBeUndefined();
    const second = await lead("Disposable Bay");
    const preview = await previewBrief(second.receipt, "March");
    const pending = await find(second.item.work.title);
    expect(pending.step?.link?.url).toBe(preview.review_url);
    const afterExpiry = await readPrivateSalesEvidence(
      f.sales,
      db,
      { ...f.day, now: later },
      await catalog(),
    );
    expect(
      afterExpiry.find((e) => e.work.reference === pending.work.reference)?.step?.link,
    ).toBeUndefined();
    const replacement = await brief(second.receipt, "April");
    expect((await check(pending, replacement.id, replacement.receipt)).outcome).toBe("unverified");
    expect((await check(pending, reviewId(preview.review_url), replacement.receipt)).outcome).toBe(
      "unverified",
    );
  });

  it("pauses a changed quotation preview without suggesting a replacement or writing a draft", async () => {
    const source = await brief((await lead()).receipt);
    const preview = await previewQuote(source.receipt);
    expect((await find(source.item.work.title)).step?.link?.url).toBe(preview.review_url);
    await db.query("update profiles set name='New display name' where id=$1", [manager]);
    const stale = await find(source.item.work.title);
    expect(stale.step).toBeNull();
    expect((await read()).some((e) => e.work.kind === "quotation")).toBe(false);
  });

  it("fails closed for lost scope and propagates incomplete sources", async () => {
    const a = await lead();
    const b = await brief(a.receipt);
    const earlier = await catalog();
    const reproject = () => readPrivateSalesEvidence(f.sales, db, f.day, earlier);
    expect(await read(f.other)).toEqual([]);
    f.sales.overrides.push({
      profileId: f.owner,
      capability: "leads.view",
      effect: "deny",
      resourceType: "sales_lead_draft",
      resourceId: a.item.locator.id,
    });
    expect(await read()).toEqual([]);
    expect(await reproject()).toEqual([]);
    expect((await check(a.item, b.id, b.receipt)).outcome).toBe("unavailable");
    f.sales.overrides.pop();
    f.sales.overrides.push({ profileId: f.owner, capability: "leads.create", effect: "deny" });
    expect(await read()).toEqual([]);
    f.sales.overrides.pop();
    vi.stubEnv("CLIENTOPS_LEAD_DRAFT_CLIENT", "d".repeat(64));
    expect(await read()).toEqual([]);
    vi.stubEnv("CLIENTOPS_LEAD_DRAFT_CLIENT", "c".repeat(64));
    vi.mocked(access.leadConsent).mockResolvedValue("e".repeat(64));
    expect(await read()).toEqual([]);
    expect(await reproject()).toEqual([]);
    vi.mocked(access.leadConsent).mockRejectedValue(Error("Consent unavailable"));
    await expect(read()).rejects.toThrow();
    await expect(check(a.item, b.id, b.receipt)).rejects.toThrow();
  });
});
