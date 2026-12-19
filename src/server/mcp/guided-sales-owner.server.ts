import type { AppSession } from "@/lib/auth/neon-auth.server";

/** Native and OAuth readers use the same identity boundary as the guided
 * browser routes. Only the routes additionally require a cookie session. */
export function isGuidedSalesOwner(session: AppSession, owner: string) {
  return (
    session.user?.id === owner &&
    session.profile.id === owner &&
    session.profile.role === "sales" &&
    session.profile.status === "active"
  );
}
