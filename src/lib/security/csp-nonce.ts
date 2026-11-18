import { createIsomorphicFn } from "@tanstack/react-start";
import { setResponseHeader } from "@tanstack/react-start/server";
import { buildContentSecurityPolicy, createCspNonce } from "./content-security-policy";

/**
 * One nonce per server render, sent as the document's CSP and handed to the router so every
 * inline script it emits carries it. The browser never needs the value: a nonce only gates
 * scripts in the server-rendered HTML, and client navigation loads same-origin modules.
 */
export const getCspNonce = createIsomorphicFn()
  .server(() => {
    const nonce = createCspNonce();
    setResponseHeader("Content-Security-Policy", buildContentSecurityPolicy(nonce));
    return nonce;
  })
  .client((): string | undefined => undefined);
