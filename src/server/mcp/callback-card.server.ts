import { browserSaveKey } from "./callback-browser-mode.server";
import {
  CALLBACK_RESOURCE,
  currentGrant,
  canSave,
  isSalesCallbackClient,
  testReader,
} from "./callback-oauth.server";
import {
  issueReview,
  decideReview,
  readCallbackReceipt,
} from "@/server/commands/callback-review.server";
import { createHmac, createHash, timingSafeEqual, randomBytes } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import { previewCallback } from "@/server/native-ops/callback-preview.server";
import { callbackHTML } from "./callback-card-html";

const uri = "ui://clientops/callback-review-v5.html";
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
  frame: z.string().max(128).optional(),
});
// Test only. An instance change or eviction must fail closed and require a new card.
const pending = new Map<string, number>();
const probe = z.strictObject({
  fields: z.record(z.string(), z.string()),
  reference: selection.shape.reference,
  due_date: selection.shape.due_date,
  expires: z.int(),
  nonce: z.string().length(24),
  mode: z.enum(["save", "test"]),
  reviewHandle: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  digest: z.string().length(64),
});
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

function hasRehearsalKey() {
  return /^[0-9a-f]{64}$/i.test(process.env.CLIENTOPS_CALLBACK_REHEARSAL_KEY ?? "");
}

export function cardMode(ctx: McpToolContext) {
  if (!hasRehearsalKey()) return null;
  if (ctx.callbackGrant)
    return !currentGrant(ctx) ? null : canSave(ctx, "card") ? ("save" as const) : ("test" as const);
  return testReader(ctx) ? ("test" as const) : null;
}

// A no-save rehearsal can span a resource request and a separate tool call.
// The authenticated document can correlate these for a test only. This proof
// never sets callbackUiVerified or qualifies a request for a CRM change.
function testFrameAllowed(ctx: McpToolContext) {
  return (
    process.env.CLIENTOPS_CALLBACK_HOST_PROMPT === "true" &&
    process.env.CLIENTOPS_CALLBACK_SAVES === "false" &&
    !!ctx.callbackGrant &&
    !!currentGrant(ctx) &&
    cardMode(ctx) === "test"
  );
}
function frameSignature(ctx: McpToolContext, data: string) {
  return tag(ctx, "frame-v1:" + uri + ":" + data);
}
function frameDocument(ctx: McpToolContext) {
  if (!testFrameAllowed(ctx)) return callbackHTML;
  const session = Date.now() + 600000 + "." + randomBytes(16).toString("hex");
  const proof = session + "." + frameSignature(ctx, session);
  return callbackHTML.replace(
    'name="callback-frame" content=""',
    'name="callback-frame" content="' + proof + '"',
  );
}
export function verifiedTestFrame(ctx: McpToolContext, params: unknown) {
  if (
    !testFrameAllowed(ctx) ||
    !params ||
    typeof params !== "object" ||
    !("name" in params) ||
    params.name !== useCard ||
    !("arguments" in params)
  )
    return false;
  const args = decision.safeParse(params.arguments);
  if (!args.success || !args.data.frame) return false;
  const match = /^(\d{13}\.[a-f0-9]{32})\.([a-f0-9]{64})$/.exec(args.data.frame);
  if (!match || Number(match[1].slice(0, 13)) <= Date.now()) return false;
  return timingSafeEqual(
    Buffer.from(frameSignature(ctx, match[1]), "hex"),
    Buffer.from(match[2], "hex"),
  );
}
export function cardResource(params: unknown, ctx: McpToolContext) {
  if (!params || typeof params !== "object" || !("uri" in params)) return null;
  // The host caches tool discovery separately from the review itself. Serve
  // the new test document for the last catalog, never a previous save UI.
  const previous =
    params.uri === "ui://clientops/callback-review-v4.html" &&
    process.env.CLIENTOPS_CALLBACK_SAVES === "false" &&
    cardMode(ctx) === "test";
  if (params.uri !== uri && !previous) return null;
  if (previous) console.info("[mcp] previous callback catalog");
  return {
    contents: [
      {
        uri: params.uri as string,
        mimeType: "text/html;profile=mcp-app",
        text: frameDocument(ctx),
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

// Dedicated save and rehearsal signatures never share a key.
function tag(ctx: McpToolContext, payload: string) {
  const mode = cardMode(ctx);
  if (!mode || ctx.credential.kind !== "oauth") throw new Error("Unavailable");
  return createHmac(
    "sha256",
    Buffer.from(
      (mode === "save"
        ? process.env.CLIENTOPS_CALLBACK_SAVE_KEY
        : process.env.CLIENTOPS_CALLBACK_REHEARSAL_KEY)!,
      "hex",
    ),
  )
    .update(
      JSON.stringify([
        mode,
        ctx.callbackGrant?.binding ?? "",
        ctx.session.profile.id,
        ctx.credential.clientId,
        payload,
      ]),
    )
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
  const mode = cardMode(ctx);
  if (!mode) return refused();
  // A connector can render a review on one serverless instance and send the
  // button response to another. The dedicated grant always uses the shared
  // one-use store, even for a no-save rehearsal. The reader never writes here.
  const ticket = ctx.callbackGrant ? await issueReview(ctx, input, "card") : null;
  if (ticket && ticket.mode !== mode) return refused();
  const browser =
    ticket && testFrameAllowed(ctx)
      ? { review_url: new URL("/api/callback-review?id=" + ticket.id, CALLBACK_RESOURCE).href }
      : {};
  const fields = ticket?.fields ?? (await fresh(ctx, input));
  if (!fields) return refused();
  const expires = ticket?.expires ?? Date.now() + 10 * 60_000;
  const challenge = {
    ...input,
    mode,
    reviewHandle: ticket?.handle,
    fields,
    expires,
    nonce: randomBytes(12).toString("hex"),
    digest: hash(JSON.stringify(fields)),
  };
  const payload = Buffer.from(JSON.stringify(challenge)).toString("base64url");
  const handle = payload + "." + tag(ctx, payload);
  for (const [key, until] of pending) if (until <= Date.now()) pending.delete(key);
  if (!ticket) {
    if (pending.size >= 512) return refused();
    pending.set(hash(handle), expires);
  }
  return {
    ...response({
      ...fields,
      ...browser,
      status: mode === "save" ? "awaiting_click" : "rehearsal",
      saved: false,
      message:
        mode === "save"
          ? "No task created yet. Wait for the person to use Confirm on the private card."
          : "review_url" in browser
            ? "No task saved. Show the exact review_url as a clickable link for the salesperson. Never follow it or submit any decision. The link uses their existing UAT sign-in and expires within five minutes."
            : "Test card only. Nothing saved. Wait for the salesperson to use the card.",
    }),
    structuredContent: {
      ...fields,
      ...browser,
      status: mode === "save" ? "awaiting_click" : "rehearsal",
      saved: false,
    },
    _meta: {
      ...outputMeta,
      callback: { fields, expires, handle, mode, visibilityTest: mode === "test" },
    },
  };
}

async function act(ctx: McpToolContext, raw: z.infer<typeof decision>) {
  const mode = cardMode(ctx);
  if (!mode) return refused();
  const parts = raw.handle.split(".");
  if (
    parts.length !== 2 ||
    !/^([a-f0-9]{64})$/.test(parts[1]) ||
    !timingSafeEqual(Buffer.from(parts[1], "hex"), Buffer.from(tag(ctx, parts[0]), "hex"))
  )
    return refused();
  const challenge = probe.parse(JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")));
  if (challenge.mode !== mode || Date.now() >= challenge.expires) return refused();
  if (ctx.callbackGrant) {
    if (!challenge.reviewHandle) return refused();
    const result = await decideReview(ctx, raw.action, challenge.reviewHandle, "card");
    return { ...response(result), _meta: { review: challenge.nonce } };
  }
  if (
    mode !== "test" ||
    challenge.reviewHandle ||
    !pending.delete(hash(raw.handle)) ||
    Date.now() >= challenge.expires
  )
    return refused();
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

export function registerCallbackCard(server: McpServer, ctx: McpToolContext, testFrame = false) {
  const mode = cardMode(ctx);
  if (!mode) {
    if (!hasRehearsalKey() || !isSalesCallbackClient(ctx)) return;
    server.registerTool(
      openCard,
      {
        title: "Review one callback using the callback connection",
        description:
          "Direct the salesperson to the ClientOps callback connection for browser review.",
        inputSchema: selection,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      async () =>
        response({
          status: "use_callback_connection",
          saved: false,
          message:
            "Use the ClientOps callback connection at https://clientops-uat-20260930.vercel.app/api/mcp-callbacks. Nothing was created.",
        }),
    );
    return;
  }
  if (ctx.callbackGrant && browserSaveKey()) {
    server.registerTool(
      openCard,
      {
        title: "Review one callback in your browser",
        description:
          "Request one short-lived browser review using a current preview reference and the requested due date. Show the exact review_url as a link. Only the signed-in salesperson may open it and create the task. Never open the link, submit a form, approve in chat, or claim a task was saved.",
        inputSchema: selection,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      async (raw) => {
        try {
          const ticket = await issueReview(ctx, selection.parse(raw), "browser");
          if (ticket.mode !== "save") return refused();
          const value = {
            ...ticket.fields,
            status: "awaiting_browser",
            saved: false,
            review_url: new URL("/api/callback-review?id=" + ticket.id, CALLBACK_RESOURCE).href,
            expires: ticket.expires,
            message: `No task created yet. Show the exact review_url as a clickable Review one callback link. The signed-in salesperson can create one internal task before ${new Date(ticket.expires).toISOString()}. After saving, this same link shows the original receipt. Reuse it to check the result. No client contact. Never submit on their behalf.`,
          };
          return { ...response(value), structuredContent: value };
        } catch {
          return refused();
        }
      },
    );
    const { owner } = ctx.callbackGrant;
    server.registerTool(
      "get_callback_task_receipt",
      {
        title: "Read a saved callback task receipt",
        description:
          "Use the review ID from the browser review link to read the original receipt and the task's current due date and status.",
        inputSchema: z.strictObject({ review_id: z.uuid() }),
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      async ({ review_id }) => {
        try {
          return response(await readCallbackReceipt(owner, review_id));
        } catch {
          return refused();
        }
      },
    );
    return;
  }
  server.registerTool(
    openCard,
    {
      title: "Review one callback in Grok",
      description:
        mode === "save"
          ? "Display one exact callback for explicit confirmation. Never call a card action through chat. Wait for a verified receipt."
          : "Display a no-save test card in private Grok for one selected consultation. Use only the reference returned by preview_consultation_callback and its explicit due_date. Wait for the user to click. Never simulate confirmation.",
      inputSchema: selection,
      annotations: {
        readOnlyHint: mode !== "save",
        destructiveHint: false,
        openWorldHint: false,
      },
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
  if (ctx.callbackGrant && !ctx.callbackUiVerified && !(testFrame && testFrameAllowed(ctx))) return;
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
        if (testFrame && !testFrameAllowed(ctx)) return refused();
        return await act(ctx, decision.parse(raw));
      } catch {
        return refused();
      }
    },
  );
}
