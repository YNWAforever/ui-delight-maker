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

  it("matches literal safe titles, full task actions beyond 50 and colliding display codes", async () => {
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
    const late = refFor(f.owner, "task:" + f.tasks[50]);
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
    expect(match({ ...c, nodes: collision }, refFor(f.owner, "task:" + f.shared)).matches).toEqual([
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
