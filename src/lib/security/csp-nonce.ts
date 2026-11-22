import { createIsomorphicFn } from "@tanstack/react-start";
import { setResponseHeader } from "@tanstack/react-start/server";
import { buildContentSecurityPolicy, createCspNonce } from "./content-security-policy";

/**
 * One nonce per server render, sent as the document's CSP and handed to the router so every
 * inline script it emits carries it. The browser never needs the value: a nonce only gates
 * scripts in the server-rendered HTML, and client navigation loads same-origin modules.
 */
export const getCspNonce = createIsomorphicFn()
  .server((): string | undefined => {
    const nonce = createCspNonce();
    try {
      setResponseHeader("Content-Security-Policy", buildContentSecurityPolicy(nonce));
    } catch {
      // No request in flight (a router built in a test or script): there is no HTML response to
      // protect, and a nonce no header announces would only make the router's scripts mismatch.
      return undefined;
    }
    return nonce;
  })
  .client((): string | undefined => undefined);
