import { afterEach, expect, it, vi } from "vitest";
import type { McpToolContext } from "@/lib/mcp/tools.server";
import {
  formSession,
  validFormSession,
  parseDecision,
  callbackSessionKind,
} from "../callback-elicitation.server";
const ctx = {
  credential: { kind: "oauth", clientId: "grok" },
  authorization: { actor: { profileId: "one" } },
} as unknown as McpToolContext;
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
it("uses negotiated form sessions only and binds them to the current client and person", () => {
  vi.stubEnv("CLIENTOPS_CALLBACK_HOST_PROMPT", "true");
  vi.stubEnv("CLIENTOPS_CALLBACK_REHEARSAL_KEY", "ab".repeat(32));
  const init = (elicitation: unknown) =>
    formSession(ctx, { protocolVersion: "2025-06-18", capabilities: { elicitation } });
  expect(init(undefined)).toBeNull();
  expect(init({ url: {} })).toBeNull();
  expect(init({})).toBeTruthy();
  const session = init({ form: {} })!;
  expect(validFormSession(ctx, session)).toBe(true);
  expect(validFormSession(ctx, session + "b")).toBe(false);
  expect(
    validFormSession({ ...ctx, credential: { kind: "oauth", clientId: "another" } }, session),
  ).toBe(false);
  expect(
    validFormSession(
      {
        ...ctx,
        authorization: {
          ...ctx.authorization,
          actor: { ...ctx.authorization.actor, profileId: "other" },
        },
      },
      session,
    ),
  ).toBe(false);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86400000);
  expect(validFormSession(ctx, session)).toBe(false);
});
it("requires the exact host form response, never free text or a model argument", () => {
  expect(parseDecision({ action: "accept", content: { choice: "Confirm" } })).toBe("confirm");
  expect(parseDecision({ action: "accept", content: { choice: "Edit date" } })).toBe("edit");
  expect(parseDecision({ action: "cancel" })).toBe("cancel");
  expect(parseDecision({ action: "decline" })).toBe("cancel");
  for (const v of [
    "Confirm",
    { confirm: true },
    { action: "accept" },
    { action: "accept", content: { choice: "Confirm", due_date: "2027-01-02" } },
    { action: "accept", content: { choice: "yes" } },
  ])
    expect(parseDecision(v)).toBeNull();
});

it("distinguishes a missing, invalid, form-only and app-capable session without logging keys", () => {
  vi.stubEnv("CLIENTOPS_CALLBACK_HOST_PROMPT", "true");
  vi.stubEnv("CLIENTOPS_CALLBACK_REHEARSAL_KEY", "ab".repeat(32));
  const extensions = {
    "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
  };
  const issue = (capabilities: object) =>
    formSession(ctx, { protocolVersion: "2025-06-18", capabilities });
  expect(callbackSessionKind(ctx, null)).toBe("absent");
  expect(callbackSessionKind(ctx, "private-token")).toBe("unverified");
  expect(callbackSessionKind(ctx, issue({ elicitation: {} }))).toBe("form");
  expect(callbackSessionKind(ctx, issue({ extensions }))).toBe("app");
  expect(callbackSessionKind(ctx, issue({ extensions, elicitation: {} }))).toBe("both");
});
