import {
  getCampaignWithMembers,
  getCampaignWithAttendeeSummary,
  listCampaignAttendeeImportSection,
} from "@/server/repositories/campaigns";
import { listConsultations, saveCallbacks } from "@/server/commands/campaign-callbacks.server";
import { availableMcpTools, executeMcpTool } from "@/lib/mcp/tools.server";
import {
  recordDelivery,
  previewAudience,
  exportAudience,
} from "@/server/commands/campaign-outreach.server";
import { resolveReportIssues, finalizeAttendance } from "@/server/imports/webinar.server";
import { createImportService } from "@/server/imports/import-session.server";
import { productionImportHandler } from "@/server/imports/import-actions.server";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/server/db/neon.server";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";
import { getParticipationSummary } from "@/server/repositories/campaign-sessions";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
const h = vi.hoisted(() => ({ pool: null as Pool | null }));
vi.mock("@/server/db/neon.server", () => ({
  query: async (sql: string, v: unknown[], db?: Queryable) =>
    (await (db ?? h.pool!).query(sql, v)).rows,
  queryOne: async (sql: string, v: unknown[], db?: Queryable) =>
    (await (db ?? h.pool!).query(sql, v)).rows[0] ?? null,
  transaction: async <T>(fn: (db: Queryable) => Promise<T>) => {
    const c = await h.pool!.connect();
    try {
      await c.query("begin");
      const result = await fn(c as unknown as Queryable);
      await c.query("commit");
      return result;
    } catch (e) {
      await c.query("rollback");
      throw e;
    } finally {
      c.release();
    }
  },
}));
const owner = randomUUID(),
  campaign = randomUUID(),
  sid = randomUUID(),
  member = randomUUID();
const ctx = (id: string = owner) =>
  ({
    actor: {
      profileId: id,
      role: "sales",
      status: "active",
      managedTeamIds: [],
      managedDepartmentIds: [],
      directReportIds: [],
    },
    session: { profile: { id } },
    overrides: [],
    now: new Date(),
  }) as unknown as RequestAuthorization;
describe.runIf(Boolean(process.env.DATABASE_TEST_URL))("webinar records", () => {
  beforeAll(async () => {
    const p = (h.pool = new Pool({ connectionString: process.env.DATABASE_TEST_URL }));
    await runClientOpsMigrations(
      p,
      await Promise.all(
        CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
          path,
          sql: await readFile(path, "utf8"),
        })),
      ),
    );
    await p.query(
      "insert into profiles(id,name,email,role,status) values($1,$1,$2,'sales','active')",
      [owner, owner + "@test.invalid"],
    );
    await p.query(
      "insert into campaigns(id,name,type,status,owner) values($1,'Pilot webinar','webinar','active',$2)",
      [campaign, owner],
    );
    await p.query(
      "insert into campaign_members(id,campaign_id,raw_contact_name,attendee_status) values($1,$2,'Sample','unknown')",
      [member, campaign],
    );
    await p.query(
      "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$2,'Example',now()-interval '2 hours',now()-interval '1 hour','Asia/Hong_Kong')",
      [sid, campaign],
    );
  }, 60000);
  afterAll(async () => {
    if (!h.pool) return;
    await h.pool.query("delete from command_receipts where actor_id=$1", [owner]);
    await h.pool.query("delete from tasks where assigned_to=$1", [owner]);
    await h.pool.query("delete from import_sessions where actor_profile_id=$1", [owner]);
    await h.pool.query("delete from campaign_sessions where campaign_id=$1", [campaign]);
    await h.pool.query("delete from campaign_delivery_events where campaign_id=$1", [campaign]);
    await h.pool.query("delete from campaign_members where campaign_id=$1", [campaign]);
    await h.pool.query("delete from campaigns where id=$1", [campaign]);
    await h.pool.query("delete from profiles where id=$1", [owner]);
    await h.pool.end();
  });
  it("does not treat legacy members as having attended or expose other owners", async () => {
    expect(await getParticipationSummary(ctx(), sid)).toMatchObject({
      active: 0,
      attendedRegistered: 0,
      reportComplete: false,
    });
    await expect(getParticipationSummary(ctx(randomUUID()), sid)).rejects.toThrow();
  });
  it("imports registrants, reconciles reports and requires finalization", async () => {
    vi.stubEnv("CLIENTOPS_CAMPAIGN_PILOT", "true");
    vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
    await h.pool!.query(
      "insert into campaign_pilot_access values($1,true,true,now()+interval '1 day')",
      [owner],
    );
    const service = createImportService({ handler: productionImportHandler });
    async function load(mode: string, rows: string[]) {
      const preview = await service.previewImport(ctx(), {
        kind: "event",
        campaignId: campaign,
        sourceNamespace: "webinar:" + sid + ":" + mode,
        csvText: ["registrant_id,email,status,source_at,consultation", ...rows].join("\n"),
      });
      const request = {
        sessionId: preview.sessionId,
        previewHash: preview.previewHash,
        idempotencyKey: randomUUID(),
      };
      let result = await service.commitImport(ctx(), request);
      while (result.state === "paused") result = await service.resumeImport(ctx(), request);
      expect(
        result.rows.filter((r) => !["succeeded", "skipped"].includes(String(r.status))),
      ).toEqual([]);
    }
    const records = Array.from(
      { length: 100 },
      (_, i) =>
        i +
        ",p" +
        i +
        "@customer.test," +
        (i >= 95 ? "cancelled" : "registered") +
        ",2026-01-01T00:00:00Z," +
        (i < 8 ? "yes" : ""),
    );
    await load("registration", records);
    await expect(finalizeAttendance(ctx(), sid, 100)).rejects.toThrow();
    const report = records
      .slice(0, 95)
      .map(
        (_, i) =>
          i +
          ",p" +
          i +
          "@customer.test," +
          (i < 70 ? "attended" : i < 90 ? "no_show" : "unknown") +
          ",2026-01-02T00:00:00Z,",
      );
    await load("attendance", [...report, report[0]]);
    await load("registration", records.slice(0, 2));
    expect(await getParticipationSummary(ctx(), sid)).toMatchObject({
      active: 95,
      attendedRegistered: 70,
      noShow: 0,
      consultationRequests: 8,
    });
    const { reportVersion } = await getParticipationSummary(ctx(), sid);
    await expect(finalizeAttendance(ctx(), sid, reportVersion - 1)).rejects.toThrow();
    await finalizeAttendance(ctx(), sid, reportVersion);
    expect(await getParticipationSummary(ctx(), sid)).toMatchObject({
      reportComplete: true,
      active: 95,
      noShow: 20,
      unresolved: 5,
    });
    await load("attendance", [report[0]]);
    expect((await getParticipationSummary(ctx(), sid)).reportComplete).toBe(true);
    vi.unstubAllEnvs();
  }, 60000);
  it("rechecks channel suppression at export and at read time", async () => {
    vi.stubEnv("CLIENTOPS_CAMPAIGN_PILOT", "true");
    vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
    const input = {
      campaignId: campaign,
      channels: ["email" as const],
      purpose: "outreach" as const,
    };
    await h.pool!.query(
      "update campaign_members set raw_email='eligible@example.org' where id=$1",
      [member],
    );
    await h.pool!.query(
      "insert into campaign_channel_permissions(endpoint,channel,purpose,permitted,source) values('eligible@example.org','email','outreach',true,'Test') on conflict(endpoint,channel,purpose) do update set permitted=true",
    );
    try {
      const preview = await previewAudience(ctx(), input);
      expect(preview.summary.email).toBe(1);
      expect(JSON.stringify(preview)).not.toContain("eligible@example.org");
      expect(await exportAudience(ctx(), input, preview.version)).toContain("eligible@example.org");
      await h.pool!.query(
        "insert into campaign_channel_permissions(endpoint,channel,purpose,permitted,source) values(' Eligible@Example.Org ','email','all',false,'Test')",
      );
      expect.soft((await previewAudience(ctx(), input)).summary.email).toBe(0);
      await h.pool!.query(
        "delete from campaign_channel_permissions where lower(trim(endpoint))='eligible@example.org' and purpose='all'",
      );
      await h.pool!.query(
        "update campaign_channel_permissions set permitted=false where endpoint='eligible@example.org'",
      );
      await expect(exportAudience(ctx(), input, preview.version)).rejects.toThrow();
      await expect(previewAudience(ctx(randomUUID()), input)).rejects.toThrow();
    } finally {
      await h.pool!.query(
        "delete from campaign_channel_permissions where endpoint='eligible@example.org'",
      );
      vi.unstubAllEnvs();
    }
  });
  it("exposes scoped aggregate campaign tools only in the enabled UAT pilot", async () => {
    vi.stubEnv("CLIENTOPS_CAMPAIGN_PILOT", "false");
    const names = () => availableMcpTools().map((t) => t.definition.name);
    expect(names()).not.toContain("list_campaigns");
    vi.stubEnv("CLIENTOPS_CAMPAIGN_PILOT", "true");
    vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
    try {
      expect(names()).toEqual(
        expect.arrayContaining([
          "list_campaigns",
          "get_campaign_summary",
          "preview_campaign_audience",
        ]),
      );
      async function call(name: string, args: Record<string, unknown>, id = owner) {
        const auth = ctx(id);
        return executeMcpTool(
          availableMcpTools().find((t) => t.definition.name === name)!,
          {
            authorization: auth,
            session: auth.session,
            credential: { kind: "oauth", clientId: "uat" },
            tokenName: "UAT",
            scopes: ["read"],
          },
          args,
        );
      }
      const listed = await call("list_campaigns", { query: "Pilot webinar" });
      expect(listed.result.content[0].text).toContain(campaign);
      expect(
        (await call("list_campaigns", { query: "Pilot webinar" }, randomUUID())).result.content[0]
          .text,
      ).not.toContain(campaign);
      const result = await call("get_campaign_summary", { campaign_id: campaign, session_id: sid });
      expect(result.errorCode).toBeNull();
      expect(result.result.content[0].text).not.toMatch(/@|raw_email|contact_name|registrant_id/);
      expect(
        (
          await call(
            "get_campaign_summary",
            { campaign_id: campaign, session_id: sid },
            randomUUID(),
          )
        ).result.isError,
      ).toBe(true);
      expect((await call("list_campaigns", { actor_id: owner })).result.isError).toBe(true);
      expect(
        (
          await call("preview_campaign_audience", {
            campaign_id: campaign,
            channels: ["email"],
            purpose: "outreach",
          })
        ).errorCode,
      ).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("creates only selected consultation tasks on explicit review and is safe on retry", async () => {
    vi.stubEnv("CLIENTOPS_CAMPAIGN_PILOT", "true");
    vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
    try {
      const result = await listConsultations(ctx(), sid);
      expect(result.items).toHaveLength(8);
      const request = {
        campaignId: campaign,
        sessionId: sid,
        version: result.version,
        memberIds: result.items.map((i) => i.id),
        ownerId: owner,
        dueDate: "2027-04-30",
        receiptId: randomUUID(),
      };
      await expect(saveCallbacks(ctx(), { ...request, memberIds: [member] })).rejects.toThrow();
      await expect(saveCallbacks(ctx(), { ...request, ownerId: randomUUID() })).rejects.toThrow();
      const first = await saveCallbacks(ctx(), request);
      expect(first.created).toBe(8);
      expect(await saveCallbacks(ctx(), request)).toEqual(first);
      expect((await listConsultations(ctx(), sid)).items).toHaveLength(0);
      expect(
        (await h.pool!.query("select count(*)::int as n from tasks where assigned_to=$1", [owner]))
          .rows[0].n,
      ).toBe(8);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("does not advertise any direct campaign writes for the OAuth pilot", () => {
    vi.stubEnv("CLIENTOPS_CAMPAIGN_PILOT", "true");
    vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
    try {
      expect(
        availableMcpTools()
          .filter((t) => t.definition.name.includes("campaign"))
          .map((t) => t.definition.name),
      ).toEqual(["list_campaigns", "get_campaign_summary", "preview_campaign_audience"]);
      expect(availableMcpTools().some((t) => t.definition.name === "commit_sales_action")).toBe(
        false,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("keeps session participants out of legacy attendees, failure counts, history and bulk selection", async () => {
    const summary = await getCampaignWithAttendeeSummary(campaign);
    expect(summary.attendeeSummary).toMatchObject({
      total: 1,
      openFollowUp: 1,
      unmatchedAccounts: 1,
      hasWebinarSessions: true,
    });
    const section = await listCampaignAttendeeImportSection(campaign);
    expect(section.total).toBe(1);
    expect(section.members.map((r) => r.id)).toEqual([member]);
    expect(section.importHistory.map((r) => r.attendeeCount)).toEqual([1]);
    expect((await getCampaignWithMembers(campaign)).members.map((r) => r.id)).toEqual([member]);
    expect((await getParticipationSummary(ctx(), sid)).attendedRegistered).toBe(70);
  });
  it("protects private roster names and emails from legacy campaign readers", async () => {
    expect(
      (
        await h.pool!.query(
          "select count(*)::int n from campaign_members where campaign_id=$1 and id<>$2 and (raw_email is not null or raw_contact_name is not null)",
          [campaign, member],
        )
      ).rows[0].n,
    ).toBe(0);
  });
  it("uses the same person across sessions and collapses compatible joins", async () => {
    vi.stubEnv("CLIENTOPS_CAMPAIGN_PILOT", "true");
    vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
    const second = randomUUID();
    await h.pool!.query(
      "insert into campaign_sessions(id,campaign_id,title,starts_at,ends_at,timezone) values($1,$2,'Second',now()-interval '2 hours',now()-interval '1 hour','Asia/Hong_Kong')",
      [second, campaign],
    );
    const svc = createImportService({ handler: productionImportHandler });
    async function stage(mode: string, rows: string[]) {
      const preview = await svc.previewImport(ctx(), {
        kind: "event",
        campaignId: campaign,
        sourceNamespace: "webinar:" + second + ":" + mode,
        csvText: ["registrant_id,email,status,source_at", ...rows].join("\n"),
      });
      return () =>
        svc.commitImport(ctx(), {
          sessionId: preview.sessionId,
          previewHash: preview.previewHash,
          idempotencyKey: randomUUID(),
        });
    }
    try {
      await (
        await stage("registration", ["second,p0@customer.test,registered,2026-01-02T00:00:00Z"])
      )();
      const joins = await (
        await stage("attendance", [
          "second,p0@customer.test,attended,2026-01-03T00:00:00Z",
          "second,p0@customer.test,attended,2026-01-03T01:00:00Z",
        ])
      )();
      expect.soft(joins.rows.map((r) => r.status).sort()).toEqual(["skipped", "succeeded"]);
      expect
        .soft(
          (
            await h.pool!.query(
              "select count(distinct member_id)::int n from campaign_participation where campaign_id=$1",
              [campaign],
            )
          ).rows[0].n,
        )
        .toBe(100);
      const stale = await stage("registration", [
        "second,p0@customer.test,cancelled,2026-01-09T00:00:00Z",
      ]);
      await (
        await stage("registration", ["second,p0@customer.test,registered,2026-01-08T00:00:00Z"])
      )();
      expect.soft((await stale()).rows[0].status).toBe("stale");
      await (
        await stage("attendance", ["second,wrong@customer.test,attended,2026-01-10T00:00:00Z"])
      )();
      await (
        await stage("attendance", ["second,p0@customer.test,attended,2026-01-10T01:00:00Z"])
      )();
      await (
        await stage("registration", ["second,p0@customer.test,registered,2026-01-10T01:01:00Z"])
      )();
      const summary = await getParticipationSummary(ctx(), second);
      expect(summary.openIssues).toBe(2);
      await expect(resolveReportIssues(ctx(), second, summary.reportVersion - 1)).rejects.toThrow();
      await expect(finalizeAttendance(ctx(), second, summary.reportVersion)).rejects.toThrow();
      await resolveReportIssues(ctx(), second, summary.reportVersion);
      const verified = await getParticipationSummary(ctx(), second);
      expect(verified.openIssues).toBe(0);
      await finalizeAttendance(ctx(), second, verified.reportVersion);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("binds delivery evidence to the channel and exported member", async () => {
    vi.stubEnv("CLIENTOPS_CAMPAIGN_PILOT", "true");
    vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
    try {
      const row = {
        member_id: member,
        channel: "email" as const,
        outcome: "delivered" as const,
        occurred_at: "2026-01-10T10:00:00Z",
        provider_event_id: randomUUID(),
      };
      const submit = (change: Partial<typeof row> = {}) =>
        recordDelivery(ctx(), { campaignId: campaign, rows: [{ ...row, ...change }] });
      await expect(
        recordDelivery(ctx(), { campaignId: campaign, rows: [{ ...row, channel: "whatsapp" }] }),
      ).rejects.toThrow();
      expect((await submit()).added).toBe(1);
      expect((await submit()).added).toBe(0);
      await expect(submit({ occurred_at: "2026-01-11T10:00:00Z" })).rejects.toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
