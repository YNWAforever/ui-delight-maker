/**
 * The document Content-Security-Policy. Every script the app runs is either a same-origin bundle
 * or an inline script TanStack Router stamps with the per-request nonce (hydration data, the
 * theme bootstrap via ScriptOnce), so `script-src` needs neither 'unsafe-inline' nor 'unsafe-eval'.
 *
 * Styles keep 'unsafe-inline': Radix positions popovers through inline `style` attributes and
 * Sonner injects its own stylesheet. Auth, server functions and MCP are all same-origin, so
 * `connect-src 'self'` holds.
 */
export function buildContentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
}

/** 128 bits from the platform CSPRNG, base64-encoded as CSP nonces expect. */
export function createCspNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
