import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, types, type PoolClient } from "pg";
import { vi } from "vitest";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { briefingDay } from "@/lib/sales-briefing";
import type { Profile } from "@/lib/types";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
import * as access from "../lead-draft-access.server";
import * as database from "@/server/db/neon.server";
import * as notifications from "@/server/repositories/notifications";

// Keep the commands and reads on the same rollback-only PostgreSQL connection.
export async function sessionTestTransaction(pool: Pool) {
  const db = await pool.connect();
  await db.query("begin isolation level repeatable read");
  // Approval notifications normally enumerate unrelated profiles via the
  // global pool. Keep the fixture self-contained.
  vi.spyOn(notifications, "listApproverProfileIds").mockResolvedValue([]);
  vi.spyOn(database, "transaction").mockImplementation((work) =>
    work({
      query: (text, values) =>
        /^set transaction isolation/i.test(text)
          ? Promise.resolve({ rows: [] })
          : (db as database.Queryable).query(text, values),
    }),
  );
  return db;
}

// Enforce the session's read-only contract in PostgreSQL, including calls
// made through nested helpers. Roll back the local setting before the next command.
export async function readOnlySession<T>(db: PoolClient, read: () => Promise<T>) {
  await db.query("savepoint session_read");
  try {
    await db.query("set local transaction_read_only=on");
    return await read();
  } finally {
    await db.query("rollback to savepoint session_read");
    await db.query("release savepoint session_read");
  }
}

export async function clientSessionPool(numeric = false) {
  const url = new URL(process.env.DATABASE_TEST_URL!);
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.pathname !== "/clientops_uat" ||
    url.search
  )
    throw new Error("Expected disposable loopback clientops_uat");
  const pool = new Pool({
    connectionString: url.href,
    ...(numeric && {
      types: {
        getTypeParser: ((oid: number, format?: "text" | "binary") =>
          oid === 1700 ? Number : types.getTypeParser(oid, format)) as typeof types.getTypeParser,
      },
    }),
  });
  try {
    await runClientOpsMigrations(
      pool,
      await Promise.all(
        CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
          path,
          sql: await readFile(path, "utf8"),
        })),
      ),
    );
    return pool;
  } catch (error) {
    await pool.end();
    throw error;
  }
}

export const binding = "a".repeat(64);
const legacy = "b".repeat(64);
const clientDigest = "c".repeat(64);

export async function clientSessionActors(db: PoolClient) {
  async function actor(role: Profile["role"]) {
    const id = randomUUID();
    const { rows } = await db.query<Profile>(
      "insert into profiles(id,email,name,role,status) values($1,$2,$1,$3,'active') returning *",
      [id, id + "@example.invalid", role],
    );
    return loadAuthorizationForProfile(rows[0], db);
  }
  const sales = await actor("sales"),
    other = await actor("sales"),
    restricted = await actor("accounting");
  const owner = sales.actor.profileId;
  const issuer = "https://uat.neon.tech/clientops_uat/auth";
  for (const [key, value] of Object.entries({
    APP_BASE_URL: "https://clientops-uat-20260930.vercel.app",
    VERCEL_PROJECT_ID: "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ",
    VERCEL_ENV: "production",
    CLIENTOPS_NATIVE_OPS: "true",
    CLIENTOPS_NATIVE_CUTOVER: "true",
    CLIENTOPS_MCP_OAUTH: "true",
    CLIENTOPS_SALES_PILOT: "true",
    CLIENTOPS_OPS_EXPLAIN: "false",
    CLIENTOPS_OPS_SIMULATE: "true",
    CLIENTOPS_LEAD_DRAFTS: "true",
    CLIENTOPS_LEAD_DRAFT_OWNER: owner,
    CLIENTOPS_LEAD_DRAFT_CLIENT: clientDigest,
    CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
    CLIENTOPS_CALLBACK_ISSUER_PIN: issuer,
    CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
    CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
    NEON_AUTH_URL: issuer,
    CLIENTOPS_LEAD_SAVED_BINDINGS: binding + ":" + legacy,
    CLIENTOPS_CAMPAIGN_BRIEFS: "true",
    CLIENTOPS_QUOTATION_DRAFTS: "true",
    CLIENTOPS_CAMPAIGN_PILOT: "true",
  }))
    vi.stubEnv(key, value);
  vi.spyOn(access, "leadConsent").mockResolvedValue(binding);
  const now = new Date().toISOString();
  const day = { ...briefingDay(now, "Asia/Singapore"), now };
  return { sales, other, restricted, owner, day, actor };
}

export async function clientSessionFixture(db: PoolClient) {
  const { sales, other, restricted, owner, day, actor } = await clientSessionActors(db);
  const now = day.now;
  const sql = async (text: string, ...params: unknown[]) => (await db.query(text, params)).rows;
  const account = randomUUID(),
    second = randomUUID(),
    foreign = randomUUID(),
    contact = randomUUID(),
    linked = randomUUID(),
    standalone = randomUUID(),
    lead = randomUUID(),
    backed = randomUUID();
  await sql(
    "insert into accounts(id,name,account_owner) values($1,'Orchid & Co',$4),($2,'Pine Works',$4),($3,'Foreign only',$5)",
    account,
    second,
    foreign,
    owner,
    other.actor.profileId,
  );
  await sql(
    "insert into account_contacts(id,account_id,name,email) values($1,$2,'Shared contact','recipient@example.invalid'),(gen_random_uuid(),$3,'Shared contact','recipient@example.invalid')",
    contact,
    account,
    second,
  );
  await sql(
    "insert into clients(id,company_name,account_owner,account_id) values($1,'Orchid Trading',$3,$4),($2,'Solo Studio',$3,null)",
    linked,
    standalone,
    owner,
    account,
  );
  await sql(
    "insert into leads(id,company_name,assigned_to,account_id) values($1,'Orchid & Co enquiry',$3,null),($2,'Trading enquiry',$3,$4)",
    lead,
    backed,
    owner,
    account,
  );
  const product = randomUUID(),
    renewal = randomUUID(),
    first = randomUUID(),
    next = randomUUID();
  await sql("insert into products(id,name,billing_type) values($1,'Support','retainer')", product);
  await sql(
    "insert into engagements(id,client_id,product_id,owner,billing_period,renewal_date,status) values($1,$2,$3,$4,'monthly',current_date+10,'active')",
    renewal,
    linked,
    product,
    owner,
  );
  await sql(
    "insert into deals(id,name,owner,account_id,renewal_engagement_id) values($1,'Summer [A+B]',$3,$4,null),($2,'Winter extension',$3,$4,$5)",
    first,
    next,
    owner,
    account,
    renewal,
  );
  const campaign = randomUUID(),
    session = randomUUID();
  await sql(
    "insert into campaigns(id,name,type,status,owner) values($1,'Spring event','webinar','active',$2)",
    campaign,
    owner,
  );
  await sql(
    "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$2,'Morning workshop',now(),now()+interval '1 hour','Asia/Singapore')",
    session,
    campaign,
  );
  const tasks = (
    await sql(
      `insert into tasks(title,description,assigned_to,due_date)
    select 'Check '||i,'hiddenMemo',$1,current_date-60+i from generate_series(1,51) i returning id`,
      owner,
    )
  ).map((r): string => r.id);
  const lone = randomUUID(),
    shared = randomUUID(),
    work = randomUUID(),
    unsafe = randomUUID(),
    hidden = randomUUID(),
    ambiguous = randomUUID();
  await sql(
    `insert into tasks(id,title,assigned_to,account_id,contact_id,deal_id) values
    ($1,'Check artwork',$5,null,null,null),($2,'Check artwork',$5,null,$6,null),
    ($3,'Summer artwork',$5,null,null,$7),($4,'Call +852 9123 4567',$5,null,null,null),
    ($8,'Secret cross-owner',$5,$9,null,null),($10,'Ambiguous artwork',$5,$11,$6,null)`,
    lone,
    shared,
    work,
    unsafe,
    owner,
    contact,
    first,
    hidden,
    foreign,
    ambiguous,
    second,
  );
  const accepted = randomUUID(),
    version = randomUUID(),
    job = randomUUID(),
    quote = randomUUID(),
    replacement = randomUUID();
  await sql(
    `insert into quotes(id,number,created_by,status,account_id,deal_id,parent_quote_id,client_id,lead_id) values
    ($1,'Q-ORIG',$2,'revised',$3,$4,null,$7,null),($5,'Q-CURRENT',$2,'draft',$3,$4,$1,$7,null),($6,'Q-ACCEPTED',$2,'accepted',null,null,null,null,$8)`,
    quote,
    owner,
    account,
    first,
    replacement,
    accepted,
    linked,
    lead,
  );
  await sql("update deals set quote_id=$1 where id=$2", replacement, first);
  await sql(
    "insert into quote_versions(id,quote_id,version_number,reason,snapshot,created_by) values($1,$2,1,'accepted','{}',$3)",
    version,
    accepted,
    owner,
  );
  await sql("update quotes set accepted_version_id=$1 where id=$2", version, accepted);
  await sql(
    "insert into job_sheets(id,number,quote_id,accepted_quote_version_id,sales_owner) values($1,'J-ALONE',$2,$3,$4)",
    job,
    accepted,
    version,
    owner,
  );
  const manager = (await actor("manager")).actor.profileId;
  async function receipt(scope: string, key: string, result: object, actor = owner) {
    return (
      await sql(
        "insert into command_receipts(scope,actor_id,idempotency_key,request_hash,result) values($1,$2,$3,repeat('e',64),$4) returning id",
        scope,
        actor,
        key,
        result,
      )
    )[0].id as string;
  }
  const drafts: string[] = [],
    briefs: string[] = [],
    privateQuotes: string[] = [];
  let sourceReceipt = "";
  for (let i = 0; i < 11; i++) {
    const id = randomUUID(),
      review = randomUUID();
    drafts.push(id);
    const saved = await receipt("sales.lead.draft", review, { id });
    if (!i) sourceReceipt = saved;
    await sql(
      "insert into sales_lead_reviews(id,owner_id,client_digest,consent_digest,match_digest,expires_at,state) values($1,$2,$3,$4,$3,now(),'saved')",
      review,
      owner,
      clientDigest,
      i ? binding : legacy,
    );
    await sql(
      `insert into sales_lead_drafts(id,owner_id,review_id,receipt_id,company_name,source,enquiry_text,next_step,created_at)
      values($1,$2,$3,$4,$5,'email','secretEnquiry','internalPlan',now()+$6*interval '1 second'-interval '1 day')`,
      id,
      owner,
      review,
      saved,
      i ? "Private sample " + i : "Orchid & Co",
      i,
    );
  }
  const converted = randomUUID(),
    convertedLead = randomUUID();
  for (let i = 0; i < 6; i++) {
    const id = randomUUID(),
      review = randomUUID(),
      q = randomUUID(),
      qr = randomUUID();
    briefs.push(id);
    privateQuotes.push(q);
    const saved = await receipt("sales.campaign.brief", review, { id });
    await sql(
      "insert into sales_campaign_brief_reviews(id,owner_id,draft_id,client_digest,consent_digest,state,expires_at) values($1,$2,$3,$4,$5,'saved',now())",
      review,
      owner,
      drafts[0],
      clientDigest,
      binding,
    );
    const [{ hash }] = await sql(
      `insert into sales_campaign_briefs(id,owner_id,draft_id,review_id,receipt_id,brief,created_at)
      values($1,$2,$3,$4,$5,$6,now()+$7*interval '1 second'-interval '1 day')
      returning encode(sha256(convert_to(brief::text,'UTF8')),'hex') hash`,
      id,
      owner,
      drafts[0],
      review,
      saved,
      {
        lead_receipt: sourceReceipt,
        company: "Orchid & Co",
        enquiry: "secretEnquiry",
        next_step: "internalPlan",
        title: i ? "Workshop " + i : "Café launch",
        objective: "internalPlan",
        email_subject: "privateSubject",
        email_body: "privateBody",
        whatsapp_message: "privateMessage",
      },
      i,
    );
    await sql(
      "insert into sales_quotation_reviews(id,owner_id,brief_id,client_digest,consent_digest,state,expires_at) values($1,$2,$3,$4,$5,'saved',now())",
      qr,
      owner,
      id,
      clientDigest,
      binding,
    );
    const offer = {
      company: "Orchid & Co",
      brief_id: id,
      reviewer_id: manager,
      campaign_receipt: saved,
      source_hash: hash,
      currency: "HKD",
      total: 76543,
      lines: [{ reason: "secretPricing" }],
    };
    const [{ digest }] = await sql(
      "select encode(sha256(convert_to($1::jsonb::text,'UTF8')),'hex') digest",
      offer,
    );
    const decision =
      i === 1
        ? await receipt("sales.quotation.decision", q, { digest, status: "approved" }, manager)
        : null;
    await sql(
      `insert into sales_quotation_drafts(id,owner_id,brief_id,review_id,receipt_id,offer,reviewer_id,status,decision_receipt,submitted_at,decision_at,created_at)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,now()+$11*interval '1 second'-interval '1 day')`,
      q,
      owner,
      id,
      qr,
      await receipt("sales.quotation.draft", qr, { id: q, digest }),
      offer,
      manager,
      decision ? "approved" : "draft",
      decision,
      decision ? now : null,
      i,
    );
    if (!decision) continue;
    await sql(
      "insert into leads(id,company_name,assigned_to) values($1,'Orchid & Co',$2)",
      convertedLead,
      owner,
    );
    await sql(
      "insert into quotes(id,number,created_by,approved_by,lead_id,status) values($1,'Q-CONVERTED',$2,$3,$4,'approved')",
      converted,
      owner,
      manager,
      convertedLead,
    );
    const snapshot = { number: "Q-CONVERTED", company: offer.company };
    const [proof] = await sql(
      `select encode(sha256(convert_to(jsonb_build_array(q.id,q.number,q.created_by,q.approved_by,q.lead_id,q.client_id,q.account_id,q.deal_id,q.contact_id,q.currency,q.total_value,q.line_items,q.valid_until,q.quote_template_id,q.business_unit,q.cover_text,q.assumptions,q.payment_terms,q.terms_and_conditions,q.document_sections,q.parent_quote_id)::text,'UTF8')),'hex') commercial,
      encode(sha256(convert_to($2::jsonb::text,'UTF8')),'hex') snapshot, encode(sha256(repeat('x',120)::bytea),'hex') pdf from quotes q where id=$1`,
      converted,
      snapshot,
    );
    await sql(
      `insert into official_quotation_conversions(draft_id,owner_id,lead_id,quote_id,decision_receipt,conversion_receipt,approved_digest,commercial_digest,snapshot,pdf,pdf_digest)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,repeat('x',120)::bytea,$10)`,
      q,
      owner,
      convertedLead,
      converted,
      decision,
      await receipt("sales.quotation.convert", q, { ...proof, quote: converted, digest }),
      digest,
      proof.commercial,
      snapshot,
      proof.pdf,
    );
  }
  return {
    sales,
    other,
    restricted,
    owner,
    day,
    account,
    second,
    foreign,
    linked,
    standalone,
    lead,
    backed,
    first,
    next,
    renewal,
    campaign,
    session,
    tasks,
    lone,
    shared,
    work,
    unsafe,
    hidden,
    ambiguous,
    quote,
    replacement,
    accepted,
    job,
    drafts,
    briefs,
    privateQuotes,
    converted,
    convertedLead,
  };
}
