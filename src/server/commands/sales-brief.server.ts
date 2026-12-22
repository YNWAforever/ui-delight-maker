import type { z } from "zod";
import { callbackNotHeld, lockContactHolds } from "./callback-holds.server";
import {
  type Target,
  type Scope,
  briefInput,
  intakeInput,
  missingScope,
  targetSchema,
} from "@/lib/sales-scope";
import { CreateLeadSchema } from "@/lib/operations/input-schemas";
import { AdminError } from "@/lib/admin/errors";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { query, queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";
import { createLead } from "@/server/repositories/leads";
import { readSession } from "@/server/repositories/campaign-sessions";
export function salesEnabled() {
  return (
    process.env.CLIENTOPS_SALES_PILOT === "true" &&
    process.env.APP_BASE_URL === "https://clientops-uat-20260930.vercel.app"
  );
}
export function denied(): never {
  throw new AdminError("FORBIDDEN", "Sales record unavailable");
}
export function requirePilot() {
  if (!salesEnabled()) denied();
}
type TargetRow = { lead_id: string | null; client_id: string | null };
type BriefRow = { id: string; version: number; scope: Scope };
export async function resolveSubject(
  ctx: RequestAuthorization,
  raw: Target,
  db?: Queryable,
  edit = false,
) {
  requirePilot();
  const input = targetSchema.parse(raw);
  if (input.leadId && input.clientId) denied();
  const link = input.briefId
    ? await queryOne<TargetRow>(
        "select lead_id,client_id from sales_briefs where id=$1",
        [input.briefId],
        db,
      )
    : null;
  if (
    input.briefId &&
    (!link ||
      (input.leadId && input.leadId !== link.lead_id) ||
      (input.clientId && input.clientId !== link.client_id))
  )
    denied();
  const lead = input.leadId ?? link?.lead_id,
    client = input.clientId ?? link?.client_id;
  if (!lead && !client) denied();
  const actor = ctx.actor.profileId;
  const subject = await queryOne<{ id: string; name: string; owner: string; stage: string }>(
    (lead
      ? "select id,company_name as name,assigned_to as owner,status as stage from leads where id=$1 and assigned_to=$2"
      : "select id,company_name as name,account_owner as owner,'client' as stage from clients where id=$1 and account_owner=$2") +
      (db && edit ? " for update" : ""),
    [lead ?? client, actor],
    db,
  );
  if (!subject) return denied();
  const target = {
    resourceType: lead ? "lead" : "client",
    resourceId: subject.id,
    ownerProfileId: subject.owner,
  };
  requireResolvedCapability(ctx, lead ? "leads.view" : "accounts.view", target);
  if (edit) requireResolvedCapability(ctx, lead ? "leads.update" : "accounts.update", target);
  return { ...subject, leadId: lead ?? null, clientId: client ?? null };
}
export async function saveBrief(
  ctx: RequestAuthorization,
  raw: z.infer<typeof briefInput>,
  connection?: Queryable,
) {
  const input = briefInput.parse(raw);
  const save = async (db: Queryable) => {
    const subject = await resolveSubject(
      ctx,
      { leadId: input.leadId, clientId: input.clientId, briefId: input.briefId },
      db,
      true,
    );
    const actor = ctx.actor.profileId;
    const ticket = await claimCommandReceipt<{ id: string; version: number }>(db, {
      actorId: actor,
      scope: "sales.brief",
      idempotencyKey: input.receiptId,
      payload: input,
    });
    if (ticket.kind === "replay") return ticket.result;
    if (
      !input.briefId &&
      (await queryOne(
        "select id from sales_briefs b join sales_brief_versions v on v.brief_id=b.id and v.version=b.version where (b.lead_id=$1 or b.client_id=$2) and lower(v.scope->>'title')=lower($3) limit 1",
        [subject.leadId, subject.clientId, input.scope.title],
        db,
      ))
    )
      throw new Error("Open the existing brief for this project");
    const id =
      input.briefId ??
      (
        await db.query<{ id: string }>(
          "insert into sales_briefs(lead_id,client_id,created_by) values($1,$2,$3) returning id",
          [subject.leadId, subject.clientId, actor],
        )
      ).rows[0].id;
    const result = await queryOne<{ id: string; version: number }>(
      "update sales_briefs set version=version+1 where id=$1 and version=$2 returning id,version",
      [id, input.version],
      db,
    );
    if (!result) throw new Error("Brief changed. Refresh first.");
    await db.query(
      "insert into sales_brief_versions(brief_id,version,scope,created_by) values($1,$2,$3::jsonb,$4)",
      [id, result.version, JSON.stringify({ ...input.scope, customer_name: subject.name }), actor],
    );
    await completeCommandReceipt(db, ticket.id, result);
    return result;
  };
  return connection ? save(connection) : transaction(save);
}
export async function consultationCandidates(ctx: RequestAuthorization, id: string) {
  if (!salesEnabled()) return [];
  requireResolvedCapability(ctx, "leads.create", {});
  const session = await readSession(ctx, id, undefined, true);
  const rows = await query<{
    id: string;
    label: string;
    linked: string | null;
    matches: { id: string; name: string; contact: string | null }[];
  }>(
    `select p.member_id id,coalesce(nullif(identity.display_name,''),identity.email,'Participant '||left(p.member_id::text,8)) label,link.lead_id linked,coalesce((select jsonb_agg(jsonb_build_object('id',match.id,'name',match.company_name,'contact',match.contact_name)) from leads match where match.assigned_to=$2 and lower(trim(match.contact_email))=lower(trim(identity.email))),'[]'::jsonb) matches
 from campaign_participation p join campaign_private_people identity on identity.member_id=p.member_id
 join campaign_members m on m.id=p.member_id
 left join sales_consultation_leads link on link.member_id=m.id
 left join leads l on l.id=link.lead_id
 where p.session_id=$1 and p.consultation and not p.unresolved and p.registration<>'cancelled'
 and ${callbackNotHeld("m.id", "identity.email", "m.raw_phone")}
 and coalesce(m.follow_up_owner,$2)=$2 and (link.lead_id is null or l.assigned_to=$2)
 order by m.id`,
    [session.id, ctx.actor.profileId],
  );
  for (const row of rows)
    for (const match of row.matches)
      requireResolvedCapability(ctx, "leads.view", {
        resourceType: "lead",
        resourceId: match.id,
        ownerProfileId: ctx.actor.profileId,
      });
  for (const row of rows)
    if (row.linked)
      requireResolvedCapability(ctx, "leads.view", {
        resourceType: "lead",
        resourceId: row.linked,
        ownerProfileId: ctx.actor.profileId,
      });
  return rows;
}
export async function getSalesWorkspace(ctx: RequestAuthorization, target: Target, db?: Queryable) {
  const subject = await resolveSubject(ctx, target, db);
  const briefs = await query<BriefRow>(
    "select b.id,b.version,v.scope-'customer_name' as scope from sales_briefs b join sales_brief_versions v on v.brief_id=b.id and v.version=b.version where b.lead_id=$1 or b.client_id=$2 order by v.created_at desc",
    [subject.leadId, subject.clientId],
    db,
  );
  const brief = target.briefId
    ? (briefs.find((b) => b.id === target.briefId) ?? null)
    : briefs.length === 1
      ? briefs[0]
      : null;
  return {
    subject,
    brief,
    projects: briefs.map((b) => ({ id: b.id, title: b.scope.title, version: b.version })),
    blockers: brief
      ? missingScope(brief.scope)
      : [briefs.length ? "Choose a project" : "Create a brief"],
  };
}
export async function qualifyConsultation(
  ctx: RequestAuthorization,
  raw: z.infer<typeof intakeInput>,
  connection?: Queryable,
) {
  requirePilot();
  const input = intakeInput.parse(raw);
  const actor = ctx.actor.profileId;
  requireResolvedCapability(ctx, "leads.create", {});
  const qualify = async (db: Queryable) => {
    await lockContactHolds(db);
    const s = await readSession(ctx, input.sessionId, db, true);
    for (const [resourceType, resourceId] of [
      ["campaign", s.campaign_id],
      ["campaign_member", input.memberId],
    ])
      requireResolvedCapability(ctx, "leads.create", {
        resourceType,
        resourceId,
        ownerProfileId: actor,
      });
    const person = await queryOne<{ display_name: string | null; email: string | null }>(
      `select r.display_name,r.email from campaign_participation p join campaign_private_people r on r.member_id=p.member_id join campaign_members m on m.id=p.member_id where p.session_id=$1 and p.member_id=$2 and p.consultation and not p.unresolved and p.registration<>'cancelled' and coalesce(m.follow_up_owner,$3)=$3 and ${callbackNotHeld("m.id", "r.email", "m.raw_phone")} for update of m`,
      [s.id, input.memberId, actor],
      db,
    );
    if (!person) return denied();
    const found = await queryOne<{ lead_id: string }>(
      "select lead_id from sales_consultation_leads where member_id=$1",
      [input.memberId],
      db,
    );
    if (found) {
      await resolveSubject(ctx, { leadId: found.lead_id }, db);
      if (input.existingLeadId && input.existingLeadId !== found.lead_id) return denied();
      return { id: found.lead_id };
    }
    const data = CreateLeadSchema.parse({
      company_name: input.company,
      source: "event",
      enquiry_text: input.enquiry,
      contact_name: person.display_name,
      contact_email: person.email,
      assigned_to: actor,
      source_campaign_id: s.campaign_id,
      campaign_member_id: input.memberId,
    });
    await db.query("select pg_advisory_xact_lock(hashtext($1))", [actor + ":sales-intake"]);
    const matches = await query<{ id: string; contact_email: string | null }>(
      `select id,contact_email from leads where assigned_to=$1 and (lower(trim(company_name))=lower($2) or lower(trim(contact_email))=lower(trim($3))) order by id for update`,
      [actor, data.company_name, person.email],
      db,
    );
    let id = input.existingLeadId;
    if (id) {
      if (
        !matches.some(
          (m) =>
            m.id === id &&
            person.email &&
            m.contact_email?.trim().toLowerCase() === person.email.trim().toLowerCase(),
        )
      )
        return denied();
      await resolveSubject(ctx, { leadId: id }, db, true);
    } else {
      if (matches.length) throw new Error("Review matching leads first");
      id = (await createLead({ ...data, source: "event" }, db)).id;
    }
    await db.query(
      "insert into sales_consultation_leads(member_id,session_id,lead_id,created_by) values($1,$2,$3,$4)",
      [input.memberId, s.id, id, actor],
    );
    await db.query("update campaign_members set conversion_outcome='lead' where id=$1", [
      input.memberId,
    ]);
    return { id };
  };
  return connection ? qualify(connection) : transaction(qualify);
}
export async function createInbound(
  ctx: RequestAuthorization,
  raw: z.input<typeof CreateLeadSchema>,
  receiptId: string,
) {
  requirePilot();
  const data = CreateLeadSchema.parse(raw);
  const actor = ctx.actor.profileId;
  if (
    (data.assigned_to && data.assigned_to !== actor) ||
    data.campaign_member_id ||
    data.source_campaign_id
  )
    return denied();
  requireResolvedCapability(ctx, "leads.create", { ownerProfileId: actor });
  return transaction(async (db) => {
    const ticket = await claimCommandReceipt<{ id: string }>(db, {
      actorId: actor,
      scope: "sales.inbound",
      idempotencyKey: receiptId,
      payload: data,
    });
    if (ticket.kind === "replay") {
      await resolveSubject(ctx, { leadId: ticket.result.id }, db);
      const lead = await queryOne<import("@/lib/types").Lead>(
        "select * from leads where id=$1 and assigned_to=$2",
        [ticket.result.id, actor],
        db,
      );
      return lead ?? denied();
    }
    await db.query("select pg_advisory_xact_lock(hashtext($1))", [actor + ":sales-intake"]);
    if (
      await queryOne(
        "select id from leads where assigned_to=$1 and (lower(trim(company_name))=lower(trim($2)) or lower(trim(contact_email))=lower(trim($3))) limit 1",
        [actor, data.company_name, data.contact_email ?? null],
        db,
      )
    )
      throw new Error("Review matching leads before creating a new one");
    const lead = await createLead({ ...data, source: data.source ?? null, assigned_to: actor }, db);
    await completeCommandReceipt(db, ticket.id, { id: lead.id });
    return lead;
  });
}
