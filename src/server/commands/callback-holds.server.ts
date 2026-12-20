import { queryOne, type Queryable } from "@/server/db/neon.server";

export const holdMatch = (member: string, email: string, whatsapp: string) =>
  `(h.channel='member' and h.member_id=${member}
    or h.channel='email' and h.endpoint_digest=encode(sha256(convert_to(campaign_endpoint('email',${email}),'UTF8')),'hex')
    or h.channel='whatsapp' and h.endpoint_digest=encode(sha256(convert_to(campaign_endpoint('whatsapp',${whatsapp}),'UTF8')),'hex'))`;

export const callbackNotHeld = (member: string, email: string, whatsapp: string) =>
  `not exists(select 1 from callback_contact_holds h where h.released_at is null and ${holdMatch(member, email, whatsapp)})`;

// Use m for the campaign member. Commands lock the source rows inside
// the subqueries because PostgreSQL cannot lock the nullable side of a join.
export function callbackEndpointJoins(lock = false) {
  const share = lock ? "for share" : "";
  return `
     left join lateral (select email from campaign_private_people
       where member_id=m.id and campaign_id=m.campaign_id ${share}) person on true
     left join lateral (select case when active then email end email,case when active then whatsapp end whatsapp
       from account_contacts where id=m.contact_id ${share}) contact on true
     cross join lateral (
       select campaign_endpoint('email',coalesce(contact.email,person.email)) email,
         coalesce(campaign_endpoint('whatsapp',contact.whatsapp),(
           select campaign_endpoint('whatsapp',permission.endpoint) from campaign_channel_permissions permission
           where permission.channel='whatsapp' and permission.permitted and permission.withdrawn_at is null
           and campaign_endpoint('whatsapp',permission.endpoint)=campaign_endpoint('whatsapp',m.raw_phone)
           limit 1 ${share}
         )) whatsapp
     ) preferred`;
}

// A preferred address never cancels a restriction on a private or raw endpoint.
export const callbackHeld = `exists(select 1 from callback_contact_holds h
       cross join (values (preferred.email,preferred.whatsapp),(person.email,m.raw_phone),(m.raw_email,null))
       as endpoint(email,whatsapp)
       where h.released_at is null and ${holdMatch("m.id", "endpoint.email", "endpoint.whatsapp")})`;

export async function lockContactHolds(db: Queryable, write = false) {
  const lock = await db.query(
    write
      ? "update callback_hold_epoch set revision=revision+1 where singleton returning revision"
      : "select revision from callback_hold_epoch where singleton for share",
  );
  if (lock.rows.length !== 1) throw new Error("Contact restriction checks unavailable");
}

export async function holdContact(
  db: Queryable,
  review: string,
  member: string,
  scope: "member" | "all" | "email" | "whatsapp",
) {
  const endpoints = await queryOne<{ email: string | null; whatsapp: string | null }>(
    `select preferred.email,preferred.whatsapp from campaign_members m
     ${callbackEndpointJoins()} where m.id=$1`,
    [member],
    db,
  );
  for (const channel of ["member", "email", "whatsapp"] as const) {
    if (channel === "member" && (scope === "email" || scope === "whatsapp") && endpoints?.[scope])
      continue;
    if (channel !== "member" && ((scope !== "all" && scope !== channel) || !endpoints?.[channel]))
      continue;
    await db.query(
      `insert into callback_contact_holds(review_id,member_id,channel,endpoint_digest)
       values($1,$2,$3,case when $3='member' then '' else encode(sha256(convert_to($4,'UTF8')),'hex') end)`,
      [review, member, channel, channel === "member" ? "" : endpoints?.[channel]],
    );
  }
}
