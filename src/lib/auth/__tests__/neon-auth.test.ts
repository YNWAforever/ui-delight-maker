import { afterEach, describe, expect, it, vi } from "vitest";

describe("Neon browser auth client config", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("uses the same-origin auth proxy in the browser", async () => {
    vi.stubGlobal("window", {
      location: { origin: "https://clientops.example.com" },
    });
    vi.resetModules();

    const { getAuthClientBaseUrl } = await import("@/lib/auth/neon-auth-url");

    expect(getAuthClientBaseUrl()).toBe("https://clientops.example.com/api/auth");
  });

  it("hands off Neon email verification while preserving the usual sign-in errors", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ code: "EMAIL_NOT_VERIFIED" }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ code: "INVALID_EMAIL_OR_PASSWORD" }, { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const { getAuthClient } = await import("@/lib/auth/neon-auth");
    const onVerification = vi.fn();
    const client = getAuthClient(onVerification);
    const credentials = {
      email: "staff@clientops.example",
      password: "test-only-credential",
      fetchOptions: { throw: true },
    };

    await expect(client.signIn.email(credentials)).rejects.toMatchObject({
      code: "email_not_confirmed",
    });
    await expect(client.signIn.email(credentials)).rejects.toMatchObject({
      code: "invalid_credentials",
    });
    expect(onVerification).toHaveBeenCalledExactlyOnceWith(credentials.email);
  });
});
