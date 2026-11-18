/**
 * Browser calls to the same-origin Neon Auth proxy (`src/routes/api/auth/$.ts`).
 *
 * The login forms used to go through `@neondatabase/auth-ui`, which shipped ~600 KB of
 * JavaScript (Neon/Better Auth clients, react-hook-form, vaul, QR codes, OTP inputs) to render
 * four small forms. Every call those forms made was a JSON POST to `/api/auth/<endpoint>`, so
 * they are made here directly. The proxy keeps doing the work that matters for safety: the
 * same-origin check, the @fimmick.com sign-up gate and pinning the password-reset `redirectTo`
 * to this origin.
 *
 * Error text follows what the kit showed: the Neon client normalised known Better Auth codes
 * to fixed messages and otherwise used the server's `message`, or `HTTP <status> <text>`.
 */

export const AUTH_API_BASE_PATH = "/api/auth";

export const AUTH_NETWORK_ERROR = "We could not reach the sign-in service. Please try again.";

/** The Neon client's normalised message for each Better Auth code it recognises. */
const NEON_AUTH_ERROR_MESSAGES: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "Invalid email or password",
  INVALID_PASSWORD: "Invalid email or password",
  INVALID_EMAIL: "Invalid email address format",
  USER_NOT_FOUND: "User not found",
  USER_EMAIL_NOT_FOUND: "User not found",
  INVALID_TOKEN: "Invalid or expired session token",
  SESSION_EXPIRED: "Session has expired",
  FAILED_TO_GET_SESSION: "No active session found",
  USER_ALREADY_EXISTS: "User already exists",
  EMAIL_NOT_VERIFIED: "Email verification required",
  PASSWORD_TOO_SHORT: "Password does not meet security requirements",
  PASSWORD_TOO_LONG: "Password does not meet security requirements",
  USER_ALREADY_HAS_PASSWORD: "Invalid request parameters",
  FAILED_TO_UNLINK_LAST_ACCOUNT: "Invalid request parameters",
  SOCIAL_ACCOUNT_ALREADY_LINKED: "Invalid request parameters",
  CREDENTIAL_ACCOUNT_NOT_FOUND: "Identity not found",
  ACCOUNT_NOT_FOUND: "Identity not found",
  PROVIDER_NOT_FOUND: "OAuth provider not supported",
  ID_TOKEN_NOT_SUPPORTED: "Feature not available",
  EMAIL_CAN_NOT_BE_UPDATED: "Feature not available",
  FAILED_TO_CREATE_USER: "Internal server error",
  FAILED_TO_CREATE_SESSION: "Internal server error",
  FAILED_TO_UPDATE_USER: "Internal server error",
};

export class AuthRequestError extends Error {
  readonly status: number | null;
  readonly code: string | null;

  constructor(message: string, status: number | null, code: string | null) {
    super(message);
    this.name = "AuthRequestError";
    this.status = status;
    this.code = code;
  }
}

function readString(value: unknown) {
  return typeof value === "string" && value.trim() ? value : null;
}

export function authErrorMessage(status: number, statusText: string, body: unknown) {
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const code = readString(record.code);
  if (code && NEON_AUTH_ERROR_MESSAGES[code]) return NEON_AUTH_ERROR_MESSAGES[code];
  return readString(record.message) ?? `HTTP ${status} ${statusText}`.trim();
}

/**
 * POSTs JSON to `/api/auth/<endpoint>` and returns the parsed body, or throws an
 * {@link AuthRequestError} carrying the message the form should show.
 */
export async function postAuthRequest<T = Record<string, unknown>>(
  endpoint: string,
  body: Record<string, unknown>,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${AUTH_API_BASE_PATH}/${endpoint}`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new AuthRequestError(AUTH_NETWORK_ERROR, null, null);
  }

  const payload: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  if (!response.ok) {
    const record = payload && typeof payload === "object" ? (payload as { code?: unknown }) : {};
    throw new AuthRequestError(
      authErrorMessage(response.status, response.statusText, payload),
      response.status,
      readString(record.code),
    );
  }
  return (payload ?? {}) as T;
}

export function authErrorText(error: unknown) {
  if (error instanceof AuthRequestError) return error.message;
  return "Request failed";
}
