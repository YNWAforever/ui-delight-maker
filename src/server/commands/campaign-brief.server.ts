import { randomUUID } from "node:crypto";
import {
  reviewPreparation,
  checkPendingReview,
  cleanExpiredReviews,
  reviewLink,
} from "./review-guard.server";
import { clientSessionStepKey } from "@/server/native-ops/client-session-continuation.server";
import { refFor } from "@/server/native-ops/briefing-access.server";
import { z } from "zod";
import { transaction, query, queryOne, type Queryable } from "@/server/db/neon.server";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { denied } from "./sales-brief.server";
import { draftAccess, reviewText } from "./lead-draft.server";
import { previewKey, sealPreview, openPreview } from "./draft-preview.server";
import { claimCommandReceipt, completeCommandReceipt } from "./receipts.server";

export const briefFields = z.strictObject({
  lead_receipt: z.uuid(),
  title: reviewText(150).regex(/^[^\r\n\t]+$/),
  objective: reviewText(600),
  audience: reviewText(600),
  deliverables: reviewText(800),
  timeline: reviewText(800),
  kpis: reviewText(600),
  budget: reviewText(200),
  email_subject: reviewText(160).regex(/^[^\r\n]+$/),
  email_body: reviewText(2400),
  whatsapp_message: reviewText(1200),
  reminders: reviewText(800),
  registration_plan: reviewText(800),
  attendance_plan: reviewText(800),
  open_questions: reviewText(600),
});
const snapshot = briefFields.extend({
  company: z.string(),
  enquiry: z.string(),
  next_step: z.string(),
});
type Brief = z.infer<typeof snapshot>;
type Input = z.infer<typeof briefFields>;
type Result = { fields?: Brief; expires?: number; cancelled?: boolean; receipt?: string };
const scope = "sales.campaign.brief";
const reviewMinutes = 60;
export function campaignBriefAllowed(auth: RequestAuthorization) {
  if (process.env.CLIENTOPS_CAMPAIGN_BRIEFS !== "true") return false;
  try {
    for (const cap of ["campaigns.view", "leads.update"] as const)
      requireResolvedCapability(auth, cap, { ownerProfileId: auth.actor.profileId });
    return true;
  } catch {
    return false;
  }
}
async function access(owner: string, db: Queryable) {
  const a = await draftAccess(owner, db);
  if (!campaignBriefAllowed(a.auth)) return denied();
  return a;
}
type Access = Awaited<ReturnType<typeof access>>;

// Recheck the same resource chain as the session reader on this transaction's
// authorization. Only use IDs resolved from the receipt-backed joins below.
function requirePrivateParents(a: Access, draft: string, brief?: string) {
  const leadTarget = {
    resourceType: "sales_lead_draft",
    resourceId: draft,
    ownerProfileId: a.c.owner,
  };
  requireResolvedCapability(a.auth, "leads.view", leadTarget);
  requireResolvedCapability(a.auth, "agents.run", leadTarget);
  if (brief) {
    const target = {
      resourceType: "sales_campaign_brief",
      resourceId: brief,
      ownerProfileId: a.c.owner,
    };
    requireResolvedCapability(a.auth, "campaigns.view", target);
    requireResolvedCapability(a.auth, "agents.run", target);
  }
}

// The lead's receipt identifies the exact saved draft. A company name or a caller-supplied
// owner cannot select a source. Neither contact fields nor the active pipeline are read.
const leads = `from sales_lead_drafts d
 join sales_lead_reviews lr on lr.id=d.review_id and lr.owner_id=d.owner_id and lr.state='saved'
 join command_receipts lc on lc.id=d.receipt_id and lc.scope='sales.lead.draft' and lc.actor_id=d.owner_id and lc.idempotency_key=lr.id::text and lc.result->>'id'=d.id::text`;
async function source(db: Queryable, a: Access, selector: { receipt: string } | { draft: string }) {
  const row = await queryOne<{
    id: string;
    company: string;
    enquiry: string;
    next_step: string;
    lead_receipt: string;
  }>(
    `select d.id,d.company_name as company,d.enquiry_text as enquiry,d.next_step,d.receipt_id as lead_receipt ${leads}
     where d.owner_id=$1 and lr.client_digest=$2 and lr.consent_digest=any($3::text[])
     and ${"receipt" in selector ? "d.receipt_id" : "d.id"}=$4 for share of d,lr,lc`,
    [
      a.c.owner,
      a.c.client,
      a.savedBindings,
      "receipt" in selector ? selector.receipt : selector.draft,
    ],
    db,
  );
  if (!row) return denied();
  return row;
}
async function fresh(db: Queryable, owner: string, draft: string, title: string) {
  if (
    await queryOne(
      "select id from sales_campaign_briefs where owner_id=$1 and draft_id=$2 and lower(trim(brief->>'title'))=lower($3)",
      [owner, draft, title],
      db,
    )
  )
    return denied();
}
function key(a: Access, id: string, draft: string) {
  return previewKey(a.c.key, ["campaign-brief-v1", a.c.owner, a.c.client, a.binding, id, draft]);
}
// Match the preparation offer before a pending browser link takes its
// place. A lost response can retry that original offer.
export function privatePreparationStep(
  owner: string,
  reference: string,
  kind: "brief" | "quotation",
  receipt: string,
) {
  const brief = kind === "brief";
  const name = brief ? "prepare_campaign_brief" : "prepare_quotation_draft";
  return clientSessionStepKey(owner, reference, {
    action: name,
    owner: "You",
    due: null,
    label: brief ? "Prepare a campaign brief" : "Prepare a quotation",
    reason: brief
      ? "What is the campaign objective?"
      : "Which business unit should price this brief?",
    call: { name, arguments: brief ? { lead_receipt: receipt } : { campaign_receipt: receipt } },
  });
}

export const prepareCampaignBrief = reviewPreparation(
  async (owner: string, raw: Input, request) => {
    const input = briefFields.parse(raw);
    input.title = input.title.replace(/\s+/g, " ");
    return transaction(async (db) => {
      const a = await access(owner, db);
      const { id: draft, ...context } = await source(db, a, { receipt: input.lead_receipt });
      if (request) requirePrivateParents(a, draft);
      const fields = snapshot.parse({ ...input, ...context });
      const response = (id: string, expires: Date) => ({
        ...reviewLink(a.c.origin, "/api/campaign-brief-review", id, expires),
        company: fields.company,
        title: fields.title,
        message: `Show the exact review_url as a clickable Review campaign brief link. The signed-in salesperson has ${reviewMinutes} minutes to save the private brief. Use expires_at for the exact deadline. Never open it yourself. This does not activate a lead, schedule or send messages, or create a quote.`,
      });
      const pending =
        request &&
        (await checkPendingReview(
          db,
          a,
          request,
          {
            parentKind: "lead_draft",
            parentId: draft,
            step: privatePreparationStep(
              owner,
              refFor(owner, "client-session:lead_draft:" + draft),
              "brief",
              context.lead_receipt,
            ),
          },
          (id) => key(a, id, draft),
          () => fields,
        ));
      if (pending && !("id" in pending)) return pending;
      await fresh(db, owner, draft, input.title);
      if (pending?.status === "reuse") return response(pending.id, pending.expires_at);
      const id = pending?.id ?? randomUUID();
      await cleanExpiredReviews(db, "lead_draft", owner);
      await db.query(
        "update sales_campaign_brief_reviews set state='superseded',sealed=null where owner_id=$1 and draft_id=$2 and state='pending'",
        [owner, draft],
      );
      const row = await queryOne<{ expires_at: Date }>(
        `insert into sales_campaign_brief_reviews(id,owner_id,draft_id,client_digest,consent_digest,sealed,expires_at,created_at)
    values($1,$2,$3,$4,$5,$6,clock_timestamp()+make_interval(mins => $7::int),$8) returning expires_at`,
        [
          id,
          owner,
          draft,
          a.c.client,
          a.binding,
          sealPreview(key(a, id, draft), fields),
          reviewMinutes,
          new Date(),
        ],
        db,
      );
      if (!row) return denied();
      return response(id, row.expires_at);
    });
  },
);

// Private quotation drafts must resolve the original tenant, consent and both receipts.
export async function quotationSource(
  db: Queryable,
  a: Access,
  receipt: string,
  guarded = false,
  lock = true,
) {
  const row = await queryOne<{ id: string; draft_id: string; brief: unknown; hash: string }>(
    `select b.id,b.draft_id,b.brief,
   encode(sha256(convert_to(b.brief::text,'UTF8')),'hex') as hash
   ${leads} ${confirmed} and b.receipt_id=$4
   and b.brief->>'company'=d.company_name and b.brief->>'enquiry'=d.enquiry_text
   and b.brief->>'next_step'=d.next_step${lock ? " for share of d,lr,lc,b,r,cr" : ""}`,
    [a.c.owner, a.c.client, a.binding, receipt, a.savedBindings],
    db,
  );
  if (!row) return denied();
  if (guarded) requirePrivateParents(a, row.draft_id, row.id);
  return { id: row.id, fields: snapshot.parse(row.brief), hash: row.hash };
}
const confirmed = `join sales_campaign_briefs b on b.draft_id=d.id and b.owner_id=d.owner_id and b.brief->>'lead_receipt'=d.receipt_id::text
 join sales_campaign_brief_reviews r on r.id=b.review_id and r.owner_id=b.owner_id and r.draft_id=b.draft_id and r.state='saved'
 join command_receipts cr on cr.id=b.receipt_id and cr.actor_id=b.owner_id and cr.scope='sales.campaign.brief' and cr.idempotency_key=r.id::text and cr.result->>'id'=b.id::text
 where d.owner_id=$1 and lr.client_digest=$2 and lr.consent_digest=any($5::text[]) and r.client_digest=$2 and r.consent_digest=$3`;
export const verifiedBriefSql = `select b.id, b.receipt_id,d.id draft_id, d.company_name,
 encode(sha256(convert_to(b.brief::text,'UTF8')),'hex') as hash
 ${leads} ${confirmed}
 and b.brief->>'company'=d.company_name and b.brief->>'enquiry'=d.enquiry_text and b.brief->>'next_step'=d.next_step`;
export async function reviewCampaignBrief(
  owner: string,
  id: string,
  action?: "save" | "cancel" | "receipt",
): Promise<Result> {
  return transaction(async (db) => {
    const a = await access(owner, db);
    const r = await queryOne<{
      draft_id: string;
      sealed: string | null;
      state: string;
      expires_at: string;
    }>(
      `select draft_id,sealed,state,expires_at from sales_campaign_brief_reviews
   where id=$1 and owner_id=$2 and client_digest=$3 and consent_digest=$4
     and (state='saved' or (state='pending' and expires_at>clock_timestamp())) for update`,
      [id, owner, a.c.client, a.binding],
      db,
    );
    if (!r) return denied();
    if (r.state === "saved") {
      const receipt = await queryOne<{ id: string }>(
        `select cr.id ${leads} ${confirmed} and r.id=$4`,
        [owner, a.c.client, a.binding, id, a.savedBindings],
        db,
      );
      if (!receipt) return denied();
      return { receipt: receipt.id };
    }
    if (!r.sealed || action === "receipt") return denied();
    const fields = snapshot.parse(openPreview(key(a, id, r.draft_id), r.sealed));
    if (action === "cancel") {
      await db.query(
        "update sales_campaign_brief_reviews set state='cancelled',sealed=null where id=$1 and state='pending'",
        [id],
      );
      return { cancelled: true };
    }
    const draft = await source(db, a, { draft: r.draft_id });
    if (
      draft.lead_receipt !== fields.lead_receipt ||
      draft.company !== fields.company ||
      draft.enquiry !== fields.enquiry ||
      draft.next_step !== fields.next_step
    )
      return denied();
    await fresh(db, owner, r.draft_id, fields.title);
    if (!action) return { fields, expires: new Date(r.expires_at).getTime() };
    if (action !== "save") return denied();
    const ticket = await claimCommandReceipt(db, {
      actorId: owner,
      scope,
      idempotencyKey: id,
      payload: fields,
    });
    if (ticket.kind !== "new") return denied();
    const created = await queryOne<{ id: string }>(
      `insert into sales_campaign_briefs(owner_id,draft_id,review_id,receipt_id,brief)
    values($1,$2,$3,$4,$5::jsonb) returning id`,
      [owner, r.draft_id, id, ticket.id, JSON.stringify(fields)],
      db,
    );
    if (!created) return denied();
    await completeCommandReceipt(db, ticket.id, { id: created.id });
    const saved = await queryOne(
      `update sales_campaign_brief_reviews set state='saved',sealed=null
     where id=$1 and owner_id=$2 and state='pending' and expires_at>clock_timestamp() returning id`,
      [id, owner],
      db,
    );
    if (!saved) return denied();
    return { receipt: ticket.id };
  });
}
export async function myCampaignBriefs(owner: string, company?: string) {
  return transaction(async (db) => {
    const a = await access(owner, db);
    const rows = await query<{ brief: unknown; receipt: string; created_at: Date }>(
      `select b.brief,cr.id as receipt,b.created_at ${leads} ${confirmed}
   and ($4::text is null or strpos(lower(d.company_name),lower($4))>0) order by b.created_at desc,b.id limit 5`,
      [owner, a.c.client, a.binding, company ?? null, a.savedBindings],
      db,
    );
    return {
      items: rows.map((r) => ({
        ...snapshot.parse(r.brief),
        status: "draft",
        receipt: r.receipt,
        created_at: r.created_at,
      })),
    };
  });
}
