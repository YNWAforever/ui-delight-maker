import { effectiveCapabilities } from "@/lib/admin/capabilities";
import { AdminError } from "@/lib/admin/errors";
import { evaluateAuthorization } from "@/lib/admin/policy";
import type {
  ActorAccessContext,
  AuthorizationDecision,
  AuthorizationTarget,
  Capability,
  PermissionOverride,
} from "@/lib/admin/types";
import { requireNeonAuthSession, type AppSession } from "@/lib/auth/neon-auth.server";
import type { Profile } from "@/lib/types";
import { resolveOwnerProfileId, resolveOwnerProfileIds } from "@/server/auth/resource-ownership";
import { query, type Queryable } from "@/server/db/neon.server";

type IdRow = { id: string };

type PermissionOverrideRow = {
  profile_id: string;
  capability: Capability;
  effect: "allow" | "deny";
  department_id: string | null;
  team_id: string | null;
  resource_type: string | null;
  resource_id: string | null;
  expires_at: string | null;
  revoked_at: string | null;
};

export type CapabilityCheck = {
  capability: Capability;
  target?: AuthorizationTarget;
};

export type RequestAuthorization = {
  session: AppSession;
  actor: ActorAccessContext;
  overrides: PermissionOverride[];
  now: Date;
};

function sessionForProfile(profile: Profile): AppSession {
  // Token-authenticated MCP requests carry no Neon Auth cookie session. The profile is the id
  // every authorization read uses; `user.id` only has to identify the claimed identity, and the
  // MCP read path never dereferences an upstream auth user.
  return { user: { id: profile.id }, session: {}, profile };
}

/**
 * Authorization context for a caller authenticated by something other than the session cookie.
 *
 * The MCP endpoint resolves a bearer token to a profile and must evaluate the exact same
 * actor/capability/row-scope policy as the cookie path. That path arrives through
 * `loadRequestAuthorization`; both share this body so the two entry points cannot disagree
 * about what a profile is allowed to see.
 */
export async function loadAuthorizationForProfile(
  profile: Profile,
  db?: Queryable,
): Promise<RequestAuthorization> {
  return buildAuthorization(sessionForProfile(profile), db);
}

async function buildAuthorization(
  session: AppSession,
  db?: Queryable,
): Promise<RequestAuthorization> {
  const actorId = session.profile.id;
  const reads = [
    () =>
      query<IdRow>(
        `
        select id
        from departments
        where status = 'active'
          and (head_profile_id = $1 or deputy_profile_id = $1)
      `,
        [actorId],
        db,
      ),
    () =>
      query<IdRow>(
        `
        select id
        from teams
        where status = 'active'
          and (lead_profile_id = $1 or deputy_profile_id = $1)
      `,
        [actorId],
        db,
      ),
    () =>
      query<IdRow>(
        `
        select id
        from profiles
        where manager_profile_id = $1
      `,
        [actorId],
        db,
      ),
    () =>
      query<PermissionOverrideRow>(
        `
        select
          profile_id, capability, effect, department_id, team_id,
          resource_type, resource_id, expires_at, revoked_at
        from permission_overrides
        where profile_id = $1
          and revoked_at is null
          and (expires_at is null or expires_at > now())
      `,
        [actorId],
        db,
      ),
  ] as const;
  const [departments, teams, reports, overrideRows] = db
    ? ([await reads[0](), await reads[1](), await reads[2](), await reads[3]()] as const)
    : await Promise.all([reads[0](), reads[1](), reads[2](), reads[3]()] as const);

  return authorizationFromRows(session, departments, teams, reports, overrideRows);
}

// A single snapshot read for a group of actors. Use the same mapping and policy
// as session authorization, including reporting lines and scoped overrides.
export async function loadProfileAuthorizations(db: Queryable, ids: readonly string[]) {
  const result = new Map<string, RequestAuthorization>();
  if (!ids.length) return result;
  const rows = await query<{
    profile: Profile;
    departments: IdRow[];
    teams: IdRow[];
    reports: IdRow[];
    overrides: PermissionOverrideRow[];
  }>(
    `select to_jsonb(p) profile,
    coalesce((select jsonb_agg(jsonb_build_object('id',d.id)) from departments d
      where d.status='active' and (d.head_profile_id=p.id or d.deputy_profile_id=p.id)), '[]') departments,
    coalesce((select jsonb_agg(jsonb_build_object('id',t.id)) from teams t
      where t.status='active' and (t.lead_profile_id=p.id or t.deputy_profile_id=p.id)), '[]') teams,
    coalesce((select jsonb_agg(jsonb_build_object('id',r.id)) from profiles r where r.manager_profile_id=p.id), '[]') reports,
    coalesce((select jsonb_agg(to_jsonb(o)) from (
      select profile_id, capability, effect, department_id, team_id, resource_type, resource_id, expires_at, revoked_at
      from permission_overrides where profile_id=p.id and revoked_at is null and (expires_at is null or expires_at>now())
    ) o), '[]') overrides
    from profiles p where p.id=any($1::text[])`,
    [[...new Set(ids)]],
    db,
  );
  for (const row of rows)
    result.set(
      row.profile.id,
      authorizationFromRows(
        sessionForProfile(row.profile),
        row.departments,
        row.teams,
        row.reports,
        row.overrides,
      ),
    );
  return result;
}

function authorizationFromRows(
  session: AppSession,
  departments: IdRow[],
  teams: IdRow[],
  reports: IdRow[],
  overrideRows: PermissionOverrideRow[],
): RequestAuthorization {
  const actorId = session.profile.id;
  return {
    session,
    now: new Date(),
    actor: {
      profileId: actorId,
      role: session.profile.role,
      status: session.profile.status,
      departmentId: session.profile.primary_department_id,
      managedDepartmentIds: departments.map(({ id }) => id),
      managedTeamIds: teams.map(({ id }) => id),
      directReportIds: reports.map(({ id }) => id),
    },
    overrides: overrideRows.map((override) => ({
      profileId: override.profile_id,
      capability: override.capability,
      effect: override.effect,
      departmentId: override.department_id,
      teamId: override.team_id,
      resourceType: override.resource_type,
      resourceId: override.resource_id,
      expiresAt: override.expires_at,
      revokedAt: override.revoked_at,
    })),
  };
}

export async function loadRequestAuthorization(
  existingSession?: AppSession,
): Promise<RequestAuthorization> {
  const session = existingSession ?? (await requireNeonAuthSession());
  return buildAuthorization(session);
}

function decisionError(decision: AuthorizationDecision) {
  if (!decision.allowed && decision.reason === "outside_scope") {
    return new AdminError("OUTSIDE_SCOPE", "Target is outside your management scope");
  }
  return new AdminError("FORBIDDEN", "You do not have this capability");
}

/**
 * Widens a target with its owning profile so the policy can answer manager-scope questions.
 *
 * Neon repositories own the batched ownership queries; this module evaluates policy.
 */
async function resolveAuthorizationTarget(
  target: AuthorizationTarget,
): Promise<AuthorizationTarget> {
  if (!target.resourceType || !target.resourceId) return target;
  const ownerProfileId = await resolveOwnerProfileId(target.resourceType, target.resourceId);
  return ownerProfileId ? { ...target, ownerProfileId } : target;
}

function evaluate(
  context: RequestAuthorization,
  capability: Capability,
  target: AuthorizationTarget,
) {
  return evaluateAuthorization({
    actor: context.actor,
    capability,
    target,
    overrides: context.overrides,
    now: context.now,
  });
}

export async function checkWithContext(
  context: RequestAuthorization,
  checks: readonly CapabilityCheck[],
): Promise<readonly AuthorizationDecision[]> {
  const resolvedTargets = await Promise.all(
    checks.map(({ target = {} }) => resolveAuthorizationTarget(target)),
  );
  return checks.map(({ capability }, index) =>
    evaluate(context, capability, resolvedTargets[index]),
  );
}

const loadAuthorizationContext = loadRequestAuthorization;
export async function requireCapabilityChecks(
  checks: readonly CapabilityCheck[],
): Promise<AppSession> {
  const context = await loadAuthorizationContext();
  const resolvedTargets = await Promise.all(
    checks.map(({ target = {} }) => resolveAuthorizationTarget(target)),
  );

  checks.forEach(({ capability }, index) => {
    const decision = evaluate(context, capability, resolvedTargets[index]);
    if (!decision.allowed) throw decisionError(decision);
  });

  return context.session;
}

/**
 * The same evaluation `requireCapabilityChecks` performs, returned instead of thrown.
 *
 * Some reads are allowed to degrade: a quote the actor may see can carry a lead they may
 * not, and the honest answer is a quote without a lead block, not a failed request. This
 * runs one context load and the same target resolution, so it cannot disagree with the
 * throwing path about what is permitted. Callers that need to explain a degradation get
 * the full decision, including the `reason` `decisionError` uses to distinguish
 * `outside_scope` from `role_denied`.
 */
export async function evaluateCapabilityChecks(
  checks: readonly CapabilityCheck[],
): Promise<readonly AuthorizationDecision[]> {
  const context = await loadAuthorizationContext();
  const resolvedTargets = await Promise.all(
    checks.map(({ target = {} }) => resolveAuthorizationTarget(target)),
  );

  return checks.map(({ capability }, index) =>
    evaluate(context, capability, resolvedTargets[index]),
  );
}

/**
 * The actor's target-independent capability set, for the app shell.
 *
 * See `src/lib/admin/capabilities.ts` for what this set does and does not answer.
 */
export function effectiveCapabilitiesWithContext(
  context: RequestAuthorization,
): readonly Capability[] {
  return effectiveCapabilities(context.actor, context.overrides);
}
export async function resolveEffectiveCapabilities(): Promise<readonly Capability[]> {
  const context = await loadAuthorizationContext();
  return effectiveCapabilitiesWithContext(context);
}

/** Evaluate a target whose current owner was already read under the command's row lock. */
export function requireResolvedCapability(
  context: RequestAuthorization,
  capability: Capability,
  target: AuthorizationTarget,
): void {
  const decision = evaluate(context, capability, target);
  if (!decision.allowed) throw decisionError(decision);
}

export async function requireCapability(
  capability: Capability,
  target: AuthorizationTarget = {},
  request?: RequestAuthorization,
): Promise<AppSession> {
  const context = request ?? (await loadAuthorizationContext());
  const resolvedTarget = await resolveAuthorizationTarget(target);
  requireResolvedCapability(context, capability, resolvedTarget);
  return context.session;
}

export async function requireCapabilitySet(
  required: readonly Capability[],
  options: {
    optional?: readonly Capability[];
    target?: AuthorizationTarget;
    context?: RequestAuthorization;
  } = {},
): Promise<Partial<Record<Capability, boolean>>> {
  const context = options.context ?? (await loadAuthorizationContext());
  const resolvedTarget = await resolveAuthorizationTarget(options.target ?? {});
  const access: Partial<Record<Capability, boolean>> = {};

  for (const capability of required) {
    const decision = evaluate(context, capability, resolvedTarget);
    if (!decision.allowed) throw decisionError(decision);
    access[capability] = true;
  }

  for (const capability of options.optional ?? []) {
    access[capability] = evaluate(context, capability, resolvedTarget).allowed;
  }

  return access;
}
/**
 * Decides a page of rows of one resource type against a context already loaded.
 *
 * `allow` costs one ownership query per call — per distinct resource type, not per row — and
 * no context load at all, because the context is captured when the authorizer is built.
 */
export type RowAuthorizer = {
  /** Optional request-local ownership facts for read hints, never a permission verdict. */
  owners?(resourceType: string, ids: readonly string[]): Promise<Map<string, string | null>>;
  allow(
    capability: Capability,
    resourceType: string,
    ids: readonly string[],
  ): Promise<Map<string, boolean>>;
};

/**
 * Capability-level access and a row-level authorizer, from **one** context load.
 *
 * The two come together deliberately. Callers that need per-row decisions already call
 * `requireCapabilitySet` for the page-level gate, so a standalone authorizer would load a
 * second context — eight queries before a row is read, on routes budgeted at four. Returning
 * both from one call makes the single load structural rather than something each caller has
 * to remember.
 *
 * `access` behaves exactly as `requireCapabilitySet`'s return does: required capabilities
 * throw on denial, optional ones come back as booleans.
 */
export async function requirePageAuthorization(
  required: readonly Capability[],
  options: {
    optional?: readonly Capability[];
    context?: RequestAuthorization;
    cacheRowOwners?: boolean;
  } = {},
): Promise<{ access: Partial<Record<Capability, boolean>>; rows: RowAuthorizer }> {
  const context = options.context ?? (await loadAuthorizationContext());
  const access: Partial<Record<Capability, boolean>> = {};

  for (const capability of required) {
    const decision = evaluate(context, capability, {});
    if (!decision.allowed) throw decisionError(decision);
    access[capability] = true;
  }

  for (const capability of options.optional ?? []) {
    access[capability] = evaluate(context, capability, {}).allowed;
  }

  const ownerCache = new Map<string, Map<string, string | null>>();
  async function ownersFor(resourceType: string, ids: readonly string[]) {
    if (!options.cacheRowOwners) return resolveOwnerProfileIds(resourceType, ids);
    const cached = ownerCache.get(resourceType) ?? new Map<string, string | null>();
    const missing = [...new Set(ids)].filter((id) => !cached.has(id));
    if (missing.length) {
      const loaded = await resolveOwnerProfileIds(resourceType, missing);
      for (const id of missing) cached.set(id, loaded.get(id) ?? null);
      ownerCache.set(resourceType, cached);
    }
    return new Map(ids.map((id) => [id, cached.get(id) ?? null]));
  }
  const rows: RowAuthorizer = {
    ...(options.cacheRowOwners ? { owners: ownersFor } : {}),
    async allow(capability, resourceType, ids) {
      const decided = new Map<string, boolean>();
      if (ids.length === 0) return decided;

      const owners = await ownersFor(resourceType, ids);
      for (const id of ids) {
        const ownerProfileId = owners.get(id) ?? null;
        // Built exactly as resolveAuthorizationTarget does — the key is OMITTED when there is
        // no owner, not set to null. managerCanTarget reads its absence, and the equivalence
        // property depends on both paths producing the same shape.
        const target: AuthorizationTarget = ownerProfileId
          ? { resourceType, resourceId: id, ownerProfileId }
          : { resourceType, resourceId: id };
        decided.set(id, evaluate(context, capability, target).allowed);
      }
      return decided;
    },
  };

  return { access, rows };
}

export async function requireAnyCapability(
  capabilities: readonly Capability[],
  target: AuthorizationTarget = {},
  request?: RequestAuthorization,
): Promise<AppSession> {
  const context = request ?? (await loadAuthorizationContext());
  let outsideScopeDecision: AuthorizationDecision | null = null;

  const resolvedTarget = await resolveAuthorizationTarget(target);
  for (const capability of capabilities) {
    const decision = evaluate(context, capability, resolvedTarget);
    if (decision.allowed) return context.session;
    if (decision.reason === "outside_scope") outsideScopeDecision = decision;
  }

  throw decisionError(outsideScopeDecision ?? { allowed: false, reason: "role_denied" });
}
