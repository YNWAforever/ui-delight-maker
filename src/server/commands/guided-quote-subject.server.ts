import type { Quote } from "@/lib/types";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import type { Queryable } from "@/server/db/neon.server";

export type GuidedQuoteSubject =
  | { kind: "lead"; id: string; name: string }
  | { kind: "client"; id: string; accountId: string; name: string };

export function renewalFollowthroughEnabled() {
  return process.env.CLIENTOPS_RENEWAL_FOLLOWTHROUGH === "true";
}

type SubjectQuote = Pick<Quote, "id" | "created_by" | "lead_id" | "client_id">;

/** Resolve ownership in sets, then apply the same resource checks to each quotation. */
export async function guidedQuoteSubjects(
  db: Queryable,
  auth: RequestAuthorization,
  quotes: readonly SubjectQuote[],
) {
  const owner = auth.actor.profileId;
  const owned = quotes.filter(
    (q) => q.created_by === owner && (q.lead_id === null) !== (q.client_id === null),
  );
  const leads = owned.flatMap((q) => (q.lead_id ? [q.lead_id] : []));
  const clients = renewalFollowthroughEnabled()
    ? owned.flatMap((q) => (q.client_id ? [q.client_id] : []))
    : [];
  const leadNames = new Map(
    leads.length
      ? (
          await db.query<{ id: string; company_name: string }>(
            "select id,company_name from leads where id=any($1::uuid[]) and assigned_to=$2",
            [leads, owner],
          )
        ).rows.map((row) => [row.id, row.company_name])
      : [],
  );
  const accounts = new Map(
    clients.length
      ? (
          await db.query<{ id: string; name: string; account_id: string }>(
            `select c.id,c.company_name name,c.account_id from clients c join accounts a on a.id=c.account_id
       where c.id=any($1::uuid[]) and c.account_owner=$2 and a.account_owner=$2`,
            [clients, owner],
          )
        ).rows.map((row) => [row.id, row])
      : [],
  );
  const subjects = new Map<string, GuidedQuoteSubject>();
  for (const quote of owned) {
    try {
      if (quote.lead_id) {
        const name = leadNames.get(quote.lead_id);
        if (name === undefined) continue;
        requireResolvedCapability(auth, "leads.view", {
          resourceType: "lead",
          resourceId: quote.lead_id,
          ownerProfileId: owner,
        });
        subjects.set(quote.id, { kind: "lead", id: quote.lead_id, name });
      } else if (quote.client_id) {
        const row = accounts.get(quote.client_id);
        if (!row) continue;
        requireResolvedCapability(auth, "accounts.view", {
          resourceType: "client",
          resourceId: row.id,
          ownerProfileId: owner,
        });
        requireResolvedCapability(auth, "accounts.view", {
          resourceType: "account",
          resourceId: row.account_id,
          ownerProfileId: owner,
        });
        subjects.set(quote.id, {
          kind: "client",
          id: row.id,
          accountId: row.account_id,
          name: row.name,
        });
      }
    } catch {
      // A denied subject must not suppress the other authorized quotations.
      continue;
    }
  }
  return subjects;
}

export async function guidedQuoteSubject(
  db: Queryable,
  auth: RequestAuthorization,
  quote: SubjectQuote,
): Promise<GuidedQuoteSubject | null> {
  return (await guidedQuoteSubjects(db, auth, [quote])).get(quote.id) ?? null;
}
