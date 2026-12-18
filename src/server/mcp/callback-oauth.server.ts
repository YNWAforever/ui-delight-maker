import { createHash } from "node:crypto";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import { queryOne, type Queryable } from "@/server/db/neon.server";
import { getProfileById } from "@/server/repositories/profiles";
import { loadAuthorizationForProfile } from "@/server/auth/authorization.server";
import { callbackPreviewEnabled } from "@/server/native-ops/callback-code.server";
import { canUseWorkforce } from "@/server/native-ops/workforce.server";
import { readOAuthMcpConfig } from "./oauth-access.server";
import { createOAuthAccessTokenVerifier } from "./oauth-verifier.server";
import type { McpTokenContext } from "./protocol.server";

export const CALLBACK_RESOURCE = "https://clientops-uat-20260930.vercel.app/api/mcp-callbacks";
export const CALLBACK_METADATA = CALLBACK_RESOURCE + "-metadata";

// Grok Bot's cloud and bot sessions can use different return paths. Treat each
// path (including a trailing slash) as an exact OAuth redirect, never a prefix.
const grokReturns: ReadonlySet<string> = new Set([
  "https://www.cursor.com/agents/mcp/oauth/callback",
  "https://www.cursor.com/bot/mcp/oauth/callback",
  "https://grok.com/connectors-oauth-exchange-code/",
]);
export function isGrokCallback(value: unknown): value is string {
  return typeof value === "string" && grokReturns.has(value);
}
export type CallbackGrant = {
  owner: string;
  clientId: string;
  resource: string;
  binding: string;
  expiresAt: number;
  check: (db: Queryable) => Promise<boolean>;
};
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function connectionOn() {
  const client = process.env.CLIENTOPS_CALLBACK_WRITE_CLIENT;
  return (
    callbackPreviewEnabled() &&
    !!client &&
    client === client.trim() &&
    !!process.env.CLIENTOPS_CALLBACK_PILOT_OWNER &&
    process.env.CLIENTOPS_CALLBACK_CARD === "true" &&
    process.env.CLIENTOPS_CALLBACK_CONNECT === "true" &&
    process.env.CLIENTOPS_MCP_OAUTH === "true" &&
    /^[a-f0-9]{64}$/.test(process.env.CLIENTOPS_CALLBACK_REHEARSAL_CLIENT ?? "") &&
    digest(client) !== process.env.CLIENTOPS_CALLBACK_REHEARSAL_CLIENT
  );
}
export type ReviewChannel = "form" | "card";
export function canSave(ctx: McpToolContext, channel: ReviewChannel) {
  return (
    process.env.CLIENTOPS_CALLBACK_SAVES === "true" &&
    process.env.CLIENTOPS_CALLBACK_CLICK_VERIFIED === channel &&
    !!currentGrant(ctx) &&
    (channel === "form" || ctx.callbackUiVerified === true) &&
    /^[0-9a-f]{64}$/i.test(process.env.CLIENTOPS_CALLBACK_SAVE_KEY ?? "") &&
    process.env.CLIENTOPS_CALLBACK_SAVE_KEY !== process.env.CLIENTOPS_CALLBACK_REHEARSAL_KEY
  );
}
export function currentGrant(ctx: McpToolContext) {
  const grant = ctx.callbackGrant;
  if (
    !connectionOn() ||
    !grant ||
    ctx.credential.kind !== "oauth" ||
    ctx.credential.clientId !== grant.clientId ||
    grant.clientId !== process.env.CLIENTOPS_CALLBACK_WRITE_CLIENT ||
    grant.resource !== CALLBACK_RESOURCE ||
    grant.owner !== process.env.CLIENTOPS_CALLBACK_PILOT_OWNER ||
    grant.owner !== ctx.authorization.actor.profileId ||
    grant.owner !== ctx.session.profile.id ||
    !Number.isFinite(grant.expiresAt) ||
    grant.expiresAt * 1000 <= Date.now() ||
    !ctx.scopes.includes("read") ||
    !canUseWorkforce(ctx.authorization, "callback")
  )
    return null;
  return grant;
}

export function isSalesCallbackClient(ctx: McpToolContext) {
  return (
    !ctx.callbackGrant &&
    ctx.credential.kind === "oauth" &&
    !!ctx.credential.clientId &&
    ctx.session.profile.id === process.env.CLIENTOPS_CALLBACK_PILOT_OWNER &&
    ctx.authorization.actor.profileId === ctx.session.profile.id &&
    ctx.scopes.includes("read") &&
    process.env.CLIENTOPS_MCP_OAUTH === "true" &&
    process.env.CLIENTOPS_CALLBACK_CARD === "true" &&
    digest(ctx.credential.clientId) === process.env.CLIENTOPS_CALLBACK_REHEARSAL_CLIENT &&
    canUseWorkforce(ctx.authorization, "callback")
  );
}

// Both MCP discovery and review reauthorization require explicit no-save mode.
export function testReader(ctx: McpToolContext) {
  return process.env.CLIENTOPS_CALLBACK_SAVES === "false" && isSalesCallbackClient(ctx);
}

export function callbackProvider() {
  const config = readOAuthMcpConfig();
  if (
    !connectionOn() ||
    !config ||
    config.baseUrl + "/api/mcp-callbacks" !== CALLBACK_RESOURCE ||
    config.issuer !== process.env.CLIENTOPS_CALLBACK_ISSUER_PIN ||
    !process.env.CLIENTOPS_CALLBACK_BRANCH_PIN ||
    !process.env.CLIENTOPS_CALLBACK_ENDPOINT_PIN ||
    !/^https:\/\/[a-z0-9.-]+\.neon\.tech\/clientops_uat\/auth$/.test(config.issuer)
  )
    return null;
  return { ...config, resource: CALLBACK_RESOURCE };
}
// No custom JWT scope is inferred from OIDC fields. Only this dedicated audience, registered
// Grok client, named Sales user and current resource consent can authorize a callback.
async function consent(owner: string, client: string, db?: Queryable) {
  const row = await queryOne<{ binding: string; pinned: boolean; redirects: unknown }>(
    `
 select c."redirectUris" as redirects, jsonb_build_array(g.id,g."updatedAt",c.id,c."updatedAt",r.id,r."updatedAt")::text as binding,
 (current_database()='clientops_uat' and current_setting('neon.branch_id',true)=$4 and current_setting('neon.endpoint_id',true)=$5) as pinned
 from neon_auth."oauthConsent" g
 join neon_auth."oauthClient" c on c."clientId"=g."clientId"
 join neon_auth."oauthResource" r on r.identifier=$3
 where g."userId"=$1::uuid and g."clientId"=$2 and g.resources=jsonb_build_array($3::text)
 and c."requirePKCE" is true and c.disabled is not true and c."skipConsent" is not true and c."clientDiscoveryId" is null

 and r.disabled is not true
 ` + (db ? " for share of g,c,r" : ""),
    [
      owner,
      client,
      CALLBACK_RESOURCE,
      process.env.CLIENTOPS_CALLBACK_BRANCH_PIN,
      process.env.CLIENTOPS_CALLBACK_ENDPOINT_PIN,
    ],
    db,
  );
  if (
    !row?.pinned ||
    !Array.isArray(row.redirects) ||
    row.redirects.length === 0 ||
    !row.redirects.every(isGrokCallback)
  )
    return null;
  return digest(row.binding);
}
export async function resolveCallbackOAuth(raw: string): Promise<McpTokenContext | null> {
  const config = callbackProvider();
  if (!config) return null;
  const token = await createOAuthAccessTokenVerifier({ ...config, exclusiveAudience: true }).verify(
    raw,
  );
  const { clientId, profileId, expiresAt } = token;
  if (
    !clientId ||
    clientId !== process.env.CLIENTOPS_CALLBACK_WRITE_CLIENT ||
    profileId !== process.env.CLIENTOPS_CALLBACK_PILOT_OWNER ||
    expiresAt * 1000 <= Date.now()
  )
    return null;
  const binding = await consent(profileId, clientId);
  if (!binding) return null;
  const profile = await getProfileById(profileId);
  if (!profile || profile.status !== "active" || profile.role !== "sales") return null;
  const authorization = await loadAuthorizationForProfile(profile);
  return {
    token: {
      credential: { kind: "oauth", clientId },
      tokenName: "Grok · own consultation callbacks",
      profileId,
      scopes: ["read"],
    },
    authorization,
    callbackGrant: {
      owner: profileId,
      clientId,
      resource: config.resource,
      binding,
      expiresAt,
      check: async (db) => (await consent(profileId, clientId, db)) === binding,
    },
  };
}

export async function browserConsent(owner: string, client: string, db: Queryable) {
  if (
    !callbackProvider() ||
    client !== process.env.CLIENTOPS_CALLBACK_WRITE_CLIENT ||
    owner !== process.env.CLIENTOPS_CALLBACK_PILOT_OWNER
  )
    return null;
  return consent(owner, client, db);
}
