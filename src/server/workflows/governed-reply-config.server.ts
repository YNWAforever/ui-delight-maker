import { nativeCutover } from "@/lib/native-cutover";
import { getN8nDispatchConfig } from "@/lib/n8n";

/** Vercel uses NODE_ENV=production for previews as well as production deployments. */
export function isGovernedReplyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const sandbox = env.VERCEL_ENV
    ? env.VERCEL_ENV === "preview" || env.VERCEL_ENV === "development"
    : env.NODE_ENV === "development" || env.NODE_ENV === "test";
  return (sandbox || nativeCutover(env)) && env.CLIENTOPS_GOVERNED_REPLY_SANDBOX === "true";
}

export function getGovernedReplyDispatchConfig() {
  if (!isGovernedReplyEnabled()) return null;
  const value = process.env.N8N_SANDBOX_DRAFT_REPLY_WEBHOOK_URL;
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))
  )
    return null;
  return getN8nDispatchConfig(url.href);
}
