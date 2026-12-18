import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, types as pgTypes } from "pg";
import { afterAll, beforeAll, onTestFinished, vi } from "vitest";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import type { ProposalAlternativesInput } from "@/lib/proposal-alternatives";
import type { Profile } from "@/lib/types";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
import type { Queryable } from "@/server/db/neon.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import * as leadAccess from "../lead-draft-access.server";

const local = vi.hoisted(() => ({ pool: null as Pool | null }));
vi.mock("@/server/db/neon.server", () => ({
  query: async (sql: string, params: readonly unknown[] = [], db?: Queryable) =>
    (await (db ?? local.pool!).query(sql, [...params])).rows,
  queryOne: async (sql: string, params: readonly unknown[] = [], db?: Queryable) =>
    (await (db ?? local.pool!).query(sql, [...params])).rows[0] ?? null,
  transaction: async <Result>(work: (db: Queryable) => Promise<Result>) => {
    const client = await local.pool!.connect();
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

const connectionString = process.env.DATABASE_TEST_URL;
export const hasProposalDatabase = Boolean(connectionString);

export function useProposalDatabase() {
  beforeAll(async () => {
    const target = new URL(connectionString!);
    if (
      !/^postgres(?:ql)?:$/.test(target.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) ||
      target.pathname !== "/clientops_uat" ||
      target.search ||
      target.hash
    )
      throw new Error("Proposal tests require a disposable loopback clientops_uat database");
    local.pool = new Pool({
      connectionString,
      types: {
        getTypeParser: ((oid: number, format?: "text" | "binary") =>
          oid === 1700
            ? Number
            : pgTypes.getTypeParser(oid, format)) as typeof pgTypes.getTypeParser,
      },
    });
    await runClientOpsMigrations(
      local.pool,
      await Promise.all(
        CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
          path,
          sql: await readFile(path, "utf8"),
        })),
      ),
    );
  }, 60000);
  afterAll(async () => {
    await local.pool?.end();
    local.pool = null;
  });
}

export async function proposalFixture(kind: "lead" | "client" = "lead") {
  const db = local.pool!;
  const ownerId = randomUUID();
  const otherId = randomUUID();
  const readerClient = "grok-uat";
  const issuer = "https://uat.neon.tech/clientops_uat/auth";
  for (const [key, value] of Object.entries({
    APP_BASE_URL: "https://clientops-uat-20260930.vercel.app",
    VERCEL_PROJECT_ID: "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ",
    VERCEL_ENV: "production",
    CLIENTOPS_SALES_PILOT: "true",
    CLIENTOPS_NATIVE_OPS: "true",
    CLIENTOPS_NATIVE_CUTOVER: "true",
    CLIENTOPS_MCP_OAUTH: "true",
    CLIENTOPS_OPS_EXPLAIN: "false",
    CLIENTOPS_OPS_SIMULATE: "true",
    CLIENTOPS_LEAD_DRAFTS: "true",
    CLIENTOPS_LEAD_DRAFT_OWNER: ownerId,
    CLIENTOPS_LEAD_DRAFT_CLIENT: createHash("sha256").update(readerClient).digest("hex"),
    CLIENTOPS_LEAD_DRAFT_KEY: "cd".repeat(32),
    CLIENTOPS_CALLBACK_ISSUER_PIN: issuer,
    CLIENTOPS_CALLBACK_BRANCH_PIN: "br-local",
    CLIENTOPS_CALLBACK_ENDPOINT_PIN: "ep-local",
    NEON_AUTH_URL: issuer,
    CLIENTOPS_PROPOSAL_ALTERNATIVES: "true",
  }))
    vi.stubEnv(key, value);
  const consent = vi.spyOn(leadAccess, "leadConsent").mockResolvedValue("a".repeat(64));
  onTestFinished(() => {
    consent.mockRestore();
    vi.unstubAllEnvs();
  });

  const leadId = randomUUID();
  const clientId = randomUUID();
  const accountId = randomUUID();
  const dealId = randomUUID();
  const rateId = randomUUID();
  const service = "Campaign artwork " + rateId.slice(0, 8);
  await db.query(
    `insert into profiles(id,email,name,role,status,timezone)
     select id, id || '@example.invalid', 'Proposal Sales', 'sales','active','Asia/Singapore'
     from unnest($1::text[]) as people(id)`,
    [[ownerId, otherId]],
  );
  const profile = (await db.query<Profile>("select * from profiles where id=$1", [ownerId]))
    .rows[0];
  const owner = await loadAuthorizationForProfile(profile, db);
  await db.query("insert into accounts(id,name,account_owner) values($1,$2,$3)", [
    accountId,
    "Studio account " + accountId,
    ownerId,
  ]);
  await db.query(
    "insert into clients(id,company_name,account_id,account_owner) values($1,'Harbour Studio',$2,$3)",
    [clientId, accountId, ownerId],
  );
  await db.query(
    "insert into leads(id,company_name,assigned_to,source) values($1,'Harbour Retail',$2,'email')",
    [leadId, ownerId],
  );
  await db.query(
    `insert into deals(id,owner,lead_id,account_id,name,stage,probability,value,expected_close_date)
     values($1,$2,$3,$4,'Winter launch','qualified',40,400,'2099-02-01')`,
    [dealId, ownerId, kind === "lead" ? leadId : null, kind === "client" ? accountId : null],
  );
  await db.query(
    "insert into pricing_templates(id,service,currency,unit_price,active) values($1,$2,'HKD',100.01,true)",
    [rateId, service],
  );
  const templateId = (
    await db.query<{ id: string }>(
      "select id from quote_templates where active and business_unit='fimmick'",
    )
  ).rows[0].id;
  const line = {
    rate_id: rateId,
    quantity: 1,
    description: "Launch artwork",
    rights: "Owned channels",
  };
  const input: ProposalAlternativesInput = {
    opportunity_reference: refFor(ownerId, "proposal-opportunity:" + dealId),
    title: "Winter campaign " + dealId.slice(0, 8),
    objective: "Generate retail enquiries",
    audience: "Local shoppers",
    kpi: "80 enquiries",
    template_id: templateId,
    currency: "HKD",
    planned_budget: 150,
    payment_terms: "Net 30",
    valid_until: "2099-01-31",
    preference: "within_budget",
    options: [
      {
        name: "Launch",
        summary: "One launch visual",
        timeline: "One week",
        dependencies: "Approved copy",
        exclusions: "Photography",
        deliverables: [{ ...line, pricing: { mode: "standard" } }],
      },
      {
        name: "Launch and follow-up",
        summary: "Two campaign visuals",
        timeline: "Two weeks",
        dependencies: "Product images",
        exclusions: "Paid media",
        deliverables: [
          {
            ...line,
            quantity: 2,
            description: "Launch and reminder artwork",
            pricing: { mode: "discount", discount: 12.5, reason: "Reuse approved layout" },
          },
        ],
      },
    ],
  };
  return {
    db,
    ownerId,
    otherId,
    owner,
    readerClient,
    leadId,
    clientId,
    accountId,
    dealId,
    rateId,
    templateId,
    service,
    input,
    consent,
  };
}

export type ProposalFixture = Awaited<ReturnType<typeof proposalFixture>>;

export function proposalReviewId(reviewUrl: string) {
  const id = new URL(reviewUrl).searchParams.get("id");
  if (!id) throw new Error("Missing proposal review ID");
  return id;
}

export async function saveProposalSet({ ownerId, input }: ProposalFixture) {
  const { prepareProposalAlternatives, reviewProposalOptions } =
    await import("@/server/commands/proposal-alternatives.server");
  const preview = await prepareProposalAlternatives(ownerId, input);
  const saved = await reviewProposalOptions(ownerId, proposalReviewId(preview.review_url), "save");
  if (saved.status !== "saved") throw new Error("Expected a saved proposal option set");
  return saved;
}
