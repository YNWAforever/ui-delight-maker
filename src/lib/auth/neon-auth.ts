import { createAuthClient } from "@neondatabase/neon-js/auth";
import { BetterAuthReactAdapter } from "@neondatabase/neon-js/auth/react/adapters";
import { getAuthClientBaseUrl } from "@/lib/auth/neon-auth-url";

function createBrowserAuthClient() {
  return createAuthClient(getAuthClientBaseUrl(), { adapter: BetterAuthReactAdapter() });
}

let client: ReturnType<typeof createBrowserAuthClient> | null = null;

export { getAuthClientBaseUrl };

export function getAuthClient() {
  return (client ??= createBrowserAuthClient());
}
