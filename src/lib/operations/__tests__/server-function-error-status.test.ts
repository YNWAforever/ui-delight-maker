import { describe, expect, it, vi } from "vitest";
import { AdminError } from "@/lib/admin/errors";
import { OperationError } from "../errors";
import {
  serverFunctionErrorStatus,
  withServerFunctionErrorStatus,
} from "../server-function-error-status";

describe("domain HTTP errors before server-function serialization", () => {
  it.each([
    [new AdminError("UNAUTHENTICATED", "Sign in"), 401],
    [new AdminError("FORBIDDEN", "Denied"), 403],
    [new AdminError("OUTSIDE_SCOPE", "Scoped denial"), 403],
    [new AdminError("CONFLICT", "Policy changed"), 409],
    [new AdminError("VALIDATION_FAILED", "Invalid fields"), 400],
    [new OperationError("FORBIDDEN", "Denied"), 403],
    [new OperationError("INVALID_INPUT", "Invalid request"), 400],
    [new OperationError("NOT_FOUND", "Missing"), 404],
    [new OperationError("INVALID_STATE", "Terminal"), 409],
    [new OperationError("CONFLICT", "Version changed"), 409],
  ])(
    "maps resolved domain error to HTTP status while preserving the error envelope",
    async (error, status) => {
      const response = { error, context: {}, result: undefined };
      const setStatus = vi.fn();
      expect(await withServerFunctionErrorStatus(async () => response, setStatus)).toBe(response);
      expect(setStatus).toHaveBeenCalledExactlyOnceWith(status);
      expect(response.error).toBe(error);
    },
  );
  it("sets status for a thrown domain error and rethrows the same instance", async () => {
    const error = new AdminError("FORBIDDEN", "Denied"),
      setStatus = vi.fn();
    await expect(
      withServerFunctionErrorStatus(async () => {
        throw error;
      }, setStatus),
    ).rejects.toBe(error);
    expect(setStatus).toHaveBeenCalledExactlyOnceWith(403);
  });
  it("keeps successful results and never trusts a business result's code/error fields", async () => {
    const setStatus = vi.fn(),
      response = { error: undefined, result: { code: "FORBIDDEN", error: "business text" } };
    expect(await withServerFunctionErrorStatus(async () => response, setStatus)).toBe(response);
    expect(setStatus).not.toHaveBeenCalled();
    expect(serverFunctionErrorStatus({ code: "FORBIDDEN" })).toBeNull();
  });
  it("leaves framework redirects and unrelated exceptions unchanged", async () => {
    const setStatus = vi.fn();
    const redirect = { isRedirect: true, to: "/login/sign-in" };
    expect(
      await withServerFunctionErrorStatus(async () => ({ error: redirect }), setStatus),
    ).toEqual({ error: redirect });
    const error = new Error("unrelated failure");
    await expect(
      withServerFunctionErrorStatus(async () => {
        throw error;
      }, setStatus),
    ).rejects.toBe(error);
    expect(setStatus).not.toHaveBeenCalled();
  });
  it("has no shared response-status state between concurrent requests", async () => {
    const denied = vi.fn(),
      allowed = vi.fn();
    await Promise.all([
      withServerFunctionErrorStatus(
        async () => ({ error: new AdminError("FORBIDDEN", "Denied") }),
        denied,
      ),
      withServerFunctionErrorStatus(async () => ({ error: undefined, result: "allowed" }), allowed),
    ]);
    expect(denied).toHaveBeenCalledExactlyOnceWith(403);
    expect(allowed).not.toHaveBeenCalled();
  });
});

describe("database errors before server-function serialization", () => {
  const pgError = (code: string, message: string) =>
    Object.assign(new Error(message), { code, constraint: "leads_pkey" });

  it.each([
    ["23505", 409, "That record already exists."],
    ["23503", 409, "A linked record was changed or removed. Refresh and try again."],
    ["22P02", 400, "Some of the submitted values are not valid."],
    ["23502", 400, "Some of the submitted values are not valid."],
  ])("replaces SQLSTATE %s with a safe message and status", async (code, status, message) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const raw = pgError(code, 'duplicate key value violates unique constraint "leads_pkey"');
    const response = { error: raw as unknown, context: {} };
    const setStatus = vi.fn();
    await withServerFunctionErrorStatus(async () => response, setStatus);
    expect(response.error).toBeInstanceOf(OperationError);
    expect((response.error as Error).message).toBe(message);
    expect(setStatus).toHaveBeenCalledExactlyOnceWith(status);
  });

  it("never lets the driver text out, thrown or returned", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const raw = pgError("42703", 'column "secret_col" of relation "accounts" does not exist');
    const caught = await withServerFunctionErrorStatus(async () => {
      throw raw;
    }, vi.fn()).catch((error: unknown) => error);
    expect(caught).not.toBe(raw);
    expect((caught as Error).message).toBe("Something went wrong. Please try again.");
    expect(JSON.stringify({ message: (caught as Error).message })).not.toMatch(
      /secret_col|accounts/,
    );
  });
});
