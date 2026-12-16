import type { Quote } from "@/lib/types";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { queryOne, type Queryable } from "@/server/db/neon.server";

export type GuidedQuoteSubject =
  | { kind: "lead"; id: string; name: string }
  | { kind: "client"; id: string; accountId: string; name: string };

export function renewalFollowthroughEnabled() {
  return process.env.CLIENTOPS_RENEWAL_FOLLOWTHROUGH === "true";
}

/** Current ownership and capability decide which one subject may see this quotation. */
export async function guidedQuoteSubject(
  db: Queryable,
  auth: RequestAuthorization,
  quote: Pick<Quote, "id" | "created_by" | "lead_id" | "client_id">,
): Promise<GuidedQuoteSubject | null> {
  const owner = auth.actor.profileId;
  if (!quote.created_by || quote.created_by !== owner) return null;
  const lead = quote.lead_id !== null;
  const client = quote.client_id !== null;
  if (lead === client) return null;
  if (lead) {
    const row = await queryOne<{ id: string; company_name: string; assigned_to: string }>(
      "select id,company_name,assigned_to from leads where id=$1 and assigned_to=$2",
      [quote.lead_id, owner],
      db,
    );
    if (!row) return null;
    try {
      requireResolvedCapability(auth, "leads.view", {
        resourceType: "lead",
        resourceId: row.id,
        ownerProfileId: owner,
      });
      return { kind: "lead", id: row.id, name: row.company_name };
    } catch {
      return null;
    }
  }
  if (!renewalFollowthroughEnabled()) return null;
  const row = await queryOne<{
    id: string;
    name: string;
    account_id: string | null;
    account_owner: string | null;
  }>(
    "select id,company_name name,account_id,account_owner from clients where id=$1",
    [quote.client_id],
    db,
  );
  if (
    !row ||
    !row.account_id ||
    row.account_owner !== owner ||
    !(await queryOne<{ id: string }>(
      "select id from accounts where id=$1 and account_owner=$2",
      [row.account_id, owner],
      db,
    ))
  )
    return null;
  try {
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
  } catch {
    return null;
  }
  return { kind: "client", id: row.id, accountId: row.account_id, name: row.name };
}
