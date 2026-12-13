import { it, vi, expect, afterEach } from "vitest";
import { forwardOAuthPageAction } from "../oauth-pages.server";
import {
  callbackProvider,
  CALLBACK_RESOURCE,
  resolveCallbackOAuth,
} from "../callback-oauth.server";
const mocks = vi.hoisted(() => ({ verify: vi.fn(), consent: vi.fn(), profile: vi.fn() }));
vi.mock("../oauth-verifier.server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createOAuthAccessTokenVerifier: () => ({ verify: mocks.verify }),
}));
vi.mock("@/server/db/neon.server", () => ({ queryOne: mocks.consent }));
vi.mock("@/server/repositories/profiles", () => ({ getProfileById: mocks.profile }));
vi.mock("@/server/auth/authorization.server", () => ({
  loadAuthorizationForProfile: async () => ({ actor: { profileId: "person" } }),
}));
const client = "new-grant";
function enable() {
  vi.stubEnv("CLIENTOPS_CALLBACK_ISSUER_PIN", "https://uat.neon.tech/clientops_uat/auth");
  vi.stubEnv("CLIENTOPS_CALLBACK_BRANCH_PIN", "br-uat-test");
  vi.stubEnv("CLIENTOPS_CALLBACK_ENDPOINT_PIN", "ep-uat-test");
  vi.stubEnv("CLIENTOPS_CALLBACK_CONNECT", "true");
  for (const key of [
    "CALLBACK_CARD",
    "MCP_OAUTH",
    "CALLBACK_PREVIEW",
    "NATIVE_CUTOVER",
    "NATIVE_OPS",
    "CAMPAIGN_PILOT",
    "CALLBACK_SAVES",
    "CALLBACK_CLICK_VERIFIED",
  ])
    vi.stubEnv("CLIENTOPS_" + key, "true");
  vi.stubEnv("CLIENTOPS_CALLBACK_WRITE_CLIENT", client);
  vi.stubEnv("CLIENTOPS_CALLBACK_PILOT_OWNER", "person");
  vi.stubEnv("CLIENTOPS_CALLBACK_REHEARSAL_CLIENT", "ab".repeat(32));
  vi.stubEnv("APP_BASE_URL", "https://clientops-uat-20260930.vercel.app");
  vi.stubEnv("NEON_AUTH_URL", "https://uat.neon.tech/clientops_uat/auth");
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("VERCEL_PROJECT_ID", "prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ");
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});
it("binds the callback audience to one consent and refuses a changed consent or read client", async () => {
  enable();
  expect(callbackProvider()?.resource).toEqual(CALLBACK_RESOURCE);
  const claims = { profileId: "person", clientId: client, expiresAt: Date.now() / 1000 + 1000 };
  mocks.verify.mockResolvedValue(claims);
  mocks.profile.mockResolvedValue({ id: "person", role: "sales", status: "active" });
  mocks.consent.mockResolvedValue(null);
  expect(await resolveCallbackOAuth("token")).toBeNull();
  mocks.consent.mockResolvedValue({ binding: "test1", pinned: true });
  const access = await resolveCallbackOAuth("token");
  expect(access?.callbackGrant?.clientId).toBe(client);
  expect(await access?.callbackGrant?.check({ query: vi.fn() })).toBe(true);
  mocks.consent.mockResolvedValue({ binding: "test2", pinned: true });
  expect(await access?.callbackGrant?.check({ query: vi.fn() })).toBe(false);
  mocks.verify.mockResolvedValue({ ...claims, clientId: "existing-reader" });
  expect(await resolveCallbackOAuth("token")).toBeNull();
  vi.stubEnv("CLIENTOPS_CALLBACK_CLICK_VERIFIED", "false");
  expect(callbackProvider()?.resource).toBe(CALLBACK_RESOURCE);
  vi.stubEnv("CLIENTOPS_CALLBACK_CONNECT", "false");
  expect(callbackProvider()).toBeNull();
});
it("refuses mismatched or ambiguous consent prompts for the callback audience", async () => {
  enable();
  const fetch = vi.fn(
    async () => new Response(JSON.stringify({ url: "https://app.example.test/return" })),
  );
  const allow = (query: string) =>
    forwardOAuthPageAction("consent", {
      cookie: null,
      body: { accept: true, oauth_query: query },
      fetch,
    });
  for (const query of [
    "client_id=new-grant",
    "client_id=read&resource=" + CALLBACK_RESOURCE,
    "client_id=new-grant&resource=" + CALLBACK_RESOURCE + "&resource=another",
  ]) {
    await expect(allow(query)).rejects.toThrow();
  }
  expect(fetch).not.toHaveBeenCalled();
  await allow("client_id=new-grant&resource=" + CALLBACK_RESOURCE);
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("rejects an issuer or database from another branch even with copied consent", async () => {
  enable();
  vi.stubEnv("NEON_AUTH_URL", "https://other.neon.tech/clientops_uat/auth");
  expect.soft(callbackProvider()).toBeNull();
  vi.stubEnv("NEON_AUTH_URL", "https://uat.neon.tech/clientops_uat/auth");
  mocks.verify.mockResolvedValue({
    profileId: "person",
    clientId: client,
    expiresAt: Date.now() / 1000 + 1000,
  });
  mocks.consent.mockResolvedValue({ binding: "copied", pinned: false });
  mocks.profile.mockResolvedValue({ id: "person", role: "sales", status: "active" });
  expect(await resolveCallbackOAuth("token")).toBeNull();
});
