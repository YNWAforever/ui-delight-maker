import { createHash } from "node:crypto";
import { salesEnabled, denied } from "@/server/commands/sales-brief.server";
import { readOAuthMcpConfig } from "./oauth-access.server";
import { queryOne, type Queryable } from "@/server/db/neon.server";
import {
  requireResolvedCapability,
  type RequestAuthorization,
} from "@/server/auth/authorization.server";
import { canUseWorkforce } from "@/server/native-ops/workforce.server";
import type { McpToolContext } from "@/lib/mcp/tools.server";

const origin = "https://clientops-uat-20260930.vercel.app";
export function leadConfig() {
  const e = process.env,
    oauth = readOAuthMcpConfig(),
    key = e.CLIENTOPS_LEAD_DRAFT_KEY,
    client = e.CLIENTOPS_LEAD_DRAFT_CLIENT,
    owner = e.CLIENTOPS_LEAD_DRAFT_OWNER;
  if (
    !salesEnabled() ||
    e.CLIENTOPS_LEAD_DRAFTS !== "true" ||
    e.VERCEL_PROJECT_ID !== "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ" ||
    e.VERCEL_ENV !== "production" ||
    !oauth ||
    oauth.resource !== origin + "/api/mcp" ||
    oauth.issuer !== e.CLIENTOPS_CALLBACK_ISSUER_PIN ||
    !/^https:\/\/[a-z0-9.-]+\.neon\.tech\/clientops_uat\/auth$/.test(oauth.issuer) ||
    !owner ||
    !client ||
    !/^[a-f0-9]{64}$/.test(client) ||
    !key ||
    !/^[a-f0-9]{64}$/.test(key) ||
    key === e.CLIENTOPS_CALLBACK_SAVE_KEY ||
    key === e.CLIENTOPS_CALLBACK_REHEARSAL_KEY ||
    !e.CLIENTOPS_CALLBACK_BRANCH_PIN ||
    !e.CLIENTOPS_CALLBACK_ENDPOINT_PIN
  )
    return null;
  return {
    origin,
    owner,
    client,
    key,
    resource: oauth.resource,
    branch: e.CLIENTOPS_CALLBACK_BRANCH_PIN,
    endpoint: e.CLIENTOPS_CALLBACK_ENDPOINT_PIN,
  };
}
export function leadPermission(auth: RequestAuthorization) {
  const owner = auth.actor.profileId;
  if (
    auth.actor.role !== "sales" ||
    auth.actor.status !== "active" ||
    auth.session.profile.id !== owner ||
    !canUseWorkforce(auth, "client360")
  )
    return denied();
  for (const capability of ["leads.view", "leads.create"] as const)
    requireResolvedCapability(auth, capability, { ownerProfileId: owner });
}
export function leadReader(ctx: McpToolContext) {
  const c = leadConfig();
  if (
    !c ||
    ctx.callbackGrant ||
    ctx.credential.kind !== "oauth" ||
    !ctx.credential.clientId ||
    createHash("sha256").update(ctx.credential.clientId).digest("hex") !== c.client ||
    ctx.session.profile.id !== c.owner ||
    ctx.authorization.actor.profileId !== c.owner ||
    !ctx.scopes.includes("read")
  )
    return false;
  try {
    leadPermission(ctx.authorization);
    return true;
  } catch {
    return false;
  }
}
// The reader has no lead save action. Revalidate its original consent inside
// every review transaction, including requests made from the browser.
// Dynamic registration refreshes can change oauthClient.updatedAt. Bind to
// the registration, its security settings, the grant version and the resource.
export async function leadConsent(owner: string, db: Queryable, lock = true) {
  const c = leadConfig();
  if (!c || owner !== c.owner) return denied();
  const row = await queryOne<{ binding: string }>(
    `select jsonb_build_array('sales-review-v2',g.id,g."updatedAt",g.resources,g.scopes,a.id,a."clientId",a."clientDiscoveryId",a."redirectUris",a."tokenEndpointAuthMethod",a."requirePKCE",a."grantTypes",a.scopes,r.id,r."updatedAt")::text as binding
 from neon_auth."oauthConsent" g
 join neon_auth."oauthClient" a on a."clientId"=g."clientId"
 join neon_auth."oauthResource" r on r.identifier=$3
 where g."userId"=$1::uuid and encode(sha256(convert_to(g."clientId",'UTF8')),'hex')=$2
 and g.resources=jsonb_build_array($3::text) and a.disabled is not true and a."skipConsent" is not true and r.disabled is not true
 and current_database()='clientops_uat' and current_setting('neon.branch_id',true)=$4 and current_setting('neon.endpoint_id',true)=$5
 ${lock ? "for share of g,a,r" : ""}`,
    [owner, c.client, c.resource, c.branch, c.endpoint],
    db,
  );
  if (!row) return denied();
  return createHash("sha256").update(row.binding).digest("hex");
}
