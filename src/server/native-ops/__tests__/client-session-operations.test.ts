import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import type { Queryable } from "@/server/db/neon.server";
import {
  clientSessionActors,
  clientSessionPool,
  readOnlySession,
  sessionTestTransaction,
} from "@/server/mcp/__tests__/client-session-fixture";
import { loadClientSessionCatalog } from "../client-session-directory.server";
import { refFor } from "../briefing-access.server";
import type { ClientSessionEvidence } from "../client-session-evidence.types";
import { readCommercialSalesEvidence } from "../client-session-commercial.server";
import {
  readOperationsSalesEvidence,
  verifyOperationsSalesStep,
} from "../client-session-operations.server";
import { linkHistoricalCallback } from "@/server/commands/campaign-callbacks.server";
import { prepareOutcome, reviewOutcome } from "@/server/commands/callback-outcomes.server";
import { prepareMessages, reviewMessages } from "@/server/commands/message-review.server";

describe.runIf(Boolean(process.env.DATABASE_TEST_URL))("operations client sessions", () => {
  let pool: Pool, db: PoolClient, f: Awaited<ReturnType<typeof clientSessionActors>>;
  beforeAll(async () => {
    pool = await clientSessionPool();
  }, 60000);
  beforeEach(async () => {
    db = await sessionTestTransaction(pool);
    f = await clientSessionActors(db);
    vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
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
  const catalog = () => loadClientSessionCatalog(f.sales, db, f.day);
  const read = () =>
    readOnlySession(db, async () =>
      readCommercialSalesEvidence(f.sales, db, f.day, await catalog()),
    );
  async function item(id: string) {
    const result = await read();
    expect(result.unavailable).toEqual([]);
    const row = result.evidence.find((e) => e.locator.id === id);
    if (!row) throw Error("Missing selected evidence");
    return row;
  }
  const sql = async (text: string, ...params: unknown[]) => (await db.query(text, params)).rows;
  const reviewId = (url: string) => new URL(url).searchParams.get("id")!;

  let campaign: string, session: string;
  beforeEach(async () => {
    for (const flag of [
      "CAMPAIGN_OPERATIONS",
      "CAMPAIGN_MESSAGE_REVIEWS",
      "CALLBACK_PREVIEW",
      "CALLBACK_OUTCOMES",
    ])
      vi.stubEnv("CLIENTOPS_" + flag, "true");
    campaign = randomUUID();
    session = randomUUID();
    await sql(
      "insert into campaign_pilot_access values($1,true,true,now()+interval '2 days')",
      f.owner,
    );
    await sql(
      "insert into campaigns(id,name,type,status,owner)values($1,'Spring webinar','webinar','active',$2)",
      campaign,
      f.owner,
    );
    await sql(
      "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone)values($1,$2,'Morning workshop',now()+interval '2 days',now()+interval '3 days','Asia/Singapore')",
      session,
      campaign,
    );
  });
  async function callback() {
    const member = randomUUID(),
      task = randomUUID();
    await sql(
      "update campaign_sessions set starts_at=now()-interval '3 hours',ends_at=now()-interval '2 hours' where id=$1",
      session,
    );
    await sql(
      "insert into campaign_members(id,campaign_id,follow_up_owner,follow_up_status) values($1,$2,$3,'task_created')",
      member,
      campaign,
      f.owner,
    );
    await sql(
      "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation) values($1,$2,$3,'registered','attended',true)",
      session,
      campaign,
      member,
    );
    await sql(
      "insert into tasks(id,title,description,assigned_to,due_date,status) values($1,'Consultation · Operator check · 12 Dec 2026','Pilot guest 1\nCampaign member: '||$2::text,$3,'2099-12-14','open')",
      task,
      member,
      f.owner,
    );
    expect(await linkHistoricalCallback(f.owner, task)).toMatchObject({ status: "linked" });
    return task;
  }
  async function prepare(task: string, complete = false) {
    const ready = await item(task);
    expect(ready.actionReferences).toEqual([refFor(f.owner, "task:" + task)]);
    expect(ready.step?.call?.name).toBe("prepare_callback_outcome");
    const { action_reference, reference } = ready.step!.call!.arguments;
    const prepared = await prepareOutcome(f.owner, {
      action_reference: String(action_reference),
      reference: String(reference),
      details: complete
        ? { outcome: "interested", summary: "Request confirmed" }
        : { outcome: "call_later", summary: "Retry", next_date: "2099-12-18" },
    });
    const pending = await item(task);
    expect(pending.step?.link).toMatchObject({
      audience: "you",
      url: prepared.review_url,
      expires_at: expect.any(String),
    });
    expect(pending.step?.call).toBeUndefined();
    return pending;
  }
  function verify(e: ClientSessionEvidence, receipt?: string, version?: number) {
    return readOnlySession(db, () =>
      verifyOperationsSalesStep(
        f.sales,
        db,
        f.day,
        e.work,
        e.step!,
        { ...e.step!.expectation, ...(version && { version }) },
        receipt,
      ),
    );
  }
  it("I3 verifies a completed callback on the original opportunity only while its link still holds", async () => {
    const task = await callback();
    const [deal, sibling] = await sql(
      "insert into deals(owner,name) values($1,'Launch'),($1,'Other launch') returning id",
      f.owner,
    );
    await sql("update tasks set deal_id=$1 where id=$2", deal.id, task);
    const ready = await item(deal.id);
    expect(ready.step?.action).toBe("prepare_callback_outcome");
    const pending = await prepare(task, true);
    const parent = await item(deal.id);
    expect(parent.step?.link?.url).toBe(pending.step!.link!.url);
    const review_id = pending.step!.expectation!.review_id!;
    const saved = await reviewOutcome(f.owner, review_id, "save");
    if (saved.kind !== "saved") throw Error("Expected saved outcome");
    expect.soft((await verify(parent, saved.receipt, 1)).outcome).toBe("verified");
    expect
      .soft(
        (
          await verifyOperationsSalesStep(
            f.sales,
            db,
            f.day,
            ready.work,
            ready.step!,
            { review_id, version: 1 },
            saved.receipt,
          )
        ).outcome,
      )
      .toBe("verified");
    await sql("update tasks set deal_id=$1 where id=$2", sibling.id, task);
    expect((await verify(parent, saved.receipt, 1)).outcome).not.toBe("verified");
    expect(
      (await verify({ ...parent, work: (await item(sibling.id)).work }, saved.receipt, 1)).outcome,
    ).not.toBe("verified");
  });
  it.each(["wrong_contact", "stop_contact"] as const)(
    "verifies a held %s through its opportunity without reviving the callback",
    async (outcome) => {
      const task = await callback();
      const [deal] = await sql(
        "insert into deals(owner,name) values($1,'Workshop') returning id",
        f.owner,
      );
      await sql("update tasks set deal_id=$1 where id=$2", deal.id, task);
      const ready = await item(deal.id);
      const { action_reference, reference } = ready.step!.call!.arguments;
      const args = {
        action_reference: String(action_reference),
        reference: String(reference),
        details: { outcome, summary: "Hold contact" },
      };
      const preview = await prepareOutcome(f.owner, args);
      const direct = await item(task),
        parent = await item(deal.id);
      const review_id = reviewId(preview.review_url);
      const saved = await reviewOutcome(f.owner, review_id, "save");
      if (saved.kind !== "saved") throw Error("Missing held outcome");
      expect(
        await sql("select 1 from callback_contact_holds where review_id=$1", review_id),
      ).not.toHaveLength(0);
      expect((await verify(direct, saved.receipt, 1)).outcome).toBe("verified");
      expect.soft((await verify(parent, saved.receipt, 1)).outcome).toBe("verified");
      expect((await verify(parent, randomUUID(), 1)).outcome).not.toBe("verified");
      const checkHidden = async () => {
        const rows = (await read()).evidence;
        expect(rows.some((e) => e.locator.id === task)).toBe(false);
        const focused = rows.find((e) => e.locator.id === deal.id)!;
        expect(focused.actionReferences).not.toContain(action_reference);
        expect(focused.step?.link ?? focused.step?.call).toBeUndefined();
      };
      await checkHidden();
      await sql("update tasks set status='open' where id=$1", task);
      await checkHidden();
      await expect(prepareOutcome(f.owner, args)).rejects.toThrow();
      expect(
        await sql(
          "select 1 from callback_outcome_reviews where task_id=$1 and state='pending'",
          task,
        ),
      ).toEqual([]);
    },
  );
  it("binds the exact outcome even after completion and never infers a new lead", async () => {
    const task = await callback();
    const refs = await readOperationsSalesEvidence(f.sales, db, f.day, await catalog());
    expect(refs.find((e) => e.locator.id === task)?.actionReferences).toEqual([
      refFor(f.owner, "task:" + task),
    ]);
    const first = await prepare(task);
    const saved = await reviewOutcome(f.owner, first.step!.expectation!.review_id!, "save");
    if (saved.kind !== "saved") throw Error("Expected outcome");
    expect(await verify(first, saved.receipt, 1)).toMatchObject({ outcome: "verified" });
    const second = await prepare(task, true);
    expect(second.step?.due).toBe("2099-12-18");
    expect((await verify(second, saved.receipt, 1)).outcome).not.toBe("verified");
    const result = await reviewOutcome(f.owner, second.step!.expectation!.review_id!, "save");
    if (result.kind !== "saved") throw Error("Expected outcome");
    expect((await verify(second, saved.receipt, 2)).outcome).not.toBe("verified");
    expect((await verify(second, result.receipt, 1)).outcome).not.toBe("verified");
    expect(await verify(second, result.receipt, 2)).toMatchObject({
      outcome: "verified",
      evidence: { receipt: result.receipt },
    });
    expect(
      (await read()).evidence.some((e) => e.locator.id === task || e.work.kind === "lead"),
    ).toBe(false);
  });
  it("removes a stale review on unresolved participation, expiry or held contact", async () => {
    const task = await callback();
    await prepare(task);
    await sql("update campaign_participation set unresolved=true where session_id=$1", session);
    const blocked = await item(task);
    expect(blocked.step).toMatchObject({ action: "read_only" });
    expect(blocked.step?.call ?? blocked.step?.link).toBeUndefined();
    await sql("update campaign_participation set unresolved=false where session_id=$1", session);
    await sql(
      "update campaign_pilot_access set expires_at=now()-interval '1 hour' where profile_id=$1",
      f.owner,
    );
    expect((await item(task)).work.stage).toBe("access_expired");
    await sql(
      "update campaign_pilot_access set expires_at=now()+interval '1 day' where profile_id=$1",
      f.owner,
    );
    await sql(
      "update callback_outcome_reviews set state='cancelled',sealed=null where actor_id=$1",
      f.owner,
    );
    const ready = await item(task);
    const prepared = await prepareOutcome(f.owner, {
      reference: String(ready.step!.call!.arguments.reference),
      details: { outcome: "wrong_contact", summary: "Incorrect" },
    });
    await reviewOutcome(f.owner, reviewId(prepared.review_url), "save");
    await sql("update tasks set status='open' where id=$1", task);
    expect((await read()).evidence.find((e) => e.locator.id === task)?.step?.call).toBeUndefined();
  });
  it("offers only an allowed purpose, checks the report and verifies the saved pair", async () => {
    const upcoming = await item(session);
    expect(upcoming.work.stage).toBe("upcoming");
    const args = { campaign_id: campaign, session_id: session, purpose: "invitation" as const };
    expect(upcoming.step?.call).toMatchObject({
      name: "prepare_campaign_messages",
      arguments: args,
    });
    const preview = await prepareMessages(f.owner, {
      ...args,
      email_subject: "Invitation",
      email_body: "Private copy",
      whatsapp_body: "Private chat",
      call_to_action: "Register",
      timing: "Tomorrow",
    });
    if (!("review_url" in preview)) throw Error("Expected review");
    const pending = await item(session);
    expect(pending.step?.link?.url).toBe(preview.review_url);
    expect(JSON.stringify(pending)).not.toContain("Private copy");
    await sql("update campaign_sessions set report_version=report_version+1 where id=$1", session);
    expect((await item(session)).step?.link?.url).not.toBe(preview.review_url);
    await sql("update campaign_sessions set report_version=report_version-1 where id=$1", session);
    const saved = await reviewMessages(f.owner, reviewId(preview.review_url), "save");
    expect((await verify(pending, randomUUID(), saved.version)).outcome).not.toBe("verified");
    expect((await verify(pending, saved.receipt, saved.version! + 1)).outcome).not.toBe("verified");
    expect((await verify(pending, saved.receipt, saved.version)).outcome).toBe("verified");
    await sql(
      "update campaign_message_reviews set purpose='logistics' where id=$1",
      reviewId(preview.review_url),
    );
    expect((await verify(pending, saved.receipt, saved.version)).outcome).not.toBe("verified");
  });
  it("uses the current consultation code only for a verified request, never attendance alone", async () => {
    const person = randomUUID();
    await sql(
      "update campaign_sessions set starts_at=now()-interval '3 hours',ends_at=now()-interval '2 hours',attendance_imported_at=now(),finalized_at=now() where id=$1",
      session,
    );
    await sql(
      "insert into campaign_members(id,campaign_id,follow_up_owner,follow_up_status) values($1,$2,$3,'not_started')",
      person,
      campaign,
      f.owner,
    );
    await sql(
      "insert into campaign_private_people(member_id,campaign_id,display_name,email) values($1,$2,'Private guest','guest@example.invalid')",
      person,
      campaign,
    );
    await sql(
      "insert into campaign_participation(session_id,campaign_id,member_id,registration,attendance,consultation) values($1,$2,$3,'registered','attended',false)",
      session,
      campaign,
      person,
    );
    expect((await item(session)).step?.call?.name).not.toBe("preview_consultation_callback");
    await sql("update campaign_participation set consultation=true where member_id=$1", person);
    const next = await item(session);
    expect(next.step?.call?.name).toBe("preview_consultation_callback");
    expect(next.step?.label).toMatch(/code.*date/);
    expect(JSON.stringify(next.step)).not.toMatch(/Private guest|guest@/);
    expect((await item(campaign)).actionReferences).toHaveLength(1);
    expect(await sql("select id from tasks where assigned_to=$1", f.owner)).toEqual([]);
  });
  it("never reuses a saved message as proof of preparing a new pair", async () => {
    const args = { campaign_id: campaign, session_id: session, purpose: "invitation" as const };
    const old = await prepareMessages(f.owner, {
      ...args,
      email_subject: "Invitation",
      email_body: "Old pair",
      whatsapp_body: "Old text",
      call_to_action: "Register",
      timing: "Tomorrow",
    });
    if (!("review_url" in old)) throw Error("Missing review");
    const review_id = reviewId(old.review_url);
    const previous = await reviewMessages(f.owner, review_id, "save");
    const next = await item(session);
    expect(next.step?.call?.name).toBe("prepare_campaign_messages");
    const result = await verifyOperationsSalesStep(
      f.sales,
      db,
      f.day,
      next.work,
      next.step!,
      { review_id, version: previous.version },
      previous.receipt,
    );
    expect(result.outcome).not.toBe("verified");
  });
  it("propagates a missing report source instead of returning zeroes", async () => {
    const nodes = await catalog();
    await expect(
      readOperationsSalesEvidence(
        f.sales,
        {
          query: (text, values) => {
            if (text.includes("campaign_delivery_events")) throw Error("campaign delivery");
            return (db as Queryable).query(text, values);
          },
        },
        f.day,
        nodes,
      ),
    ).rejects.toThrow(/campaign/i);
  });
});
