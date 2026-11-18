import { AdminError } from "@/lib/admin/errors";
import { isPostgresError } from "@/server/db/postgres-error";
import { OperationError } from "./errors";

/**
 * Driver errors quote SQL, constraint and column names, and the submitted values. The UI already
 * hides them (src/lib/errors.ts), but the server-function response body still carried the raw
 * text to anyone reading the network tab. Replace them before serialization; the code and
 * constraint name stay in the server log for diagnosis.
 */
export function toClientSafeError(error: unknown): unknown {
  if (!isPostgresError(error)) return error;
  const constraint = (error as { constraint?: unknown }).constraint;
  console.error("[server-fn] database error", {
    code: error.code,
    constraint: typeof constraint === "string" ? constraint : undefined,
  });
  switch (error.code) {
    case "23505":
      return new OperationError("CONFLICT", "That record already exists.");
    case "23503":
      return new OperationError(
        "CONFLICT",
        "A linked record was changed or removed. Refresh and try again.",
      );
    case "22P02":
    case "22001":
    case "22003":
    case "22007":
    case "22008":
    case "23502":
    case "23514":
      return new OperationError("INVALID_INPUT", "Some of the submitted values are not valid.");
    default:
      return new Error("Something went wrong. Please try again.");
  }
}

/** Only server-thrown domain errors determine HTTP status; never request data/context. */
export function serverFunctionErrorStatus(error: unknown): number | null {
  if (error instanceof AdminError) {
    if (error.code === "UNAUTHENTICATED") return 401;
    if (error.code === "FORBIDDEN" || error.code === "OUTSIDE_SCOPE") return 403;
    if (error.code === "VALIDATION_FAILED") return 400;
    return 409;
  }
  if (error instanceof OperationError) {
    if (error.code === "FORBIDDEN") return 403;
    if (error.code === "INVALID_INPUT") return 400;
    if (error.code === "NOT_FOUND") return 404;
    return 409;
  }
  // Framework redirects/not-found and unrelated failures retain their existing handling.
  return null;
}

/** TanStack catches handler errors into next().error before serialization. */
export async function withServerFunctionErrorStatus<T>(
  next: () => Promise<T>,
  setStatus: (status: number) => void,
): Promise<T> {
  try {
    const result = await next();
    if (result === null || typeof result !== "object" || !("error" in result)) return result;
    const error = toClientSafeError(result.error);
    if (error !== result.error) (result as { error: unknown }).error = error;
    const status = serverFunctionErrorStatus(error);
    if (status !== null) setStatus(status);
    return result;
  } catch (thrown) {
    const error = toClientSafeError(thrown);
    const status = serverFunctionErrorStatus(error);
    if (status !== null) setStatus(status);
    throw error;
  }
}
