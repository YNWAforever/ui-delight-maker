import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import type { ClientSessionKind } from "@/lib/client-sessions";
import type { Queryable } from "@/server/db/neon.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import {
  loadClientSessionCatalog,
  matchClientSessionCatalog as match,
} from "@/server/native-ops/client-session-directory.server";
import { clientSessionFixture, clientSessionPool } from "./client-session-fixture";
import * as access from "../lead-draft-access.server";

describe.runIf(Boolean(process.env.DATABASE_TEST_URL))("client session directory", () => {
  let pool: Pool, db: PoolClient, f: Awaited<ReturnType<typeof clientSessionFixture>>;
  beforeAll(async () => {
    pool = await clientSessionPool();
  }, 60000);
  beforeEach(async () => {
    db = await pool.connect();
    await db.query("begin");
    f = await clientSessionFixture(db);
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
  const read = (ctx = f.sales, connection: Queryable = db) =>
    loadClientSessionCatalog(ctx, connection, f.day);
  const ref = (kind: ClientSessionKind, id: string) =>
    refFor(f.owner, "client-session:" + kind + ":" + id);

  it("includes the complete authorized history, excluding ambiguous and foreign work before projection", async () => {
    let queries = 0;
    const c = await read(f.sales, {
      query(sql, values) {
        queries++;
        return (db as Queryable).query(sql, values);
      },
    });
    expect(c.unavailable).toEqual([]);
    expect(c.complete).toBe(true);
    expect(queries).toBeLessThan(25);
    const expected: Partial<Record<ClientSessionKind, string[]>> = {
      account: [f.account, f.second],
      client: [f.linked, f.standalone],
      lead: [f.lead, f.backed, f.convertedLead],
      lead_draft: f.drafts,
      brief: f.briefs,
      opportunity: [f.first, f.next],
      renewal: [f.renewal],
      campaign: [f.campaign, "session:" + f.session],
      job: [f.job],
      quotation: [
        f.quote,
        f.replacement,
        f.accepted,
        f.converted,
        ...f.privateQuotes.filter((_, i) => i !== 1).map((id) => "private:" + id),
      ],
      task: [...f.tasks, f.lone, f.shared, f.work, f.unsafe],
    };
    expect([...c.nodes.keys()].sort()).toEqual(
      Object.entries(expected)
        .flatMap(([k, ids]) => ids.map((id) => ref(k as ClientSessionKind, id)))
        .sort(),
    );
    for (const n of c.nodes.values()) {
      for (const child of n.children) expect(c.nodes.get(child)?.parentReference).toBe(n.reference);
      if (n.parentReference)
        expect(c.nodes.get(n.parentReference)?.children).toContain(n.reference);
    }
    const serialized = JSON.stringify([...c.nodes]);
    for (const value of [f.foreign, f.hidden, f.ambiguous, "Foreign only", "Secret cross-owner"])
      expect(serialized).not.toContain(value);
    const restrictedOwner = {
      ...f.restricted,
      actor: { ...f.restricted.actor, profileId: f.owner },
      session: {
        ...f.restricted.session,
        profile: { ...f.restricted.session.profile, id: f.owner },
      },
    };
    expect((await read(restrictedOwner)).nodes.size).toBe(0);
    const other = await read(f.other);
    expect([...other.nodes.keys()]).toEqual([
      refFor(f.other.actor.profileId, "client-session:account:" + f.foreign),
    ]);
    expect(JSON.stringify([...other.nodes])).not.toMatch(/Orchid|artwork|Café/);
    expect((await read(f.restricted)).nodes.size).toBe(0);
  });

  it("reads a much larger directory with the same number of queries", async () => {
    const count = async () => {
      let queries = 0;
      const catalog = await read(f.sales, {
        query(sql, values) {
          queries++;
          return (db as Queryable).query(sql, values);
        },
      });
      expect(catalog.complete).toBe(true);
      const kinds: Record<string, number> = {};
      for (const { kind } of catalog.nodes.values()) kinds[kind] = (kinds[kind] ?? 0) + 1;
      return { queries, kinds };
    };
    // Each copy keeps its owner and links, so every one is read and authorized.
    const copy = (table: string, id: string, changes = "'{}'::jsonb") =>
      db.query(
        `insert into ${table} select (jsonb_populate_record(x,
          jsonb_build_object('id',gen_random_uuid())||${changes})).*
         from ${table} x cross join generate_series(1,25) n where x.id=$1`,
        [id],
      );
    const small = await count();
    await copy("accounts", f.second, "jsonb_build_object('name','Harbour '||n)");
    await copy("clients", f.standalone, "jsonb_build_object('company_name','Studio '||n)");
    await copy("leads", f.lead, "jsonb_build_object('company_name','Enquiry '||n)");
    await copy("deals", f.first, "jsonb_build_object('name','Project '||n,'quote_id',null)");
    await copy("campaigns", f.campaign, "jsonb_build_object('name','Event '||n)");
    await copy("tasks", f.lone, "jsonb_build_object('title','Call back '||n)");
    await copy("quotes", f.quote, "jsonb_build_object('number','Q-COPY-'||n)");
    const large = await count();
    const added = Object.keys(large.kinds).filter((k) => large.kinds[k] === small.kinds[k] + 25);
    expect(added.sort()).toEqual([
      "account",
      "campaign",
      "client",
      "lead",
      "opportunity",
      "quotation",
      "task",
    ]);
    expect(large.queries).toBe(small.queries);
  });

  it("removes denied sections and rows including their dependent aliases and locators", async () => {
    f.sales.overrides.push(
      {
        profileId: f.owner,
        capability: "quotes.view",
        effect: "deny",
        resourceType: "account",
        resourceId: f.account,
      },
      {
        profileId: f.owner,
        capability: "leads.view",
        effect: "deny",
        resourceType: "sales_lead_draft",
        resourceId: f.drafts[0],
      },
      {
        profileId: f.owner,
        capability: "tasks.view",
        effect: "deny",
        resourceType: "task",
        resourceId: f.shared,
      },
      {
        profileId: f.owner,
        capability: "campaigns.view",
        effect: "deny",
        resourceType: "campaign",
        resourceId: f.campaign,
      },
    );
    const c = await read();
    expect(c.complete).toBe(true);
    const json = JSON.stringify([...c.nodes]);
    for (const value of [
      f.linked,
      f.first,
      f.next,
      f.shared,
      f.drafts[0],
      ...f.briefs,
      ...f.privateQuotes,
      f.campaign,
      f.session,
      "Q-CURRENT",
      "Orchid Trading",
      "Winter extension",
    ])
      expect(json).not.toContain(value);
    expect(match(c, "check artwork").matches).toEqual([ref("task", f.lone)]);
  });

  it("keeps company choices, standalone records, verified projects and renewal paths separate", async () => {
    const c = await read();
    const node = (kind: ClientSessionKind, id: string) => c.nodes.get(ref(kind, id))!;
    expect(match(c, "  ＯRCHID   & co ").matches).toEqual([
      ref("account", f.account),
      ref("lead", f.convertedLead),
      ref("lead", f.lead),
      ref("lead_draft", f.drafts[0]),
    ]);
    expect(match(c, "Orchid", { hint: "renewal" }).matches).toEqual([ref("renewal", f.renewal)]);
    for (const id of [f.lone, f.shared]) expect(node("task", id).parentReference).toBeNull();
    expect(node("lead", f.lead).parentReference).toBeNull();
    expect(node("lead", f.backed).parentReference).toBe(ref("account", f.account));
    expect(node("campaign", f.campaign).parentReference).toBeNull();
    expect(node("task", f.work).parentReference).toBe(ref("opportunity", f.first));
    expect(node("renewal", f.renewal).parentReference).toBe(ref("opportunity", f.next));
    expect(node("quotation", f.replacement).parentReference).toBe(ref("opportunity", f.first));
    expect(node("quotation", f.replacement).locator).toMatchObject({ parentQuoteId: f.quote });
    expect(match(c, "Q-ORIG").matches).toEqual([ref("quotation", f.quote)]);
    expect(match(c, "Q-CURRENT", { namedClient: "Pine Works" })).toEqual({
      matches: [],
      conflict: "named_client",
    });
    expect(match(c, "q-current", { namedClient: "orchid trading" }).matches).toEqual([
      ref("quotation", f.replacement),
    ]);
    expect(match(c, "J-ALONE").matches).toEqual([ref("job", f.job)]);
    expect(match(c, "J-ALONE", { namedClient: "Orchid Trading" })).toEqual({
      matches: [],
      conflict: "named_client",
    });
    expect(match(c, "Q-CUR").matches).toEqual([]);
    expect(match(c, "J-ALO").matches).toEqual([]);
  });

  it("routes the saved source to one verified official path and rejects corrupt receipts and changed consent", async () => {
    const c = await read();
    const official = ref("quotation", f.converted),
      source = ref("quotation", "private:" + f.privateQuotes[1]);
    expect(c.nodes.get(ref("brief", f.briefs[1]))?.children).toEqual([official]);
    expect(c.nodes.get(official)?.locator).toMatchObject({ privateQuoteId: f.privateQuotes[1] });
    expect(match(c, source).matches).toEqual([official]);
    expect(match(c, "Q-CONVERTED").matches).toEqual([official]);
    await db.query(
      "update official_quotation_conversions set approved_digest=repeat('e',64) where quote_id=$1",
      [f.converted],
    );
    await db.query("update sales_quotation_drafts set offer=offer||'{\"total\":100}' where id=$1", [
      f.privateQuotes[0],
    ]);
    const invalid = await read();
    expect(invalid.nodes.has(ref("quotation", "private:" + f.privateQuotes[0]))).toBe(false);
    expect(match(invalid, source).matches).not.toContain(official);
    vi.mocked(access.leadConsent).mockResolvedValue("e".repeat(64));
    const changed = await read();
    expect(JSON.stringify([...changed.nodes])).not.toContain(f.drafts[0]);
    expect(match(changed, source).matches).toEqual([]);
  });

  it("requires a whole company alias for an exact reference even when another name is a suffix", async () => {
    await db.query("update clients set company_name='Alpine Trading' where id=$1", [f.linked]);
    await db.query("update accounts set name='Pine Trading' where id=$1", [f.second]);
    const c = await read();
    expect(match(c, "Q-CURRENT", { namedClient: "Pine Trading" })).toEqual({
      matches: [],
      conflict: "named_client",
    });
    expect(match(c, ref("quotation", f.replacement), { namedClient: "ＰＩＮＥ trading" })).toEqual({
      matches: [],
      conflict: "named_client",
    });
    expect(match(c, "Q-CURRENT", { namedClient: "  ＡLPINE   trading " }).matches).toEqual([
      ref("quotation", f.replacement),
    ]);
    expect(match(c, "pine trad").matches).toEqual([
      ref("account", f.second),
      ref("client", f.linked),
    ]);
  });

  it("rejects a reverse quotation and task links across different leads of one account", async () => {
    const {
      rows: [{ id: otherLead }],
    } = await db.query(
      "insert into leads(assigned_to,account_id,company_name) values($1,$2,'Second enquiry') returning id",
      [f.owner, f.account],
    );
    const {
      rows: [{ id: quote }],
    } = await db.query(
      "insert into quotes(number,created_by,account_id,lead_id) values('Q202698731',$1,$2,$3) returning id",
      [f.owner, f.account, otherLead],
    );
    const {
      rows: [{ id: reverse }],
    } = await db.query(
      "insert into deals(name,owner,account_id,lead_id,quote_id) values('Mismatched deal',$1,$2,$3,$4) returning id",
      [f.owner, f.account, f.backed, quote],
    );
    const {
      rows: [{ id: project }],
    } = await db.query(
      "insert into projects(owner,account_id,quote_id,name) values($1,$2,$3,'Lead project') returning id",
      [f.owner, f.account, quote],
    );
    await db.query("update tasks set project_id=$1,lead_id=$2 where id=$3", [
      project,
      f.backed,
      f.lone,
    ]);
    const {
      rows: [{ id: direct }],
    } = await db.query(
      "insert into deals(name,owner,account_id,lead_id) values('Direct opportunity',$1,$2,$3) returning id",
      [f.owner, f.account, otherLead],
    );
    await db.query("update tasks set lead_id=$1,deal_id=$2 where id=$3", [
      f.backed,
      direct,
      f.work,
    ]);
    const c = await read();
    expect(c.complete).toBe(true);
    expect(c.nodes.get(ref("quotation", quote))?.parentReference).toBe(ref("account", f.account));
    for (const id of [reverse, f.work, f.lone])
      expect(JSON.stringify([...c.nodes])).not.toContain(id);
    await db.query("update deals set lead_id=$1 where id=$2", [otherLead, reverse]);
    await db.query("update tasks set lead_id=$1 where id=any($2::uuid[])", [
      otherLead,
      [f.work, f.lone],
    ]);
    const agreed = await read();
    expect(agreed.nodes.get(ref("quotation", quote))?.parentReference).toBe(
      ref("opportunity", reverse),
    );
    expect(agreed.nodes.get(ref("task", f.lone))?.parentReference).toBe(
      ref("opportunity", reverse),
    );
    expect(agreed.nodes.get(ref("task", f.work))?.parentReference).toBe(ref("opportunity", direct));
  });

  it("requires client agreement with the project quote even through a deal under the same account", async () => {
    const {
      rows: [{ id: secondClient }],
    } = await db.query(
      "insert into clients(company_name,account_id,account_owner) values('Other division',$1,$2) returning id",
      [f.account, f.owner],
    );
    await db.query("update tasks set client_id=$1 where id=$2", [secondClient, f.work]);
    const {
      rows: [{ id: project }],
    } = await db.query(
      "insert into projects(owner,account_id,quote_id,name) values($1,$2,$3,'Division project') returning id",
      [f.owner, f.account, f.replacement],
    );
    await db.query("update tasks set project_id=$1,client_id=$2 where id=$3", [
      project,
      secondClient,
      f.lone,
    ]);
    const c = await read();
    expect(c.complete).toBe(true);
    expect(c.nodes.has(ref("task", f.lone))).toBe(false);
    expect(c.nodes.has(ref("task", f.work))).toBe(false);
  });

  it("checks the baseline lead across a renewal with no lead of its own", async () => {
    const {
      rows: [{ id: baselineLead }],
    } = await db.query(
      "insert into leads(assigned_to,account_id,company_name) values($1,$2,'Baseline enquiry') returning id",
      [f.owner, f.account],
    );
    const {
      rows: [{ id: baseline }],
    } = await db.query(
      "insert into quotes(number,created_by,account_id,client_id,lead_id,status) values('Q202698734',$1,$2,$3,$4,'accepted') returning id",
      [f.owner, f.account, f.linked, baselineLead],
    );
    await db.query("update engagements set quote_id=$1,lead_id=null where id=$2", [
      baseline,
      f.renewal,
    ]);
    await db.query("update deals set lead_id=$1 where id=$2", [f.backed, f.next]);
    await db.query("update tasks set lead_id=$1,deal_id=$2 where id=$3", [
      f.backed,
      f.next,
      f.lone,
    ]);

    const conflict = await read();
    const opportunity = ref("opportunity", f.next);
    const renewal = ref("renewal", f.renewal);
    const task = ref("task", f.lone);
    expect(conflict.complete).toBe(true);
    expect(conflict.nodes.get(renewal)).toMatchObject({
      parentReference: ref("account", f.account),
      locator: { baselineQuoteId: baseline, dealId: null },
    });
    const output = JSON.stringify([...conflict.nodes]);
    for (const value of [opportunity, task, f.next, f.lone, "Winter extension"])
      expect(output).not.toContain(value);

    // With no lead on either intermediate record the task still conflicts.
    await db.query("update deals set lead_id=null where id=$1", [f.next]);
    const indirect = await read();
    expect(indirect.nodes.get(renewal)?.parentReference).toBe(opportunity);
    expect(JSON.stringify([...indirect.nodes])).not.toContain(task);

    await db.query("update deals set lead_id=$1 where id=$2", [baselineLead, f.next]);
    await db.query("update tasks set lead_id=$1 where id=$2", [baselineLead, f.lone]);
    const agreed = await read();
    expect(agreed.nodes.get(renewal)?.parentReference).toBe(opportunity);
    expect(agreed.nodes.get(task)?.parentReference).toBe(opportunity);
  });

  it("excludes currency amounts in commercial suffixes from entire nodes", async () => {
    const numbers = [
      "Q202698733-EUR24000",
      "Q202698734-jPy500",
      "Q202698735-GBP99",
      "Q202698736-CHF150",
    ];
    const { rows } = await db.query(
      "insert into quotes(number,created_by,lead_id) select n,$1,$2 from unnest($3::text[]) n returning id",
      [f.owner, f.lead, numbers],
    );
    await db.query("update job_sheets set job_number='JS-EUR-24000' where id=$1", [f.job]);
    await db.query(
      "insert into quotes(number,created_by,lead_id) values('Q202698737-R2',$1,$2),('Q202698738-UAT',$1,$2)",
      [f.owner, f.lead],
    );
    const c = await read();
    expect(c.complete).toBe(true);
    for (const { id } of rows)
      expect(c.nodes.get(ref("quotation", id))).toMatchObject({ title: "Quotation", aliases: [] });
    expect(c.nodes.get(ref("job", f.job))).toMatchObject({
      title: "J-ALONE",
      aliases: ["J-ALONE"],
    });
    for (const number of ["Q202698737-R2", "Q202698738-UAT"])
      expect(match(c, number).matches).toHaveLength(1);
    const output = JSON.stringify([...c.nodes]);
    for (const number of [...numbers, "JS-EUR-24000"]) {
      expect(output).not.toContain(number.slice(number.indexOf("-") + 1));
      expect(match(c, number).matches).toEqual([]);
    }
  });

  it("keeps exact legacy job numbers while independently rejecting unsafe fields", async () => {
    await db.query(
      "update job_sheets set number='JS-FIX-001',job_number='JS-SEARCH-89' where id=$1",
      [f.job],
    );
    const c = await read();
    const job = ref("job", f.job);
    expect(c.nodes.get(job)).toMatchObject({
      title: "JS-SEARCH-89",
      aliases: ["JS-SEARCH-89", "JS-FIX-001"],
    });
    for (const number of ["js-search-89", "JS-FIX-001"])
      expect(match(c, number).matches).toEqual([job]);
    expect(match(c, "JS-SEARCH").matches).toEqual([]);
    await db.query("update job_sheets set job_number='JS-DEMO-001' where id=$1", [f.job]);
    expect(match(await read(), "JS-DEMO-001").matches).toEqual([job]);
    await db.query(
      "update job_sheets set number='JS-100',job_number='JS-SEARCH-91234567' where id=$1",
      [f.job],
    );
    const original = await read();
    expect(original.nodes.get(job)).toMatchObject({ title: "JS-100", aliases: ["JS-100"] });
    expect(JSON.stringify([...original.nodes])).not.toContain("JS-SEARCH-91234567");
  });

  it.each([
    ["JS-PRICE-24000", "JS-EUROS-24000"],
    ["JS-PHONE-1234567", "JS-TEL-91234567"],
    ["JS-EUR-24000", "JS-HKD-24000"],
    ["JS-SEARCH-91234567", "JS-DEMO-91234567"],
  ])("excludes unsafe job numbers %s and %s from the whole catalog", async (sheet, assigned) => {
    await db.query("update job_sheets set number=$1,job_number=$2 where id=$3", [
      sheet,
      assigned,
      f.job,
    ]);
    const c = await read();
    expect(c.complete).toBe(true);
    expect(c.nodes.get(ref("job", f.job))).toMatchObject({ title: "Job", aliases: [] });
    const output = JSON.stringify([...c.nodes]);
    for (const value of [sheet, assigned]) {
      expect(output).not.toContain(value);
      expect(match(c, value).matches).toEqual([]);
    }
  });

  it("resolves both the assigned job code and original sheet number independently", async () => {
    await db.query(
      "update job_sheets set number='JS-2026-0073',job_number='00073-HK' where id=$1",
      [f.job],
    );
    const c = await read();
    for (const number of ["00073-hk", "JS-2026-0073"])
      expect(match(c, number).matches).toEqual([ref("job", f.job)]);
    expect(match(c, "00073").matches).toEqual([]);
    expect(c.nodes.get(ref("job", f.job))?.title).toBe("00073-HK");
    await db.query("update job_sheets set number='Tel-91234567' where id=$1", [f.job]);
    const assignedOnly = await read();
    expect(match(assignedOnly, "00073-HK").matches).toEqual([ref("job", f.job)]);
    expect(JSON.stringify([...assignedOnly.nodes])).not.toContain("Tel-91234567");
  });

  it("keeps unsafe numbers and free-form client stages out of every projected field", async () => {
    await db.query(
      "update clients set onboarding_status='private.person@example.invalid' where id=$1",
      [f.linked],
    );
    await db.query("update job_sheets set job_number='Tel-91234567' where id=$1", [f.job]);
    await db.query(
      "insert into quotes(number,created_by,lead_id) values('HKD24000',$1,$2),('Q-HKD24000',$1,$2),('Q202698732',$1,$2),('Q202698733-HKD24000',$1,$2)",
      [f.owner, f.lead],
    );
    const c = await read();
    expect(c.complete).toBe(true);
    for (const value of ["HKD24000", "Tel-91234567", "private.person@example.invalid"]) {
      expect(JSON.stringify([...c.nodes])).not.toContain(value);
      expect(match(c, value).matches).toEqual([]);
    }
    expect(c.nodes.get(ref("client", f.linked))?.stage).toBe("unknown");
    expect(match(c, "J-ALONE").matches).toEqual([ref("job", f.job)]);
    expect(match(c, "Q202698732").matches).toHaveLength(1);
  });

  it("never assigns current action aliases to work or promotes history when the newest draft is denied", async () => {
    const {
      rows: [{ id: history }],
    } = await db.query(
      `
      with original as (
        select q.*,r.client_digest,r.consent_digest,gen_random_uuid() prior,gen_random_uuid() review,
          encode(sha256(convert_to(q.offer::text,'UTF8')),'hex') digest
        from sales_quotation_drafts q join sales_quotation_reviews r on r.id=q.review_id where q.id=$1
      ), review as (
        insert into sales_quotation_reviews(id,owner_id,brief_id,client_digest,consent_digest,state,expires_at)
        select review,owner_id,brief_id,client_digest,consent_digest,'saved',now() from original returning id
      ), receipt as (
        insert into command_receipts(scope,actor_id,idempotency_key,request_hash,result)
        select 'sales.quotation.draft',owner_id,review::text,digest,jsonb_build_object('id',prior,'digest',digest) from original returning id
      ), decision as (
        insert into command_receipts(scope,actor_id,idempotency_key,request_hash,result)
        select 'sales.quotation.decision',reviewer_id,prior::text,digest,jsonb_build_object('status','rejected','digest',digest) from original returning id
      )
      insert into sales_quotation_drafts(id,owner_id,brief_id,review_id,receipt_id,offer,reviewer_id,status,decision_receipt,submitted_at,decision_at,created_at,notes)
        select o.prior,o.owner_id,o.brief_id,r.id,c.id,o.offer,o.reviewer_id,'rejected',d.id,now(),now(),o.created_at-interval '1 day','Earlier review'
        from original o,review r,receipt c,decision d returning id`,
      [f.privateQuotes[0]],
    );
    f.sales.overrides.push({
      profileId: f.owner,
      capability: "quotes.view",
      effect: "deny",
      resourceType: "sales_quotation_draft",
      resourceId: f.privateQuotes[0],
    });
    const c = await read();
    expect(c.nodes.has(ref("quotation", "private:" + f.privateQuotes[0]))).toBe(false);
    expect(c.nodes.get(ref("quotation", "private:" + history))?.aliases).toEqual([]);
    const opaque = [...c.nodes.values()]
      .flatMap((n) => n.aliases)
      .filter((a) => /^[a-f0-9]{24}$/i.test(a));
    expect(opaque).toEqual([ref("quotation", "private:" + f.privateQuotes[1])]);
    for (const key of [
      "task:" + f.lone,
      "lead:" + f.lead,
      "proposal-opportunity:" + f.first,
      "quote:" + f.briefs[0] + ":routing",
      "quote:" + f.replacement + ":routing",
    ])
      expect(match(c, refFor(f.owner, key)).matches).toEqual([]);
  });

  it("matches literal safe titles, stable task references beyond 50 and colliding display codes", async () => {
    const c = await read();
    expect(match(c, "[a+b]").matches).toEqual([ref("opportunity", f.first)]);
    expect(match(c, "Cafe\u0301    LAUNCH").matches).toEqual([ref("brief", f.briefs[0])]);
    for (const value of [
      ".*",
      "9123",
      "hiddenMemo",
      "recipient",
      "privateBody",
      "secretPricing",
      "76543",
      "secretEnquiry",
      "internalPlan",
    ]) {
      expect(match(c, value).matches).toEqual([]);
      // Short digit strings can occur by chance in owner-scoped hashes.
      const display = [...c.nodes.values()].map(({ title, stage, detail, aliases }) => [
        title,
        stage,
        detail.split(" · ")[0],
        ...aliases.filter((a) => !/^[a-f0-9]{6,24}$/i.test(a)),
      ]);
      expect(JSON.stringify(display)).not.toContain(value);
    }
    const late = ref("task", f.tasks[50]);
    expect(match(c, late).matches).toEqual([ref("task", f.tasks[50])]);
    expect(match(c, late, { namedClient: "Orchid" })).toEqual({
      matches: [],
      conflict: "named_client",
    });
    const code = refFor(f.owner, f.lone).slice(0, 6);
    expect(match(c, code).matches).toEqual([ref("task", f.lone)]);
    const collision = new Map(c.nodes);
    const other = collision.get(ref("task", f.shared))!;
    collision.set(other.reference, { ...other, aliases: [...other.aliases, code] });
    expect(match({ ...c, nodes: collision }, code).matches.sort()).toEqual(
      [other.reference, ref("task", f.lone)].sort(),
    );
    expect(match({ ...c, nodes: collision }, ref("task", f.shared)).matches).toEqual([
      other.reference,
    ]);
  });

  it("rejects foreign project links, mixed project subjects and restricted callback contacts", async () => {
    const project = (
      await db.query(
        "insert into projects(owner,account_id,quote_id,name) values($1,$2,$3,'Conflicting project') returning id",
        [f.owner, f.second, f.replacement],
      )
    ).rows[0].id;
    await db.query("update tasks set project_id=$1 where id=$2", [project, f.lone]);
    const member = (
      await db.query(
        "insert into campaign_members(campaign_id,follow_up_owner,follow_up_status) values($1,$2,'task_created') returning id",
        [f.campaign, f.owner],
      )
    ).rows[0].id;
    const callback = (
      await db.query(
        "insert into tasks(title,description,assigned_to) values('Roster guest','Campaign member: '||$1::text,$2) returning id",
        [member, f.owner],
      )
    ).rows[0].id;
    const c = await read();
    expect(c.nodes.get(ref("callback", callback))?.parentReference).toBeNull();
    expect(JSON.stringify([...c.nodes])).not.toContain("Roster guest");
    expect(c.nodes.has(ref("task", f.lone))).toBe(false);
    f.sales.overrides.push({
      profileId: f.owner,
      capability: "campaigns.view",
      effect: "deny",
      resourceType: "campaign_member",
      resourceId: member,
    });
    expect((await read()).nodes.has(ref("callback", callback))).toBe(false);
  });

  it("does not reveal a restricted replacement through a deal or its related work", async () => {
    f.sales.overrides.push({
      profileId: f.owner,
      capability: "quotes.view",
      effect: "deny",
      resourceType: "quote",
      resourceId: f.quote,
    });
    const c = await read();
    expect(c.complete).toBe(true);
    const json = JSON.stringify([...c.nodes]);
    for (const value of [f.quote, f.replacement, f.first, f.work, "Q-CURRENT"])
      expect(json).not.toContain(value);
  });

  it("drops ambiguous reverse links and renewals with an inaccessible baseline deal", async () => {
    await db.query("update quotes set deal_id=null where id=any($1::uuid[])", [
      [f.quote, f.replacement],
    ]);
    await db.query(
      "insert into deals(name,owner,account_id,quote_id) values('Mixed path',$1,$2,$3)",
      [f.owner, f.account, f.replacement],
    );
    const ambiguous = await read();
    expect(JSON.stringify([...ambiguous.nodes])).not.toContain(f.replacement);
    await db.query("update quotes set deal_id=$1 where id=any($2::uuid[])", [
      f.first,
      [f.quote, f.replacement],
    ]);
    await db.query("update engagements set quote_id=$1 where id=$2", [f.replacement, f.renewal]);
    f.sales.overrides.push({
      profileId: f.owner,
      capability: "accounts.view",
      effect: "deny",
      resourceType: "deal",
      resourceId: f.first,
    });
    const denied = await read();
    expect(JSON.stringify([...denied.nodes])).not.toContain(f.replacement);
    expect(denied.nodes.has(ref("renewal", f.renewal))).toBe(false);
  });

  it("fails closed at every source without leaking partial matches", async () => {
    vi.mocked(access.leadConsent).mockRejectedValueOnce(new Error("consent unavailable"));
    expect(await read()).toEqual({ complete: false, unavailable: ["consent"], nodes: new Map() });
    for (const [source, pattern] of [
      ["clients", "from accounts"],
      ["lead_drafts", "from sales_lead_drafts"],
      ["briefs", "from sales_campaign_briefs"],
      ["private_quotations", "from sales_quotation_drafts"],
      ["conversions", "from official_quotation_conversions"],
      ["quotations", "from quotes q join profiles"],
      ["jobs", "from job_sheets"],
      ["opportunities", "from deals"],
      ["renewals", "from engagements"],
      ["tasks", "from tasks"],
      ["campaigns", "from campaigns"],
    ]) {
      const c = await read(f.sales, {
        query(sql, params) {
          if (sql.toLowerCase().includes(pattern)) throw new Error("private failure");
          return (db as Queryable).query(sql, params);
        },
      });
      expect(c, source).toEqual({ complete: false, unavailable: [source], nodes: new Map() });
      expect(match(c, "Orchid").matches).toEqual([]);
    }
  });
});
