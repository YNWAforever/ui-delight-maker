import { AUTH_BASE_PATH } from "@/lib/auth/auth-routes";

/** Full page loads, as the Neon Auth UI kit did, so the next page reads a fresh session. */
export function navigateTo(href: string) {
  window.location.assign(href);
}

export function currentSearch() {
  return typeof window === "undefined" ? "" : window.location.search;
}

/**
 * The current query string minus the one-time password-reset `token`, which must not follow
 * the user back to the sign-in page once it has been spent.
 */
export function searchWithoutResetToken() {
  const params = new URLSearchParams(currentSearch());
  params.delete("token");
  const search = params.toString();
  return search ? `?${search}` : "";
}

export function authViewHref(view: string, search = currentSearch()) {
  return `${AUTH_BASE_PATH}/${view}${search}`;
}

/**
 * Where to go after a successful sign-in or sign-up: a `?redirectTo=` on this page wins over
 * the page's own target, as it did in the kit, but only when it stays on this origin.
 */
export function resolveRedirectTarget(fallback: string) {
  const requested = new URLSearchParams(currentSearch()).get("redirectTo");
  if (!requested) return fallback;
  try {
    const origin = window.location.origin;
    const resolved = new URL(requested, `${origin}/`);
    if (resolved.origin !== origin) return fallback;
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return fallback;
  }
}

export type AuthNotice = { variant: "success" | "error"; message: string };

const NOTICE_STORAGE_KEY = "clientops.auth.notice";

/**
 * A one-shot message that survives the full page load to the sign-in view ("Check your email
 * for the password reset link."). The kit raised a toast and then navigated, which unloaded
 * the toast before anyone could read it.
 */
export function storeAuthNotice(notice: AuthNotice) {
  try {
    window.sessionStorage.setItem(NOTICE_STORAGE_KEY, JSON.stringify(notice));
  } catch {
    // Storage can be unavailable (private mode, blocked site data); the notice is a nicety.
  }
}

export function consumeAuthNotice(): AuthNotice | null {
  try {
    const raw = window.sessionStorage.getItem(NOTICE_STORAGE_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(NOTICE_STORAGE_KEY);
    const parsed = JSON.parse(raw) as Partial<AuthNotice>;
    if (
      (parsed.variant === "success" || parsed.variant === "error") &&
      typeof parsed.message === "string"
    ) {
      return { variant: parsed.variant, message: parsed.message };
    }
  } catch {
    // Ignore unreadable storage; there is simply no notice to show.
  }
  return null;
}
