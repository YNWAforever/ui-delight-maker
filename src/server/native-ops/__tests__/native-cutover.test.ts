import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { nativeCutover } from "@/lib/native-cutover";
import { triggerN8n, getN8nDispatchConfig } from "@/lib/n8n";
import { assertWorkflowToken } from "@/server/workflows/assert-workflow-token.server";
import { dispatchInvitationEmail } from "@/server/admin/invitation-email.server";
beforeEach(() => {
  vi.stubEnv("VERCEL_PROJECT_ID", "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ");
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
  vi.stubEnv("CLIENTOPS_NATIVE_OPS", "true");
  vi.stubEnv("CLIENTOPS_NATIVE_CUTOVER", "true");
  vi.stubEnv("N8N_WORKFLOW_TOKEN", "test-token");
  vi.stubEnv("N8N_USER_INVITATION_WEBHOOK_URL", "https://worker.invalid/invitation");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
it("only replaces the dedicated UAT deployment", () => {
  expect(nativeCutover()).toBe(true);
  for (const k of [
    "VERCEL_ENV",
    "VERCEL_PROJECT_ID",
    "APP_BASE_URL",
    "CLIENTOPS_NATIVE_CUTOVER",
    "CLIENTOPS_NATIVE_OPS",
  ])
    expect(nativeCutover({ ...process.env, [k]: "" })).toBe(false);
});
it("rejects late callbacks and context readers even with a valid old token", () => {
  let denied: unknown;
  try {
    assertWorkflowToken(
      new Request("https://example.org/api/workflows/draft-reply", {
        headers: { "x-workflow-token": "test-token" },
      }),
    );
  } catch (e) {
    denied = e;
  }
  expect(denied).toBeInstanceOf(Response);
  expect((denied as Response).status).toBe(410);
});
it("blocks pre-resolved dispatch credentials and leaves invitations for manual handoff", async () => {
  const network = vi.fn();
  vi.stubGlobal("fetch", network);
  const webhookUrl = "https://worker.invalid/new";
  expect(getN8nDispatchConfig(webhookUrl)).toBeNull();
  await expect(triggerN8n({ webhookUrl, workflowToken: "test-token" }, {})).rejects.toThrow();
  expect(
    await dispatchInvitationEmail({
      email: "test@example.invalid",
      inviteUrl: "https://example.invalid/invite",
      expiresAt: "2026-12-15",
      inviterName: "Ops",
    }),
  ).toMatchObject({ delivered: false });
  expect(network).not.toHaveBeenCalled();
});
