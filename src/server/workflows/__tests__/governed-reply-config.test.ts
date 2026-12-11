import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getGovernedReplyDispatchConfig,
  isGovernedReplyEnabled,
} from "../governed-reply-config.server";

describe("governed reply sandbox configuration", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("requires explicit opt-in and a development, test or preview environment", () => {
    const on = { CLIENTOPS_GOVERNED_REPLY_SANDBOX: "true" };
    expect(isGovernedReplyEnabled({ NODE_ENV: "test" })).toBe(false);
    expect(isGovernedReplyEnabled(on)).toBe(false);
    expect(isGovernedReplyEnabled({ ...on, NODE_ENV: "production" })).toBe(false);
    expect(isGovernedReplyEnabled({ ...on, NODE_ENV: "test", VERCEL_ENV: "production" })).toBe(
      false,
    );
    expect(isGovernedReplyEnabled({ ...on, NODE_ENV: "production", VERCEL_ENV: "preview" })).toBe(
      true,
    );
    expect(isGovernedReplyEnabled({ ...on, NODE_ENV: "development" })).toBe(true);
  });

  it("reads the dedicated worker URL and rejects credentials, query parameters and external HTTP", () => {
    vi.stubEnv("CLIENTOPS_GOVERNED_REPLY_SANDBOX", "true");
    vi.stubEnv("VERCEL_ENV", "development");
    vi.stubEnv("N8N_WORKFLOW_TOKEN", "synthetic-workflow-token");
    vi.stubEnv("N8N_DRAFT_REPLY_WEBHOOK_URL", "https://other.example.test/webhook");
    for (const value of [
      "",
      "bad URL",
      "https://operator@example.test/",
      "https://example.test/?key=synthetic",
      "https://example.test/#part",
      "http://example.test/",
    ]) {
      vi.stubEnv("N8N_SANDBOX_DRAFT_REPLY_WEBHOOK_URL", value);
      expect(getGovernedReplyDispatchConfig()).toBeNull();
    }
    for (const value of ["https://sandbox.example.test/webhook", "http://127.0.0.1:9000/webhook"]) {
      vi.stubEnv("N8N_SANDBOX_DRAFT_REPLY_WEBHOOK_URL", value);
      expect(getGovernedReplyDispatchConfig()?.webhookUrl).toBe(value);
    }
    vi.stubEnv("N8N_WORKFLOW_TOKEN", "");
    expect(getGovernedReplyDispatchConfig()).toBeNull();
  });
});
