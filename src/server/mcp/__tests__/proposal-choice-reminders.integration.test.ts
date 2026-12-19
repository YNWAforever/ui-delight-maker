import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasProposalDatabase,
  proposalFixture,
  proposalReviewId,
  saveProposalSet,
  useProposalDatabase,
  type ProposalFixture,
} from "./proposal-fixture";
import { AdminError } from "@/lib/admin/errors";
import { projectAndRankSalesActions, type SalesActionPage } from "@/lib/sales-actions";
import { briefingDay } from "@/lib/sales-briefing";
import type { Profile } from "@/lib/types";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import { previewKey, sealPreview } from "@/server/commands/draft-preview.server";
import * as alternatives from "@/server/commands/proposal-alternatives.server";
import * as promotions from "@/server/commands/proposal-option-promotion.server";
import { prepareGuidedApprovalReview } from "@/server/commands/guided-quote-approval.server";
import * as database from "@/server/db/neon.server";
import type { Queryable } from "@/server/db/neon.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import { proposalChoices } from "@/server/native-ops/briefing-proposals.server";
import { getSalesActionCentre } from "@/server/native-ops/briefing.server";
import { catalogActionCandidates } from "@/server/native-ops/sales-action-catalog.server";
import { leadConfig } from "../lead-draft-access.server";
import { handleMcpRequest, resetMcpRateLimitForTests } from "../protocol.server";

const { listProposalOpportunities, listProposalOptions } = alternatives;
const { prepareProposalOptionPromotion, reviewProposalOptionPromotion } = promotions;

type Saved = Awaited<ReturnType<typeof saveProposalSet>>;

async function prepare({ ownerId }: ProposalFixture, saved: Saved) {
  const preview = await prepareProposalOptionPromotion(ownerId, {
    option_set_id: saved.option_set_id,
    option_id: saved.snapshot.options[1].option_id,
  });
  if (preview.status !== "preview") throw new Error("Expected a confirmable promotion");
  return { ...preview, id: proposalReviewId(preview.review_url) };
}

async function promote(fixture: ProposalFixture, saved: Saved) {
  const { id } = await prepare(fixture, saved);
  const result = await reviewProposalOptionPromotion(fixture.ownerId, id, "save");
  if (result.status !== "saved") throw new Error("Expected a saved draft");
  return result;
}

async function read({ db, owner }: ProposalFixture, ctx = owner) {
  const client = await db.connect();
  try {
    await client.query("begin isolation level repeatable read read only");
    const connection = client as unknown as Queryable;
    const statements = vi.spyOn(connection, "query");
    try {
      const now = ctx.now.toISOString();
      const day = { now, ...briefingDay(now, ctx.session.profile.timezone) };
      const signals = await proposalChoices(ctx, day, connection);
      return { signals, count: statements.mock.calls.length };
    } finally {
      statements.mockRestore();
    }
  } finally {
    await client.query("rollback");
    client.release();
  }
}

async function counts({ db }: ProposalFixture) {
  return (
    await db.query(`select
    (select count(*) from proposal_option_sets) sets,
    (select count(*) from proposal_option_reviews) comparisons,
    (select count(*) from proposal_option_promotion_reviews) reviews,
    (select count(*) from proposal_option_promotions) promotions,
    (select count(*) from command_receipts) receipts,
    (select count(*) from sales_briefs) briefs,
    (select count(*) from quotes) quotes,
    (select count(*) from human_approvals) approvals,
    (select count(*) from deals) deals,
    (select count(*) from tasks) tasks,
    (select count(*) from native_ops_jobs) jobs,
    (select count(*) from guided_quotation_sends) sends`)
  ).rows[0];
}

async function anotherDeal(f: ProposalFixture, title: string) {
  const dealId = randomUUID();
  await f.db.query("insert into deals(id,owner,lead_id,name) values($1,$2,$3,$4)", [
    dealId,
    f.ownerId,
    f.leadId,
    title,
  ]);
  const opportunity_reference = refFor(f.ownerId, "proposal-opportunity:" + dealId);
  return { ...f, dealId, input: { ...f.input, title, opportunity_reference } };
}

const actions = { view: "actions" } as const;

async function actionFixture() {
  const f = await proposalFixture();
  const manager = randomUUID();
  await f.db.query(
    "insert into profiles(id,email,name,role,status) values($1,$2,'Review manager','manager','active')",
    [manager, manager + "@example.invalid"],
  );
  // Leave the reporting line empty so promotion records the configured quote reviewer.
  for (const [key, value] of Object.entries({
    CLIENTOPS_SALES_ACTIONS: "true",
    CLIENTOPS_DEAL_FOLLOW_UP: "true",
    CLIENTOPS_QUOTATION_QUOTE_PILOT: "true",
    CLIENTOPS_GUIDED_QUOTE_DECISIONS: "true",
    CLIENTOPS_GUIDED_APPROVAL_SUBMISSION: "true",
    CLIENTOPS_GUIDED_QUOTE_REVIEWER: manager,
    CLIENTOPS_GUIDED_QUOTE_SIGNER: "ab".repeat(32),
  }))
    vi.stubEnv(key, value);
  return { ...f, manager };
}

async function sasha(
  f: ProposalFixture,
  args: object = actions,
  name = "get_daily_sales_briefing",
) {
  const reply = await handleMcpRequest(
    new Request(leadConfig()!.origin + "/api/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer disposable-oauth", "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    {
      resolveToken: async () => null,
      resolveOAuthToken: async () => ({
        authorization: f.owner,
        token: {
          credential: { kind: "oauth", clientId: f.readerClient },
          profileId: f.ownerId,
          tokenName: "Sales reader",
          scopes: ["read"],
        },
      }),
      recordToolCall: async () => {},
    },
  );
  expect(reply.status).toBe(200);
  const payload = await reply.json();
  expect(payload.error).toBeUndefined();
  expect(payload.result.isError, payload.result.content[0].text).not.toBe(true);
  return JSON.parse(payload.result.content[0].text);
}

// Keep the fixture's actual transaction and PostgreSQL client, including savepoints.
function observeSql(transform: (sql: string) => string) {
  const original = database.transaction;
  return vi.spyOn(database, "transaction").mockImplementation((work) =>
    original((client) =>
      work({
        query: (sql, params) => client.query(transform(sql), params),
      }),
    ),
  );
}

async function measure(f: ProposalFixture, run: () => Promise<SalesActionPage>, fail = false) {
  const statements: string[] = [];
  const before = await counts(f);
  const transaction = observeSql((sql) => {
    statements.push(sql);
    if (fail && sql.includes("from proposal_option_sets")) return "select 1/0";
    return sql;
  });
  const commands = [
    vi.spyOn(alternatives, "listProposalOpportunities"),
    vi.spyOn(alternatives, "listProposalOptions"),
    vi.spyOn(alternatives, "prepareProposalAlternatives"),
    vi.spyOn(alternatives, "reviewProposalOptions"),
    vi.spyOn(alternatives, "rebuildProposalSnapshot"),
    vi.spyOn(promotions, "prepareProposalOptionPromotion"),
    vi.spyOn(promotions, "reviewProposalOptionPromotion"),
  ];
  const pool = vi.spyOn(f.db, "query");
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
  try {
    const page = await run();
    expect(transaction).toHaveBeenCalledTimes(1);
    for (const command of commands) expect(command).not.toHaveBeenCalled();
    expect(pool).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(statements[0]).toMatch(/set transaction isolation level repeatable read, read only/i);
    expect(statements.join("\n")).not.toMatch(
      /\b(?:insert into|delete from|update \w+ set|for (?:no key )?update|for (?:key )?share|begin|commit)\b/i,
    );
    if (!fail) expect(page.partial, page.unavailable_sources.join(",")).toBe(false);
    return { page, statements };
  } finally {
    fetch.mockRestore();
    pool.mockRestore();
    for (const command of commands) command.mockRestore();
    transaction.mockRestore();
    expect(await counts(f)).toEqual(before);
  }
}

function commercial(page: SalesActionPage) {
  return page.items.filter(({ kind }) => ["quote", "review", "proposal"].includes(kind));
}

async function checkRetirement(f: ProposalFixture, draft: Awaited<ReturnType<typeof promote>>) {
  const reference = f.input.opportunity_reference;
  const fresh = await getSalesActionCentre(f.owner, actions);
  expect(fresh.partial).toBe(false);
  expect(commercial(fresh)).toMatchObject([
    {
      kind: "quote",
      reference: refFor(f.ownerId, "quote:" + draft.brief_id + ":routing"),
      reason: "Draft ready for manager review",
    },
  ]);
  expect((await sasha(f)).items).toEqual(fresh.items);
  expect(await sasha(f, { ...actions, reference })).toMatchObject({
    total: 0,
    items: [],
    notice: "This item is no longer available. Refresh your briefing.",
  });
  const history = await sasha(f, { opportunity_reference: reference }, "list_my_proposal_options");
  expect(history.items[0]).toMatchObject({
    opportunity_reference: reference,
    promotions: [{ receipt: draft.receipt }],
  });
}

describe.runIf(hasProposalDatabase)("proposal choice reminders", () => {
  useProposalDatabase();
  afterEach(resetMcpRateLimitForTests);

  it("native actions and Sasha return the same baseline and pending proposal reminder", async () => {
    const f = await actionFixture();
    await f.db.query(
      "insert into tasks(title,assigned_to,due_date) values('Call back',$1,current_date-1)",
      [f.ownerId],
    );
    const [{ reference }] = (await listProposalOpportunities(f.ownerId)).items;
    await saveProposalSet(f);
    expect((await sasha(f, { ...actions, reference })).items).toMatchObject([
      { reference, title: "Proposal options · " + f.input.title },
    ]);
    f.input.title = "Replacement " + f.dealId;
    f.input.options[1].name = "Launch" + f.leadId;
    const saved = await saveProposalSet(f);
    for (const pending of [false, true]) {
      const preview = pending ? await prepare(f, saved) : null;
      const native = await measure(f, () => getSalesActionCentre(f.owner, actions));
      const remote = await measure(f, () => sasha(f));
      expect(remote.page.items).toEqual(native.page.items);
      expect(native.page.items[0].kind).toBe("task");
      const proposals = native.page.items.filter((item) => item.kind === "proposal");
      expect(proposals).toMatchObject([
        {
          reference,
          group: "my_actions",
          owner: "You",
          due: null,
          title: "Proposal options · Replacement [identifier hidden]",
          urgency: pending ? "ready_now" : "needs_review",
          reason: pending
            ? "Option confirmation awaiting your browser review"
            : "Saved comparison awaiting your choice",
          next: pending
            ? 'Finish the browser review Sasha prepared for "Launch[identifier hidden]" to save this option as a quotation draft.'
            : "Ask Sasha to prepare the option you want as a new draft quotation.",
        },
      ]);
      const [item] = proposals;
      expect(item).not.toHaveProperty("amount");
      if (preview)
        expect(item.link).toEqual({
          audience: "you",
          label: "Continue option confirmation",
          url: preview.review_url,
        });
      else expect(item).not.toHaveProperty("link");
      for (const secret of [
        f.dealId,
        f.leadId,
        f.ownerId,
        saved.option_set_id,
        f.rateId,
        "Reuse approved layout",
      ])
        expect(JSON.stringify(item)).not.toContain(secret);
      expect((await sasha(f, { ...actions, reference })).items).toEqual(proposals);
    }
  });

  it("a proposal reminder replaces only generic draft and submission nudges until promotion", async () => {
    const f = await actionFixture();
    const first = await promote(f, await saveProposalSet(f));
    const reference = f.input.opportunity_reference;
    const quoteRef = refFor(f.ownerId, "quote:" + first.brief_id + ":routing");
    const current = async () => commercial(await getSalesActionCentre(f.owner, actions));
    expect(await current()).toMatchObject([
      { kind: "quote", reference: quoteRef, reason: "Draft ready for manager review" },
    ]);
    f.input.title = "Alternative launch";
    const saved = await saveProposalSet(f);
    const update = [
      {
        kind: "proposal",
        reference,
        title: "Proposal options · Alternative launch",
        next: "Ask Sasha to prepare the option you want to update the current draft quotation.",
      },
    ];
    expect(await current()).toMatchObject(update);
    const approval = await prepareGuidedApprovalReview(f.ownerId, first.quote_id);
    if (approval.state !== "review") throw new Error(approval.message);
    vi.stubEnv("CLIENTOPS_PROPOSAL_ALTERNATIVES", "false");
    expect(await current()).toMatchObject([
      {
        kind: "quote",
        reference: quoteRef,
        link: { url: expect.stringContaining(approval.review.reviewId) },
      },
    ]);
    vi.stubEnv("CLIENTOPS_PROPOSAL_ALTERNATIVES", "true");
    expect(await current()).toMatchObject(update);
    await f.db.query("update profiles set status='suspended' where id=$1", [f.manager]);
    expect((await read(f)).signals).toHaveLength(1);
    expect(await current()).toMatchObject([
      { kind: "review", reference: quoteRef, reason: "No eligible manager assigned" },
    ]);
    await f.db.query("update profiles set status='active' where id=$1", [f.manager]);
    const pending = await prepare(f, saved);
    expect(await current()).toMatchObject([
      { kind: "proposal", reference, link: { url: pending.review_url } },
    ]);
    const result = await reviewProposalOptionPromotion(f.ownerId, pending.id, "save");
    if (result.status !== "saved") throw new Error("Expected update");
    expect(result.quote_id).toBe(first.quote_id);
    await checkRetirement(f, result);
  });

  it("create mode reminder retires after promotion and its reference still finds history", async () => {
    const f = await actionFixture();
    const saved = await saveProposalSet(f);
    expect(commercial(await getSalesActionCentre(f.owner, actions))).toMatchObject([
      {
        kind: "proposal",
        reference: f.input.opportunity_reference,
        next: expect.stringContaining("new draft quotation"),
      },
    ]);
    await checkRetirement(f, await promote(f, saved));
  });

  it("opportunity reference finds latest saved set beyond twenty newer history rows", async () => {
    const f = await actionFixture();
    await saveProposalSet(f);
    f.input.title = "Revised";
    const latest = await saveProposalSet(f);
    for (let i = 0; i < 21; i++) await saveProposalSet(await anotherDeal(f, "Other " + i));
    const global = await listProposalOptions(f.ownerId);
    expect(global.items).toHaveLength(20);
    expect(global.items.map((item) => item.opportunity_reference)).not.toContain(
      f.input.opportunity_reference,
    );
    const { items } = await getSalesActionCentre(f.owner, {
      ...actions,
      reference: f.input.opportunity_reference,
    });
    expect(items).toMatchObject([{ kind: "proposal", title: "Proposal options · Revised" }]);
    expect(JSON.stringify(items)).not.toMatch(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i);
    const history = await sasha(
      f,
      { opportunity_reference: items[0].reference },
      "list_my_proposal_options",
    );
    expect(history.items[0].option_set_id).toBe(latest.option_set_id);
  });

  it("orders equal-time saved sets by descending id for both history and reminder", async () => {
    const f = await actionFixture();
    const first = await saveProposalSet(f);
    f.input.title = "Tied comparison";
    // Supply an identical database timestamp at insertion, preserving immutable sets and receipts.
    const transaction = observeSql((sql) =>
      sql.includes("insert into proposal_option_sets(")
        ? sql
            .replace("receipt_id,snapshot)", "receipt_id,snapshot,created_at)")
            .replace(
              "$5::jsonb)",
              "$5::jsonb,(select created_at from proposal_option_sets where owner_id=$1))",
            )
        : sql,
    );
    const second = await saveProposalSet(f).finally(() => transaction.mockRestore());
    const [latest, previous] =
      first.option_set_id > second.option_set_id ? [first, second] : [second, first];
    const { items } = await listProposalOptions(f.ownerId, f.input.opportunity_reference);
    expect(items[0].created_at).toEqual(items[1].created_at);
    expect(items.map((item) => item.option_set_id)).toEqual([
      latest.option_set_id,
      previous.option_set_id,
    ]);
    expect(commercial(await getSalesActionCentre(f.owner, actions))).toMatchObject([
      {
        reference: f.input.opportunity_reference,
        title: "Proposal options · " + latest.snapshot.title,
      },
    ]);
  });

  it("legacy briefing and deals mode do not include proposal reminders", async () => {
    const f = await actionFixture();
    const legacy = async () => {
      const results = [];
      for (const args of [{}, { view: "deals" }]) {
        const { page, statements } = await measure(f, () => sasha(f, args));
        expect(statements.join(" ")).not.toContain("proposal_option_");
        results.push({ ...page, as_of: undefined });
      }
      return results;
    };
    const before = await legacy();
    await prepare(f, await saveProposalSet(f));
    expect(await legacy()).toEqual(before);
    vi.stubEnv("CLIENTOPS_PROPOSAL_ALTERNATIVES", "false");
    const disabled = await measure(f, () => getSalesActionCentre(f.owner, actions));
    expect(disabled.statements.join(" ")).not.toContain("proposal_option_");
    expect(commercial(disabled.page)).toEqual([]);
  });

  it("partial action read names the proposal source when it fails", async () => {
    const f = await actionFixture();
    await saveProposalSet(f);
    await f.db.query(
      "insert into tasks(title,assigned_to,due_date) values('Call back',$1,current_date-1)",
      [f.ownerId],
    );
    const { page, statements } = await measure(f, () => sasha(f), true);
    expect(page).toMatchObject({ partial: true, unavailable_sources: ["proposalChoices"] });
    expect(statements).toContain("rollback to savepoint briefing_source");
    expect(page.items.some((item) => item.kind === "task")).toBe(true);
    expect(JSON.stringify(page)).not.toMatch(/division by zero|proposal_option_sets/i);
  });

  it("query count stays bounded as eligible saved sets grow", async () => {
    const f = await actionFixture();
    const run = () => measure(f, () => getSalesActionCentre(f.owner, actions));
    await saveProposalSet(f);
    vi.stubEnv("CLIENTOPS_PROPOSAL_ALTERNATIVES", "false");
    const off = await run();
    vi.stubEnv("CLIENTOPS_PROPOSAL_ALTERNATIVES", "true");
    const one = await run();
    expect(commercial(one.page)).toHaveLength(1);
    expect(one.statements.length - off.statements.length).toBeLessThanOrEqual(7);
    for (let i = 0; i < 10; i++) await saveProposalSet(await anotherDeal(f, "Campaign " + i));
    const many = await run();
    expect(many.page.total).toBe(one.page.total + 10);
    expect(many.statements.length).toBe(one.statements.length);
    const pending = await prepare(f, await saveProposalSet(f));
    const mixed = await run();
    expect(mixed.page.items[0].link?.url).toBe(pending.review_url);
    expect(mixed.statements.length - off.statements.length).toBeLessThanOrEqual(20);
  });

  it("withholds the pending link from other owners and after cancellation or stale access", async () => {
    const f = await actionFixture();
    const saved = await saveProposalSet(f);
    const pending = await prepare(f, saved);
    const input = { ...actions, reference: f.input.opportunity_reference };
    const foreign = (await f.db.query<Profile>("select * from profiles where id=$1", [f.otherId]))
      .rows[0];
    const other = await loadAuthorizationForProfile(foreign, f.db);
    expect((await getSalesActionCentre(other, input)).items).toEqual([]);
    expect((await sasha(f, input)).items).toMatchObject([
      { group: "my_actions", link: { audience: "you", url: pending.review_url } },
    ]);
    await reviewProposalOptionPromotion(f.ownerId, pending.id, "cancel");
    const baseline = (await sasha(f, input)).items;
    expect(baseline).toMatchObject([{ kind: "proposal", urgency: "needs_review" }]);
    expect(baseline[0]).not.toHaveProperty("link");
    await prepare(f, saved);
    f.consent.mockResolvedValue("b".repeat(64));
    expect((await sasha(f, input)).items).toEqual(baseline);
    f.consent.mockResolvedValue("a".repeat(64));
    await f.db.query("update pricing_templates set unit_price=125 where id=$1", [f.rateId]);
    expect((await sasha(f, input)).items).toEqual([]);
  });

  it("flag off returns no reminder and queries no proposal tables", async () => {
    const f = await proposalFixture();
    await prepare(f, await saveProposalSet(f));
    vi.stubEnv("CLIENTOPS_PROPOSAL_ALTERNATIVES", "false");
    expect(await read(f)).toEqual({ signals: [], count: 0 });
  });

  it("returns one baseline reminder for the latest eligible saved set", async () => {
    const f = await proposalFixture("client");
    const { ownerId, dealId, db, input, consent } = f;
    const key = "proposal-opportunity:" + dealId;
    let family = key;
    const [{ reference }] = (await listProposalOpportunities(ownerId)).items;
    await saveProposalSet(f);
    for (const mode of ["create", "update"]) {
      input.title = "Studio & retail " + mode;
      const saved = await saveProposalSet(f);
      const {
        rows: [set],
      } = await db.query("select created_at from proposal_option_sets where id=$1", [
        saved.option_set_id,
      ]);
      const at = set.created_at.toISOString();
      const before = await counts(f);
      consent.mockClear();
      const { signals, count } = await read(f);
      expect(consent).not.toHaveBeenCalled();
      expect(count).toBeLessThanOrEqual(7);
      expect(signals).toEqual([
        {
          key,
          kind: "proposal",
          priority: 3,
          owner: "You",
          group: "my_actions",
          due: null,
          label: "Proposal options · " + input.title,
          reason: "Saved comparison awaiting your choice",
          next:
            mode === "create"
              ? "Ask Sasha to prepare the option you want as a new draft quotation."
              : "Ask Sasha to prepare the option you want to update the current draft quotation.",
          created: at,
          action_evidence_at: at,
          sales_action: { stage: "proposal_choice_review", family },
        },
      ]);
      expect(refFor(ownerId, signals[0].key)).toBe(reference);
      expect(await counts(f)).toEqual(before);
      if (mode === "create") family = (await promote(f, saved)).brief_id;
    }
  });

  it.each(["baseline", "pending"])(
    "hides embedded UUIDs in the %s signal and public proposal action",
    async (state) => {
      const f = await proposalFixture();
      f.input.title = `Winter_${f.ownerId}_campaign for ${f.ownerId.toUpperCase()}`;
      f.input.options[1].name = `Launch${f.leadId.toUpperCase()}Plus`;
      const saved = await saveProposalSet(f);
      if (state === "pending") await prepare(f, saved);

      const { signals } = await read(f);
      const now = f.owner.now.toISOString();
      const day = { now, ...briefingDay(now, f.owner.session.profile.timezone) };
      const [action] = projectAndRankSalesActions(catalogActionCandidates(f.owner, day, signals));
      const [signal] = signals;
      for (const item of [signal, action]) {
        const text = JSON.stringify(item).toLowerCase();
        expect(text).not.toContain(f.ownerId);
        expect(text).not.toContain(f.leadId);
        if (state === "pending") expect(item.next).toContain("Launch[identifier hidden]Plus");
      }
      const title =
        "Proposal options · Winter_[identifier hidden]_campaign for [identifier hidden]";
      expect(signal.label).toBe(title);
      expect(action.title).toBe(title);
    },
  );

  it.each(["older", "newer"])(
    "confirmed promotion after the latest save retires an older or newer reminder and a later set can create another (%s)",
    async (choice) => {
      const f = await proposalFixture();
      const older = await saveProposalSet(f);
      f.input.title = "Newer";
      const newer = await saveProposalSet(f);
      const draft = await promote(f, choice === "older" ? older : newer);
      expect((await read(f)).signals).toEqual([]);
      const pending = await prepare(f, older);
      expect((await read(f)).signals).toMatchObject([
        {
          proposal_promotion_url: pending.review_url,
          sales_action: { family: draft.brief_id },
        },
      ]);
      f.input.title = "Later";
      await saveProposalSet(f);
      expect((await read(f)).signals).toMatchObject([
        {
          label: "Proposal options · Later",
          reason: "Saved comparison awaiting your choice",
          sales_action: { family: draft.brief_id },
        },
      ]);
    },
  );

  it("promotion activity chronology controls the one reminder state", async () => {
    const f = await proposalFixture();
    const { ownerId, input, dealId, db } = f;
    input.title = "Original";
    const older = await saveProposalSet(f);
    await prepare(f, older);
    input.title = "Newer";
    await saveProposalSet(f);
    const baseline = (await read(f)).signals;
    expect(baseline).toMatchObject([
      {
        label: "Proposal options · Newer",
        reason: "Saved comparison awaiting your choice",
      },
    ]);
    expect(baseline[0]).not.toHaveProperty("proposal_promotion_url");
    const pending = await prepare(f, older);
    const {
      rows: [review],
    } = await db.query("select created_at from proposal_option_promotion_reviews where id=$1", [
      pending.id,
    ]);
    const at = review.created_at.toISOString();
    const before = await counts(f);
    const { signals } = await read(f);
    expect(signals).toEqual([
      {
        key: "proposal-opportunity:" + dealId,
        kind: "proposal",
        priority: 3,
        owner: "You",
        group: "my_actions",
        due: null,
        created: at,
        action_evidence_at: at,
        label: "Proposal options · Original",
        reason: "Option confirmation awaiting your browser review",
        next: 'Finish the browser review Sasha prepared for "Launch and follow-up" to save this option as a quotation draft.',
        proposal_promotion_url: pending.review_url,
        proposal_promotion_expires_at: pending.expires,
        sales_action: { stage: "proposal_choice_review", family: "proposal-opportunity:" + dealId },
      },
    ]);
    expect(refFor(ownerId, signals[0].key)).toBe(input.opportunity_reference);
    expect((await read(f)).signals).toEqual(signals);
    expect(await counts(f)).toEqual(before);
    await reviewProposalOptionPromotion(ownerId, pending.id, "cancel");
    expect((await read(f)).signals).toEqual(baseline);
    await prepare(f, older);
    await db.query("update deals set value=value+1 where id=$1", [dealId]);
    expect((await read(f)).signals).toEqual(baseline);
  });

  it("resolves an explicitly chosen older title despite a blocked or stale latest comparison", async () => {
    const f = await proposalFixture();
    await promote(f, await saveProposalSet(f));
    const other = await anotherDeal(f, "Spring");
    const older = await saveProposalSet(other);
    other.input.title = f.input.title.toUpperCase();
    const latest = await saveProposalSet(other);
    expect((await read(f)).signals).toEqual([]);
    const pending = await prepare(f, older);
    const expected = [
      {
        label: "Proposal options · Spring",
        proposal_promotion_url: pending.review_url,
        sales_action: { family: "proposal-opportunity:" + other.dealId },
      },
    ];
    expect((await read(f)).signals).toMatchObject(expected);
    await f.db.query("update command_receipts set result=result-'digest' where id=$1", [
      latest.receipt,
    ]);
    expect((await read(f)).signals).toMatchObject(expected);
    await reviewProposalOptionPromotion(f.ownerId, pending.id, "cancel");
    expect((await read(f)).signals).toEqual([]);
  });

  it("keeps an older choice live when only the latest rate goes stale, then drops it on cancellation", async () => {
    const f = await proposalFixture();
    const older = await saveProposalSet(f);
    const rate = randomUUID();
    await f.db.query(
      "insert into pricing_templates(id,service,currency,unit_price,active) values($1,$2,'HKD',100,true)",
      [rate, "New service " + rate],
    );
    f.input.title = "New comparison";
    for (const option of f.input.options) option.deliverables[0].rate_id = rate;
    await saveProposalSet(f);
    const pending = await prepare(f, older);
    await f.db.query("update pricing_templates set unit_price=125 where id=$1", [rate]);
    expect((await read(f)).signals).toMatchObject([
      {
        label: "Proposal options · " + older.snapshot.title,
        proposal_promotion_url: pending.review_url,
      },
    ]);
    await reviewProposalOptionPromotion(f.ownerId, pending.id, "cancel");
    expect((await read(f)).signals).toEqual([]);
  });

  it.each(["leads.create", "leads.view"] as const)(
    "withholds the native baseline when the owner loses %s",
    async (capability) => {
      const f = await proposalFixture("client");
      await saveProposalSet(f);
      expect((await read(f)).signals).toHaveLength(1);

      const { signals } = await read(f, {
        ...f.owner,
        overrides: [{ profileId: f.ownerId, capability, effect: "deny" }],
      });
      expect(signals).toEqual([]);
    },
  );

  it("keeps the native baseline on denied or changed consent and propagates database failures", async () => {
    const f = await proposalFixture();
    const saved = await saveProposalSet(f);
    const baseline = (await read(f)).signals;
    expect(baseline).toHaveLength(1);
    await prepare(f, saved);
    f.consent.mockRejectedValueOnce(new AdminError("FORBIDDEN", "Missing grant"));
    expect((await read(f)).signals).toEqual(baseline);
    f.consent.mockResolvedValueOnce("b".repeat(64));
    expect((await read(f)).signals).toEqual(baseline);
    f.consent.mockRejectedValueOnce(new Error("consent query failed"));
    await expect(read(f)).rejects.toThrow("consent query failed");
    vi.stubEnv("CLIENTOPS_LEAD_DRAFTS", "false");
    expect((await read(f)).signals).toEqual(baseline);
  });

  // Insert a valid sealed review at an exact DB offset. Saved timestamps and
  // review bindings are immutable, and the normal command uses clock_timestamp().
  it.each([
    [0, false, false],
    [1, false, true],
    [1, true, false],
  ] as const)(
    "compares pending timestamps at %i microseconds (expired %s)",
    async (offset, expired, ready) => {
      const f = await proposalFixture();
      const saved = await saveProposalSet(f);
      const {
        rows: [set],
      } = await f.db.query("select * from proposal_option_sets where id=$1", [saved.option_set_id]);
      const config = leadConfig()!;
      const id = randomUUID();
      const option = saved.snapshot.options[0].option_id;
      const consent = "a".repeat(64);
      const key = previewKey(config.key, [
        "proposal.options.promote",
        f.ownerId,
        config.client,
        consent,
        id,
        set.id,
        option,
      ]);
      const sealed = sealPreview(key, { snapshot: set.snapshot, destination: { mode: "create" } });
      await f.db.query(
        `insert into proposal_option_promotion_reviews
       (id,owner_id,option_set_id,option_id,opportunity_id,client_digest,consent_digest,sealed,created_at,expires_at)
       select $1,owner_id,id,$2,opportunity_id,$3,$4,$5,created_at+$6*interval '1 microsecond',
         created_at+case when $7 then interval '2 microseconds' else interval '1 hour' end
       from proposal_option_sets where id=$8`,
        [id, option, config.client, consent, sealed, offset, expired, set.id],
      );
      const { signals } = await read(f);
      expect(signals).toHaveLength(1);
      if (expired) {
        vi.stubEnv("CLIENTOPS_SALES_ACTIONS", "true");
        const page = await getSalesActionCentre(f.owner, actions);
        expect(commercial(page)).toMatchObject([{ kind: "proposal", urgency: "needs_review" }]);
        expect(JSON.stringify(page)).not.toContain(id);
        expect(commercial(page)[0]).not.toHaveProperty("link");
      }
      expect(signals[0].proposal_promotion_url).toBe(
        ready ? config.origin + "/api/proposal-option-promotion?id=" + id : undefined,
      );
    },
  );

  it("batches mixed create and update reminders independent of opportunity count", async () => {
    const f = await proposalFixture();
    const draft = await promote(f, await saveProposalSet(f));
    const update = await saveProposalSet(f);
    const create = await anotherDeal(f, "Create");
    const saved = await saveProposalSet(create);
    await prepare(f, update);
    await prepare(create, saved);
    await saveProposalSet(await anotherDeal(f, "Baseline"));
    const small = await read(f);
    expect(small.signals).toHaveLength(3);
    expect(small.signals.map((s) => s.sales_action?.family)).toContain(draft.brief_id);
    for (let i = 0; i < 5; i++) {
      const other = await anotherDeal(f, "Campaign " + i);
      const comparison = await saveProposalSet(other);
      if (i % 2) await prepare(other, comparison);
    }
    const before = await counts(f);
    const large = await read(f);
    expect(large.signals).toHaveLength(8);
    expect(large.signals.filter((s) => s.proposal_promotion_url)).toHaveLength(4);
    expect(large.count).toBe(small.count);
    expect(large.count).toBeLessThanOrEqual(20);
    expect(await counts(f)).toEqual(before);
  });

  describe("refuses foreign, closed, reassigned, renewal, stale and commercially blocked comparisons", () => {
    it("checks the active owning salesperson and scoped agents.run permission", async () => {
      const f = await proposalFixture();
      const { owner, ownerId, otherId, dealId, db } = f;
      await prepare(f, await saveProposalSet(f));
      const foreign = (await db.query<Profile>("select * from profiles where id=$1", [otherId]))
        .rows[0];
      expect((await read(f, await loadAuthorizationForProfile(foreign, db))).signals).toEqual([]);
      expect(
        (
          await read(f, {
            ...owner,
            overrides: [
              {
                profileId: ownerId,
                capability: "agents.run",
                effect: "deny",
                resourceType: "deal",
                resourceId: dealId,
              },
            ],
          })
        ).signals,
      ).toEqual([]);
      await db.query("update profiles set status='suspended' where id=$1", [ownerId]);
      expect((await read(f)).signals).toEqual([]);
    });

    it.each([
      "won",
      "lost",
      "owner",
      "subject",
      "ambiguous",
      "currency",
      "rate",
      "validity",
      "template",
      "receipt",
    ])("rejects a change to %s", async (change) => {
      const f = await proposalFixture("client");
      const { ownerId, otherId, dealId, db, rateId, templateId, accountId, clientId } = f;
      await saveProposalSet(f);
      f.input.title = "Latest";
      const latest = await saveProposalSet(f);
      await prepare(f, latest);
      const terms = "update quote_templates set default_terms_and_conditions=$2 where id=$1";
      const original = (
        await db.query("select default_terms_and_conditions from quote_templates where id=$1", [
          templateId,
        ])
      ).rows[0];
      try {
        switch (change) {
          case "won":
          case "lost":
            await db.query("update deals set status=$1, stage=$1 where id=$2", [change, dealId]);
            break;
          case "owner":
            await db.query("update deals set owner=$1 where id=$2", [otherId, dealId]);
            break;
          case "subject":
            await db.query("update clients set account_owner=$1 where id=$2", [otherId, clientId]);
            break;
          case "ambiguous":
            await db.query(
              "insert into clients(company_name,account_id,account_owner) values('Other',$1,$2)",
              [accountId, ownerId],
            );
            break;
          case "currency":
            await db.query("update deals set currency='USD' where id=$1", [dealId]);
            break;
          case "rate":
            await db.query("update pricing_templates set unit_price=111 where id=$1", [rateId]);
            break;
          case "validity":
            vi.useFakeTimers({ toFake: ["Date"] });
            vi.setSystemTime(new Date("2099-02-02T00:00:00Z"));
            break;
          case "template":
            await db.query(terms, [templateId, "Changed " + randomUUID()]);
            break;
          case "receipt":
            await db.query("update command_receipts set result=result-'digest' where id=$1", [
              latest.receipt,
            ]);
            break;
        }
        expect((await read(f)).signals).toEqual([]);
      } finally {
        vi.useRealTimers();
        if (change === "template")
          await db.query(terms, [templateId, original.default_terms_and_conditions]);
      }
    });

    it.each(["engagement", "saved draft"])("excludes renewal by %s", async (kind) => {
      const f = await proposalFixture("client");
      const { db, ownerId, clientId, dealId, accountId } = f;
      const draft = await promote(f, await saveProposalSet(f));
      await saveProposalSet(f);
      expect((await read(f)).signals).toHaveLength(1);
      const {
        rows: [engagement],
      } = await db.query(
        `with product as (insert into products(name,billing_type) values('Renewal','retainer') returning id)
         insert into engagements(client_id,product_id,billing_period) select $1,id,'annual' from product returning id`,
        [clientId],
      );
      if (kind === "engagement") {
        await db.query("update deals set renewal_engagement_id=$1 where id=$2", [
          engagement.id,
          dealId,
        ]);
      } else {
        await db.query(
          `with review as (
             insert into sales_renewal_reviews(id,owner_id,engagement_id,client_digest,consent_digest,state,expires_at)
             values(gen_random_uuid(),$1,$2,repeat('b',64),repeat('a',64),'saved',now()+interval '1 hour') returning id
           ), receipt as (
             insert into command_receipts(actor_id,scope,idempotency_key,request_hash)
             select $1,'sales.renewal.draft',id::text,repeat('d',64) from review returning id
           )
           insert into sales_renewal_drafts(owner_id,engagement_id,client_id,account_id,deal_id,brief_id,quote_id,review_id,receipt_id,proposal)
           select $1,$2,$3,$4,$5,$6,$7,review.id,receipt.id,$8 from review,receipt`,
          [
            ownerId,
            engagement.id,
            clientId,
            accountId,
            dealId,
            draft.brief_id,
            draft.quote_id,
            {
              company: "Studio",
              goal: "Renew",
              title: "Renewal",
              currency: "HKD",
              lines: [],
              total: 0,
              source_hash: "c".repeat(64),
            },
          ],
        );
      }
      expect((await read(f)).signals).toEqual([]);
    });

    it.each([
      "pending_approval",
      "approved",
      "issued",
      "sent",
      "accepted",
      "expired",
      "rejected",
      "second draft",
      "shared quote",
      "approval",
    ])("blocks %s", async (blocker) => {
      const f = await proposalFixture();
      const { db, ownerId, dealId, leadId } = f;
      const { quote_id } = await promote(f, await saveProposalSet(f));
      await prepare(f, await saveProposalSet(f));
      expect((await read(f)).signals).toHaveLength(1);
      switch (blocker) {
        case "issued":
          await db.query(
            "insert into quote_versions(quote_id,version_number,reason,snapshot) values($1,1,'issued','{}')",
            [quote_id],
          );
          break;
        case "second draft":
          await db.query("insert into quotes(created_by,deal_id,lead_id) values($1,$2,$3)", [
            ownerId,
            dealId,
            leadId,
          ]);
          break;
        case "shared quote":
          await db.query(
            "insert into deals(owner,lead_id,name,quote_id) values($1,$2,'Other',$3)",
            [ownerId, leadId, quote_id],
          );
          break;
        case "approval":
          await db.query(
            `insert into human_approvals(approval_type,requested_by,context_data)
            values('quote_send',$1,jsonb_build_object('quote_id',$2::text))`,
            [ownerId, quote_id],
          );
          break;
        default:
          await db.query("update quotes set status=$1 where id=$2", [blocker, quote_id]);
      }
      expect((await read(f)).signals).toEqual([]);
    });
  });
});
