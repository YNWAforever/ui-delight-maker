import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import { decideReview, issueReview } from "@/server/commands/callback-review.server";
import { queryOne } from "@/server/db/neon.server";
import { canSave, digest } from "./callback-oauth.server";

export const formTool = "request_callback_confirmation";
export const formSelection = z.strictObject({
  reference: z.string().regex(/^[0-9a-f]{24}$/),
  due_date: z.iso.date(),
});
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
function sign(ctx: McpToolContext, payload: string) {
  const key = process.env.CLIENTOPS_CALLBACK_REHEARSAL_KEY;
  if (
    !key ||
    !/^[0-9a-f]{64}$/i.test(key) ||
    ctx.credential.kind !== "oauth" ||
    !ctx.credential.clientId
  )
    return null;
  return createHmac("sha256", Buffer.from(key, "hex"))
    .update(
      JSON.stringify([
        "form-v1",
        ctx.authorization.actor.profileId,
        ctx.credential.clientId,
        ctx.callbackGrant?.binding ?? "",
        payload,
      ]),
    )
    .digest("hex");
}
// Negotiation is private to a verified client and profile. Never infer support from User-Agent.
export function formSession(ctx: McpToolContext, params: unknown) {
  if (
    process.env.CLIENTOPS_CALLBACK_HOST_PROMPT !== "true" ||
    !object(params) ||
    !object(params.capabilities) ||
    typeof params.protocolVersion !== "string" ||
    params.protocolVersion < "2025-06-18"
  )
    return null;
  const support = params.capabilities.elicitation;
  const form = object(support) && (Object.keys(support).length === 0 || object(support.form));
  const ext = params.capabilities.extensions;
  const ui = object(ext) ? ext["io.modelcontextprotocol/ui"] : undefined;
  const app =
    object(ui) && Array.isArray(ui.mimeTypes) && ui.mimeTypes.includes("text/html;profile=mcp-app");
  if (!form && !app) return null;
  const kind = form ? (app ? "b" : "f") : "a";
  const data = kind + "." + (Date.now() + 60 * 60_000) + "." + randomBytes(16).toString("hex");
  const tag = sign(ctx, data);
  return tag ? data + "." + tag : null;
}
export function validFormSession(
  ctx: McpToolContext,
  key: string | null,
  purpose: "form" | "app" = "form",
): key is string {
  if (
    process.env.CLIENTOPS_CALLBACK_HOST_PROMPT !== "true" ||
    !key ||
    !/^[fab]\.\d{13}\.[0-9a-f]{32}\.[0-9a-f]{64}$/.test(key)
  )
    return false;
  const [kind, deadline, nonce, tag] = key.split(".");
  if (kind !== "b" && kind !== (purpose === "form" ? "f" : "a")) return false;
  const expected = sign(ctx, kind + "." + deadline + "." + nonce);
  return (
    !!expected &&
    Date.now() < Number(deadline) &&
    timingSafeEqual(Buffer.from(tag), Buffer.from(expected))
  );
}
// Only fixed capability labels can enter the deployment logs. Never log a session ID.
export function callbackSessionKind(ctx: McpToolContext, key: string | null) {
  if (!key) return "absent";
  const app = validFormSession(ctx, key, "app");
  const form = validFormSession(ctx, key);
  if (app) return form ? "both" : "app";
  return form ? "form" : "unverified";
}
const decision = z.union([
  z.strictObject({ action: z.enum(["cancel", "decline"]) }),
  z.strictObject({
    action: z.literal("accept"),
    content: z.strictObject({ choice: z.enum(["Confirm", "Edit date", "Cancel"]) }),
  }),
]);
export function parseDecision(raw: unknown) {
  const result = decision.safeParse(raw);
  if (!result.success) return null;
  if (result.data.action !== "accept" || result.data.content.choice === "Cancel") return "cancel";
  return result.data.content.choice === "Confirm" ? "confirm" : "edit";
}
// This is a private JSON-RPC response to a server request. There is no model-callable
// confirmation method. The id, session, client, actor, audience and live grant must all match.
export async function answerForm(
  ctx: McpToolContext,
  session: string,
  body: Record<string, unknown>,
) {
  const choice = parseDecision(body.result);
  if (
    !choice ||
    typeof body.id !== "string" ||
    !/^cb_[0-9a-f]{64}$/.test(body.id) ||
    "method" in body ||
    "error" in body ||
    !validFormSession(ctx, session)
  )
    return new Response(null, { status: 400 });
  try {
    await decideReview(ctx, choice, body.id.slice(3), "form", session);
    return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
  } catch {
    return new Response(null, { status: 403 });
  }
}
function event(value: unknown) {
  return new TextEncoder().encode("event: message\ndata: " + JSON.stringify(value) + "\n\n");
}
type PublicOutcome = { status: string; saved: boolean; receipt?: string; message?: string };
// Session keys contain random server nonces. MCP request IDs are unique within the session.
function formReviewId(session: string, id: string | number) {
  const d = digest(JSON.stringify(["prompt", session, id]));
  return [
    d.slice(0, 8),
    d.slice(8, 12),
    "4" + d.slice(13, 16),
    "8" + d.slice(17, 20),
    d.slice(20, 32),
  ].join("-");
}
export async function cancelForm(ctx: McpToolContext, session: string, params: unknown) {
  if (
    !validFormSession(ctx, session) ||
    !object(params) ||
    !(typeof params.requestId === "string" || typeof params.requestId === "number")
  )
    return;
  await queryOne(
    "update callback_reviews set state='cancelled' where id=$1 and actor_id=$2 and channel='form' and state='pending' returning id",
    [formReviewId(session, params.requestId), ctx.authorization.actor.profileId],
  );
}
export async function promptForm(
  ctx: McpToolContext,
  session: string,
  args: unknown,
  id: string | number,
  finish: (outcome: PublicOutcome, failed: boolean) => Promise<void>,
) {
  const input = formSelection.parse(args);
  if (!validFormSession(ctx, session)) throw new Error("Unavailable");
  const review = await issueReview(ctx, input, "form", session, formReviewId(session, id));
  const f = review.fields;
  const label =
    review.mode === "save"
      ? "Confirm creates ONE internal task assigned to you. No client contact."
      : "TEST ONLY. No task will be created or sent.";
  const message = [
    label,
    "Consultation request " + f.code,
    f.campaign,
    f.session + " · " + f.session_date,
    "Task · " + f.title,
    "Owner · You",
    "Due · " + f.due_date + " (" + f.timezone + ")",
    "Priority · " + f.priority,
    "Use Edit date for a new preview. Check the code before confirming.",
  ].join("\n");
  const elicitation = {
    jsonrpc: "2.0",
    id: "cb_" + review.handle,
    method: "elicitation/create",
    params: {
      message,
      requestedSchema: {
        type: "object",
        properties: {
          choice: {
            type: "string",
            title: review.mode === "save" ? "Review this callback" : "Test the button",
            enum: ["Confirm", "Edit date", "Cancel"],
          },
        },
        required: ["choice"],
      },
    },
  };
  let disconnected = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(out) {
      out.enqueue(event(elicitation));
      let outcome: PublicOutcome | undefined;
      try {
        // No database transaction or write lock is held while the person decides.
        while (!disconnected && Date.now() < review.expires) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          const row = await queryOne<{ state: string; receipt_id: string | null }>(
            "select state,receipt_id from callback_reviews where handle_digest=$1 and actor_id=$2 and mode=$3 and channel='form'",
            [digest(session + ":" + review.handle), ctx.authorization.actor.profileId, review.mode],
          );
          if (!row || row.state === "superseded") break;
          if (row.state === "pending") continue;
          if (
            row.state === "saved" &&
            row.receipt_id &&
            review.mode === "save" &&
            canSave(ctx, "form")
          ) {
            outcome = { status: "saved", saved: true, receipt: row.receipt_id };
            break;
          }
          if (["cancelled", "edited", "tested"].includes(row.state)) {
            outcome = { status: row.state, saved: false };
            break;
          }
          break;
        }
      } catch {
        /* No acknowledgement without a verified terminal result. */
      }
      if (!outcome)
        await decideReview(ctx, "cancel", review.handle, "form", session).catch(() => undefined);
      const result = outcome ?? {
        status: "unverified",
        saved: false,
        message: "No receipt verified. Check the task list before retrying.",
      };
      await finish(result, !outcome);
      if (!disconnected) {
        out.enqueue(
          event({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(result) }],
              ...(!outcome ? { isError: true } : {}),
            },
          }),
        );
        out.close();
      }
    },
    cancel() {
      disconnected = true;
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no",
    },
  });
}
