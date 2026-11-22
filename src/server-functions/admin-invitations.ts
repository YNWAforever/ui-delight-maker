import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { AdminError } from "@/lib/admin/errors";
import { toSafeErrorMessage } from "@/lib/errors";
import { invitationInputSchema } from "@/lib/admin/schemas";
import type { UserRole } from "@/lib/admin/types";
import { requireNeonAuthIdentity } from "@/lib/auth/neon-auth.server";
import { requireCapability } from "@/server/auth/authorization.server";
import {
  acceptInvitation,
  createInvitation,
  getInvitationById,
  getPendingInvitationByEmail,
  getInvitationPreview as getInvitationPreviewFromRepository,
  getInvitationLandingState as getInvitationLandingStateFromRepository,
  PendingInvitationError,
  resendInvitation,
  revokeInvitation,
  type UserInvitation,
} from "@/server/repositories/admin-invitations";

const inviteBatchSchema = z.object({
  invitations: z.array(invitationInputSchema).min(1).max(100),
});
const tokenSchema = z.object({ token: z.string().trim().min(16).max(512) });
const invitationIdSchema = z.object({ invitationId: z.string().trim().min(1) });

const MANAGER_INVITABLE_ROLES = new Set<UserRole>([
  "sales",
  "client_success",
  "accounting",
  "read_only",
]);

function inviteBaseUrl() {
  const preview = process.env.VERCEL_ENV === "preview" ? process.env.VERCEL_URL?.trim() : undefined;
  const explicit = process.env.APP_BASE_URL?.trim();
  const production =
    process.env.VERCEL_ENV === "preview"
      ? undefined
      : process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  const vercelUrl = preview || (!explicit && production);
  const base = vercelUrl
    ? `https://${vercelUrl.replace(/^https?:\/\//, "")}`
    : explicit || (process.env.VERCEL_ENV ? "" : "http://localhost:5173");
  try {
    const url = new URL(base);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) {
      return url.origin;
    }
  } catch {
    // An invalid origin should fail before an invitation is stored.
  }
  throw new AdminError("VALIDATION_FAILED", "The invitation link address is unavailable.");
}

function assertCanAssignRole(actorRole: UserRole, intendedRole: UserRole) {
  if (intendedRole === "super_admin" && actorRole !== "super_admin") {
    throw new AdminError("FORBIDDEN", "Only a Super Admin may invite another Super Admin");
  }
  if (actorRole === "manager" && !MANAGER_INVITABLE_ROLES.has(intendedRole)) {
    throw new AdminError("FORBIDDEN", "Managers may invite operational roles only");
  }
}

type InvitationAuthorizationFields = Pick<
  UserInvitation,
  "intended_role" | "primary_department_id" | "manager_profile_id" | "initial_team_ids"
>;

function authorizationTargets(invitation: InvitationAuthorizationFields) {
  const baseTarget = {
    role: invitation.intended_role,
    departmentId: invitation.primary_department_id ?? undefined,
    ownerProfileId: invitation.manager_profile_id ?? undefined,
  };
  if (invitation.initial_team_ids.length === 0) {
    return [baseTarget];
  }
  return invitation.initial_team_ids.map((teamId) => ({ ...baseTarget, teamId }));
}

async function requireInvitationTargets(invitation: InvitationAuthorizationFields) {
  for (const target of authorizationTargets(invitation)) {
    await requireCapability("users.invite", target);
  }
}

function inviterName(session: Awaited<ReturnType<typeof requireCapability>>) {
  return session.profile.name ?? session.profile.email ?? "Fimmick ClientOps";
}

async function deliverInvitation(
  baseUrl: string,
  invitation: UserInvitation,
  rawToken: string,
  name: string,
) {
  const { id, email, expires_at } = invitation;
  const inviteUrl = new URL(`/invite/${encodeURIComponent(rawToken)}`, baseUrl).href;
  const { dispatchInvitationEmail } = await import("@/server/admin/invitation-email.server");
  const delivery = await dispatchInvitationEmail({
    email,
    inviteUrl,
    expiresAt: expires_at,
    inviterName: name,
  });
  return { invitation: { id, email, expires_at }, inviteUrl, delivery };
}

type InviteResult =
  | Awaited<ReturnType<typeof deliverInvitation>>
  | {
      email: string;
      message: string;
      pendingInvitationId?: string;
    };

type InviterSession = Awaited<ReturnType<typeof requireCapability>>;

async function requireStoredInvitationScope(session: InviterSession, invitation: UserInvitation) {
  assertCanAssignRole(session.profile.role, invitation.intended_role);
  if (
    session.profile.role === "manager" &&
    !invitation.primary_department_id &&
    !invitation.manager_profile_id &&
    invitation.initial_team_ids.length === 0
  ) {
    throw new AdminError("OUTSIDE_SCOPE", "Invitation is outside your management scope");
  }
  await requireInvitationTargets(invitation);
}

async function recoverPendingInvitation(email: string, session: InviterSession) {
  try {
    const pending = await getPendingInvitationByEmail(email);
    if (!pending) return undefined;
    await requireStoredInvitationScope(session, pending);
    return pending.id;
  } catch {
    return undefined;
  }
}

export const inviteUsers = createServerFn({ method: "POST" })
  .validator((data: unknown) => inviteBatchSchema.parse(data))
  .handler(async ({ data }) => {
    const session = await requireCapability("users.invite");
    const baseUrl = inviteBaseUrl();
    const requests = data.invitations.map((input) => {
      assertCanAssignRole(session.profile.role, input.role);
      return {
        email: input.email.trim().toLowerCase(),
        intendedRole: input.role,
        primaryDepartmentId: input.primaryDepartmentId ?? null,
        managerProfileId:
          input.managerProfileId ??
          (session.profile.role === "manager" ? session.profile.id : null),
        initialTeamIds: input.initialTeamIds,
      };
    });
    if (session.profile.role === "manager") {
      for (const request of requests) {
        await requireInvitationTargets({
          intended_role: request.intendedRole,
          primary_department_id: request.primaryDepartmentId,
          manager_profile_id: request.managerProfileId,
          initial_team_ids: request.initialTeamIds,
        });
      }
    }

    const results: InviteResult[] = [];
    for (const request of requests) {
      try {
        const created = await createInvitation(request, session.profile.id);
        results.push(
          await deliverInvitation(
            baseUrl,
            created.invitation,
            created.rawToken,
            inviterName(session),
          ),
        );
      } catch (error) {
        const pendingInvitationId =
          error instanceof PendingInvitationError
            ? await recoverPendingInvitation(request.email, session)
            : undefined;
        results.push({
          email: request.email,
          message: toSafeErrorMessage(error),
          pendingInvitationId,
        });
      }
    }
    return results;
  });

export const getInvitationPreview = createServerFn({ method: "GET" })
  .validator((data: unknown) => tokenSchema.parse(data))
  .handler(async ({ data }) => getInvitationPreviewFromRepository(data.token));

/** The token is a bearer secret; only a matching token reveals a pending invitation preview. */
export const getInvitationLandingState = createServerFn({ method: "GET" })
  .validator((data: unknown) => tokenSchema.parse(data))
  .handler(async ({ data }) => getInvitationLandingStateFromRepository(data.token));

export const acceptUserInvitation = createServerFn({ method: "POST" })
  .validator((data: unknown) => tokenSchema.parse(data))
  .handler(async ({ data }) => {
    const identity = await requireNeonAuthIdentity();
    return acceptInvitation(data.token, {
      id: identity.user.id,
      email: identity.user.email,
      emailVerified: identity.user.emailVerified === true,
      name: identity.user.name,
      ...(identity.user.image ? { image: identity.user.image } : {}),
    });
  });

async function authorizeStoredInvitation(invitationId: string) {
  const session = await requireCapability("users.invite");
  const invitation = await getInvitationById(invitationId);
  if (!invitation) {
    throw new AdminError("CONFLICT", "Invitation not found");
  }

  await requireStoredInvitationScope(session, invitation);
  return session;
}

export const resendUserInvitation = createServerFn({ method: "POST" })
  .validator((data: unknown) => invitationIdSchema.parse(data))
  .handler(async ({ data }) => {
    const session = await authorizeStoredInvitation(data.invitationId);
    const baseUrl = inviteBaseUrl();
    const resent = await resendInvitation(data.invitationId, session.profile.id);
    return deliverInvitation(baseUrl, resent.invitation, resent.rawToken, inviterName(session));
  });

export const revokeUserInvitation = createServerFn({ method: "POST" })
  .validator((data: unknown) => invitationIdSchema.parse(data))
  .handler(async ({ data }) => {
    const session = await authorizeStoredInvitation(data.invitationId);
    const { id, status } = await revokeInvitation(data.invitationId, session.profile.id);
    return { id, status };
  });
