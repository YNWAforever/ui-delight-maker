import { createHmac, createHash, timingSafeEqual, randomBytes } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import { previewCallback } from "@/server/native-ops/callback-preview.server";
import { canUseWorkforce } from "@/server/native-ops/workforce.server";
import { callbackHTML } from "./callback-card-html";

const uri = "ui://clientops/callback-review-v3.html";
export const callbackDescriptor = {
  uri,
  name: "ClientOps callback rehearsal",
  mimeType: "text/html;profile=mcp-app",
};
const outputMeta = {
  ui: { resourceUri: uri },
  "ui/resourceUri": uri,
  "openai/outputTemplate": uri,
  "openai/widgetAccessible": true,
};
export const openCard = "review_consultation_callback";
export const useCard = "callback_card_action";
const selection = z.strictObject({
  reference: z.string().regex(/^[a-f0-9]{24}$/),
  due_date: z.iso.date(),
});
const decision = z.strictObject({
  handle: z.string().min(32).max(4096),
  action: z.enum(["confirm", "cancel", "edit"]),
});
// Test only. An instance change or eviction must fail closed and require a new card.
const pending = new Map<string, number>();
const probe = z.strictObject({
  fields: z.record(z.string(), z.string()),
  reference: selection.shape.reference,
  due_date: selection.shape.due_date,
  expires: z.int(),
  nonce: z.string().length(24),
  digest: z.string().length(64),
});
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export function cardMode(ctx: McpToolContext) {
  const credential = ctx.credential;
  if (
    process.env.CLIENTOPS_CALLBACK_CARD !== "true" ||
    process.env.CLIENTOPS_MCP_OAUTH !== "true" ||
    credential.kind !== "oauth" ||
    !credential.clientId ||
    !ctx.scopes.includes("read") ||
    ctx.authorization.actor.profileId !== ctx.session.profile.id ||
    ctx.session.profile.id !== process.env.CLIENTOPS_CALLBACK_PILOT_OWNER ||
    !canUseWorkforce(ctx.authorization, "callback")
  )
    return null;
  if (
    hash(credential.clientId) !== process.env.CLIENTOPS_CALLBACK_REHEARSAL_CLIENT ||
    !/^[a-f0-9]{64}$/i.test(process.env.CLIENTOPS_CALLBACK_REHEARSAL_KEY ?? "")
  )
    return null;
  return "test" as const;
}

export function cardResource(params: unknown) {
  if (!params || typeof params !== "object" || !("uri" in params) || params.uri !== uri)
    return null;
  return {
    contents: [
      {
        uri,
        mimeType: "text/html;profile=mcp-app",
        text: callbackHTML,
        _meta: {
          ui: {
            prefersBorder: true,
            csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
          },
        },
      },
    ],
  };
}
function response(value: object, error = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    ...(error ? { isError: true } : {}),
  };
}
const refused = () =>
  response(
    {
      status: "unavailable",
      saved: false,
      message: "Could not verify this review. Check the current request before continuing.",
    },
    true,
  );

// Only a rehearsal. This signer has no authority on the independent save endpoint.
function tag(ctx: McpToolContext, payload: string) {
  if (cardMode(ctx) !== "test" || ctx.credential.kind !== "oauth") throw new Error("Unavailable");
  return createHmac("sha256", Buffer.from(process.env.CLIENTOPS_CALLBACK_REHEARSAL_KEY!, "hex"))
    .update(JSON.stringify(["test-v1", ctx.session.profile.id, ctx.credential.clientId, payload]))
    .digest("hex");
}
type CardInput = z.infer<typeof selection>;
async function fresh(ctx: McpToolContext, input: CardInput) {
  const result = await previewCallback(ctx.authorization, input);
  if (
    result.status !== "preview" ||
    result.saved ||
    result.due_date !== input.due_date ||
    result.request.reference !== input.reference
  )
    return null;
  const { code, campaign, session, session_date } = result.request;
  const { title, owner, priority, due_date, timezone } = result;
  return { code, campaign, session, session_date, title, owner, priority, due_date, timezone };
}
async function start(ctx: McpToolContext, input: CardInput) {
  if (cardMode(ctx) !== "test") return refused();
  const fields = await fresh(ctx, input);
  if (!fields) return refused();
  const expires = Date.now() + 10 * 60_000;
  const challenge = {
    ...input,
    fields,
    expires,
    nonce: randomBytes(12).toString("hex"),
    digest: hash(JSON.stringify(fields)),
  };
  const payload = Buffer.from(JSON.stringify(challenge)).toString("base64url");
  const handle = payload + "." + tag(ctx, payload);
  for (const [key, until] of pending) if (until <= Date.now()) pending.delete(key);
  if (pending.size >= 512) return refused();
  pending.set(hash(handle), expires);
  return {
    ...response({
      ...fields,
      status: "rehearsal",
      saved: false,
      message: "Test card only. Nothing saved. Wait for the salesperson to use the card.",
    }),
    structuredContent: { ...fields, status: "rehearsal", saved: false },
    _meta: {
      ...outputMeta,
      callback: { fields, expires, handle, mode: "test", visibilityTest: true },
    },
  };
}

async function act(ctx: McpToolContext, raw: z.infer<typeof decision>) {
  if (cardMode(ctx) !== "test") return refused();
  const parts = raw.handle.split(".");
  if (
    parts.length !== 2 ||
    !/^([a-f0-9]{64})$/.test(parts[1]) ||
    !timingSafeEqual(Buffer.from(parts[1], "hex"), Buffer.from(tag(ctx, parts[0]), "hex"))
  )
    return refused();
  const challenge = probe.parse(JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")));
  if (!pending.delete(hash(raw.handle)) || Date.now() >= challenge.expires) return refused();
  if (raw.action === "confirm") {
    const fields = await fresh(ctx, {
      reference: challenge.reference,
      due_date: challenge.due_date,
    });
    if (
      !fields ||
      hash(JSON.stringify(fields)) !== challenge.digest ||
      Date.now() >= challenge.expires
    )
      return refused();
  }
  return {
    ...response({
      status: raw.action === "confirm" ? "tested" : raw.action === "edit" ? "edit" : "cancelled",
      saved: false,
    }),
    _meta: { review: challenge.nonce },
  };
}

export function registerCallbackCard(server: McpServer, ctx: McpToolContext) {
  if (!cardMode(ctx)) return;
  server.registerTool(
    openCard,
    {
      title: "Review one callback in Grok",
      description:
        "Display a no-save test card in private Grok for one selected consultation. Use only the reference returned by preview_consultation_callback and its explicit due_date. Wait for the user to click. Never simulate confirmation.",
      inputSchema: selection,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: outputMeta,
    },
    async (raw) => {
      try {
        return await start(ctx, selection.parse(raw));
      } catch {
        return refused();
      }
    },
  );
  server.registerTool(
    useCard,
    {
      title: "Handle a button on a private callback card",
      description: "Only available to the review card after a user click.",
      inputSchema: decision,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (raw) => {
      try {
        return await act(ctx, decision.parse(raw));
      } catch {
        return refused();
      }
    },
  );
}
