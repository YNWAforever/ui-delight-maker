import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as reviewCommands from "@/server/commands/callback-review.server";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { handleMcpRequest, type McpToolCallRecord } from "../protocol.server";

const preview = vi.hoisted(() => vi.fn());
vi.mock("@/server/native-ops/callback-preview.server", () => ({ previewCallback: preview }));
const actor = "3884a225-72af-4000-9ca1-2148a90ce775";
const client = "https://grok.example/test-client";
const profile = { id: actor, role: "sales", status: "active" };
const auth = {
  actor: {
    profileId: actor,
    role: "sales",
    status: "active",
    managedDepartmentIds: [],
    managedTeamIds: [],
    directReportIds: [],
  },
  session: { profile },
  overrides: [],
  now: new Date(),
} as unknown as RequestAuthorization;
const modelTool = "review_consultation_callback",
  appTool = "callback_card_action";
const selection = { reference: "f".repeat(24), due_date: "2099-02-13" };
const checked = {
  status: "preview",
  read_only: true,
  owner: "You",
  timezone: "Asia/Hong_Kong",
  due_date: selection.due_date,
  saved: false,
  priority: "medium",
  title: "Consultation · Session",
  request: {
    code: "CB-A123456789",
    campaign: "Example",
    session: "Session",
    session_date: "2026-12-12",
    reference: selection.reference,
  },
};
const log: McpToolCallRecord[] = [];
async function call(method: string, params: unknown = {}, clientId = client) {
  const request = new Request("https://clientops-uat-20260930.vercel.app/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer test-identity" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const res = await handleMcpRequest(request, {
    resolveToken: async () => null,
    resolveOAuthToken: async () => ({
      token: {
        credential: { kind: "oauth", clientId },
        tokenName: "oauth",
        scopes: ["read"],
        profileId: actor,
      },
      authorization: auth,
    }),
    recordToolCall: async (r) => {
      log.push(r);
    },
  });
  return await res.json();
}
const invoke = async (name: string, args: unknown) => call("tools/call", { name, arguments: args });
const tools = async (clientId = client) =>
  (await call("tools/list", {}, clientId)).result.tools as {
    name: string;
    _meta?: { ui: { visibility: string[]; resourceUri: string } };
    annotations?: { readOnlyHint: boolean };
  }[];
beforeEach(() => {
  vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
  vi.stubEnv("VERCEL_PROJECT_ID", "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ");
  vi.stubEnv("VERCEL_ENV", "production");
  for (const key of [
    "NATIVE_OPS",
    "CAMPAIGN_PILOT",
    "MCP_OAUTH",
    "CALLBACK_PREVIEW",
    "NATIVE_CUTOVER",
    "CALLBACK_CARD",
  ])
    vi.stubEnv("CLIENTOPS_" + key, "true");
  vi.stubEnv("CLIENTOPS_CALLBACK_PILOT_OWNER", actor);
  vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "false");
  vi.stubEnv(
    "CLIENTOPS_CALLBACK_REHEARSAL_CLIENT",
    createHash("sha256").update(client).digest("hex"),
  );
  vi.stubEnv("CLIENTOPS_CALLBACK_REHEARSAL_KEY", "bc".repeat(32));
  log.length = 0;
  preview.mockReset().mockResolvedValue(checked);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
describe("Grok callback card", () => {
  it.each([
    { condition: "enabled with a browser save key", saves: "true", saveKey: "cd".repeat(32) },
    { condition: "enabled without a browser save key", saves: "true", saveKey: "" },
    { condition: "unset", saves: undefined, saveKey: "" },
    { condition: "malformed", saves: "FALSE", saveKey: "" },
  ])("sales review is refused when saves are $condition", async ({ saves, saveKey }) => {
    vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", saves);
    vi.stubEnv("CLIENTOPS_CALLBACK_CLICK_VERIFIED", "browser");
    vi.stubEnv("CLIENTOPS_CALLBACK_HOST_PROMPT", "true");
    vi.stubEnv("CLIENTOPS_CALLBACK_SAVE_KEY", saveKey);
    const issueReview = vi
      .spyOn(reviewCommands, "issueReview")
      .mockRejectedValue(new Error("Unexpected review write"));

    const result = (await invoke(modelTool, selection)).result;
    const payload = JSON.parse(result.content[0].text);
    expect(payload).toEqual({
      status: "use_callback_connection",
      saved: false,
      message:
        "Use the ClientOps callback connection at https://clientops-uat-20260930.vercel.app/api/mcp-callbacks. Nothing was created.",
    });
    expect(payload).not.toHaveProperty("review_url");
    expect(result._meta).toBeUndefined();
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(payload) }]);
    expect(issueReview).not.toHaveBeenCalled();
  });
  it.each(["true", undefined, "false "])(
    "hides Sales rehearsal resources and forms when saves is %s",
    async (saves) => {
      vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", saves);
      vi.stubEnv("CLIENTOPS_CALLBACK_HOST_PROMPT", "true");
      const init = await call("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: { elicitation: { form: {} } },
      });
      expect.soft(init.result.capabilities.resources).toBeUndefined();
      expect.soft((await call("resources/list")).error).toBeDefined();
      for (const uri of [
        "ui://clientops/callback-review-v5.html",
        "ui://clientops/callback-review-v4.html",
      ])
        expect.soft((await call("resources/read", { uri })).error).toBeDefined();
      const list = await tools();
      expect.soft(list.find((tool) => tool.name === modelTool)?._meta).toBeUndefined();
      expect.soft(list.map((tool) => tool.name)).not.toContain(appTool);
      expect.soft(list.map((tool) => tool.name)).not.toContain("request_callback_confirmation");
    },
  );
  it("sales review still rehearses while saves are off", async () => {
    const result = (await invoke(modelTool, selection)).result;
    expect(result.structuredContent).toMatchObject({ status: "rehearsal", saved: false });
  });
  it("serves the updated rehearsal to a verified host using the previous catalog URI only in no-save mode", async () => {
    const old = "ui://clientops/callback-review-v4.html";
    vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "false");
    const legacy = await call("resources/read", { uri: old });
    expect(legacy.result?.contents[0]).toMatchObject({
      uri: old,
      mimeType: "text/html;profile=mcp-app",
    });
    expect(legacy.result.contents[0].text).toBe(
      (await call("resources/read", { uri: "ui://clientops/callback-review-v5.html" })).result
        .contents[0].text,
    );
    expect((await call("resources/read", { uri: old + "?x" })).error).toBeTruthy();
    expect((await call("resources/read", { uri: old }, "other")).error).toBeTruthy();
    vi.stubEnv("CLIENTOPS_CALLBACK_SAVES", "true");
    expect((await call("resources/read", { uri: old })).error).toBeTruthy();
  });
  it("offers the review request during separate tool discovery but never accepts a click from an unnegotiated session", async () => {
    vi.stubEnv("CLIENTOPS_CALLBACK_HOST_PROMPT", "true");
    const name = "request_callback_confirmation";
    expect((await tools()).map((t) => t.name)).toContain(name);
    expect((await tools("different")).map((t) => t.name)).not.toContain(name);
    expect((await invoke(name, selection)).error).toMatchObject({
      code: -32602,
      message: expect.stringContaining(
        "No task was created. This chat did not open a private form.",
      ),
    });
    expect(log.at(-1)?.errorCode).toBe("invalid_input");
    expect((await invoke(name, { ...selection, confirm: true })).error).toBeDefined();
    expect(preview).not.toHaveBeenCalled();
  });
  it("discovers the card over the existing OAuth connection and isolates the app-only round trip", async () => {
    const list = await tools();
    const review = list.find((t) => t.name === modelTool);
    expect(review?._meta?.ui.resourceUri).toMatch(/^ui:\/\//);
    expect(review?.annotations?.readOnlyHint).toBe(true);
    expect(list.find((t) => t.name === appTool)).toMatchObject({
      _meta: { ui: { visibility: ["app"] } },
      annotations: { readOnlyHint: false },
    });
    const uri = review!._meta!.ui.resourceUri;
    expect(
      (await call("initialize", { protocolVersion: "2025-06-18" })).result.capabilities.resources,
    ).toBeDefined();
    expect((await call("resources/list")).result.resources).toMatchObject([
      { uri, mimeType: "text/html;profile=mcp-app" },
    ]);
    const resource = (await call("resources/read", { uri })).result.contents[0];
    expect(resource.mimeType).toBe("text/html;profile=mcp-app");
    expect(resource.text).toContain("ui/initialize");
    expect(resource.text).not.toContain(selection.reference);
    expect((await call("resources/read", { uri }, "different")).error).toBeTruthy();
    expect((await call("resources/read", { uri: uri + "?other" })).error).toBeTruthy();
    expect((await tools("different")).map((t) => t.name)).not.toContain(modelTool);
    vi.stubEnv("CLIENTOPS_CALLBACK_CARD", "false");
    expect((await tools()).map((t) => t.name)).not.toContain(appTool);
    expect((await tools()).map((t) => t.name)).toContain("preview_consultation_callback");
  });
  it("keeps the challenge out of public content and traces, and rejects tampering and typed approval", async () => {
    const out = (await invoke(modelTool, selection)).result;
    expect(out?._meta?.callback?.handle).toBeTruthy();
    const handle = out._meta.callback.handle;
    expect(out.structuredContent).toMatchObject({ code: "CB-A123456789", saved: false });
    expect(JSON.stringify(out.structuredContent)).not.toContain(handle);
    expect(out._meta.callback.mode).toBe("test");
    expect(JSON.stringify(out.content)).not.toContain(handle);
    expect(JSON.stringify(out.content)).toContain("CB-A123456789");
    expect((await invoke(appTool, { confirm: true })).result.isError).toBe(true);
    expect(
      (await invoke(appTool, { handle, action: "confirm", due_date: "2099-02-14" })).result.isError,
    ).toBe(true);
    expect(
      (await invoke(appTool, { handle: handle + "a", action: "confirm" })).result.isError,
    ).toBe(true);
    const passed = (await invoke(appTool, { handle, action: "confirm" })).result;
    expect(JSON.parse(passed.content[0].text)).toMatchObject({ status: "tested", saved: false });
    expect(JSON.stringify(log)).not.toContain(handle);
    expect(log.at(-1)?.status).toBe("ok");
    const stale = (await invoke(modelTool, selection)).result._meta.callback.handle;
    preview.mockResolvedValueOnce({ ...checked, status: "unavailable" });
    expect((await invoke(appTool, { handle: stale, action: "confirm" })).result.isError).toBe(true);
    const expiring = (await invoke(modelTool, selection)).result._meta.callback.handle;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 610000);
    expect((await invoke(appTool, { handle: expiring, action: "confirm" })).result.isError).toBe(
      true,
    );
  });
  it("retires the rehearsal challenge on cancellation and after one successful round trip", async () => {
    for (const action of ["cancel", "edit", "confirm"]) {
      const handle = (await invoke(modelTool, selection)).result._meta.callback.handle;
      const first = (await invoke(appTool, { handle, action })).result;
      expect(first.isError).not.toBe(true);
      expect((await invoke(appTool, { handle, action: "confirm" })).result.isError).toBe(true);
    }
  });
  it("never issues a private challenge on a stale request or without a valid dedicated canary key", async () => {
    preview.mockResolvedValueOnce({ status: "unavailable" });
    expect((await invoke(modelTool, selection)).result?._meta).toBeUndefined();
    vi.stubEnv("CLIENTOPS_CALLBACK_REHEARSAL_KEY", "");
    expect((await tools()).some((t) => t.name === modelTool)).toBe(false);
  });
});
