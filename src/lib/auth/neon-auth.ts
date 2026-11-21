import { createAuthClient } from "@neondatabase/neon-js/auth";
import { BetterAuthReactAdapter } from "@neondatabase/neon-js/auth/react/adapters";
import { getAuthClientBaseUrl } from "@/lib/auth/neon-auth-url";

type VerificationRequiredHandler = (email: string) => void;

function createWorkspaceAuthClient() {
  return createAuthClient(getAuthClientBaseUrl(), { adapter: BetterAuthReactAdapter() });
}

let client: ReturnType<typeof createWorkspaceAuthClient> | null = null;

export { getAuthClientBaseUrl };

export function getAuthClient(onEmailVerificationRequired?: VerificationRequiredHandler) {
  const instance = (client ??= createWorkspaceAuthClient());
  if (!onEmailVerificationRequired) return instance;

  const signInEmail = async (...args: Parameters<typeof instance.signIn.email>) => {
    try {
      return await instance.signIn.email(...args);
    } catch (error) {
      // Neon normalizes EMAIL_NOT_VERIFIED and throws before the fetch error hooks run.
      const email = args[0]?.email?.trim();
      if (
        email &&
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "email_not_confirmed"
      ) {
        onEmailVerificationRequired(email);
      }
      throw error;
    }
  };
  const signIn = new Proxy(instance.signIn, {
    get: (target, property, receiver) =>
      property === "email" ? signInEmail : Reflect.get(target, property, receiver),
  });
  return new Proxy(instance, {
    get: (target, property, receiver) =>
      property === "signIn" ? signIn : Reflect.get(target, property, receiver),
  });
}
