import { createHash } from "node:crypto";
import {
  buildRenewalWindowDedupeKey,
  buildStaleTouchpointDedupeKey,
  getBoundaryCrossed,
  isEngagementStale,
} from "@/lib/retention-sweep-utils";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { query, type Queryable } from "@/server/db/neon.server";
import type { FindingInput } from "./checks.server";
import { permitted } from "./access.server";

export async function renewalFindings(
  ctx: RequestAuthorization,
  db?: Queryable,
  localDate?: string,
) {
  const owner = ctx.actor.profileId;
  const rows = await query<{
    id: string;
    client_id: string;
    client_owner: string | null;
    account_id: string | null;
    name: string;
    today: string;
    updated_at: string;
    start_date: string;
    last_touch_at: string | null;
    renewal_date: string | null;
    prior: string[];
  }>(
    `select e.id,e.client_id,c.account_owner client_owner,c.account_id,c.company_name as name,coalesce($2::date,current_date)::text today,e.updated_at,
 e.start_date::text,e.last_touch_at::text,e.renewal_date::text,
 array(select n.dedupe_key from notifications n where n.user_id=$1 and n.object_type='engagement' and n.object_id=e.id and n.type in ('renewal_window','stale_touchpoint')) prior
 from engagements e join clients c on c.id=e.client_id left join accounts a on a.id=c.account_id where e.owner=$1 and e.status='active' and (c.account_id is null or a.account_owner=$1)`,
    [owner, localDate ?? null],
    db,
  );
  const found: (FindingInput & {
    observed: string;
    renewalDate: string | null;
    lastContactAt: string | null;
  })[] = [];
  for (const e of rows) {
    if (
      !permitted(ctx, "engagement", e.id, owner) ||
      e.client_owner !== owner ||
      (e.account_id && !permitted(ctx, "account", e.account_id, owner)) ||
      !permitted(ctx, "client", e.client_id, e.client_owner)
    )
      continue;
    const add = (rule: FindingInput["rule"], key: string) => {
      if (!localDate && e.prior.includes(key)) return;
      found.push({
        rule,
        observed: e.updated_at,
        renewalDate: e.renewal_date,
        lastContactAt: e.last_touch_at,
        subjectId: e.id,
        targetId: e.client_id,
        label: e.name + " · " + e.id.slice(0, 8),
        evidence: createHash("sha256")
          .update(JSON.stringify([key, e.client_id, owner]))
          .digest("hex"),
      });
    };
    const boundary = getBoundaryCrossed(e.renewal_date, e.today);
    if (boundary && e.renewal_date)
      add(`renewal_${boundary}`, buildRenewalWindowDedupeKey(e.id, boundary, e.renewal_date));
    if (
      isEngagementStale({ lastTouchAt: e.last_touch_at, startDate: e.start_date, today: e.today })
    )
      add("inactive_touch", buildStaleTouchpointDedupeKey(e.id, e.last_touch_at));
  }
  return found;
}
