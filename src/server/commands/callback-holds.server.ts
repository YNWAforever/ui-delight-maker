import { queryOne, type Queryable } from "@/server/db/neon.server";

export const holdMatch = (member: string, email: string, whatsapp: string) =>
  `(h.channel='member' and h.member_id=${member}
    or h.channel='email' and h.endpoint_digest=encode(sha256(convert_to(campaign_endpoint('email',${email}),'UTF8')),'hex')
    or h.channel='whatsapp' and h.endpoint_digest=encode(sha256(convert_to(campaign_endpoint('whatsapp',${whatsapp}),'UTF8')),'hex'))`;

export const callbackNotHeld = (member: string, email: string, whatsapp: string) =>
  `not exists(select 1 from callback_contact_holds h where h.released_at is null and ${holdMatch(member, email, whatsapp)})`;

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
    `select campaign_endpoint('email',coalesce(c.email,p.email)) email,
     coalesce(campaign_endpoint('whatsapp',c.whatsapp),(
       select campaign_endpoint('whatsapp',g.endpoint) from campaign_channel_permissions g
       where g.channel='whatsapp' and g.permitted and g.withdrawn_at is null
       and campaign_endpoint('whatsapp',g.endpoint)=campaign_endpoint('whatsapp',m.raw_phone)
       limit 1
     )) whatsapp from campaign_members m
     left join campaign_private_people p on p.member_id=m.id
     left join account_contacts c on c.id=m.contact_id and c.active where m.id=$1`,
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
