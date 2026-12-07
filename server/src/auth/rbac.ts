import { prisma } from '../db';
import { SCOPE_PRIORITY, SCOPE_RANK, type Scope } from '../constants';
import { forbidden } from '../lib/errors';
import { subtreeUserIds } from '../services/hierarchy.service';

export type AuthUser = {
  id: string;
  email: string;
  employeeCode: string;
  firstName: string;
  lastName: string;
  roleId: string;
  roleKey: string;
  roleName: string;
  portal: string;
  permissions: Set<string>;
  departmentId: string | null;
  managerId: string | null;
  teamIds: string[];
  timezone: string;
  status: string;
  mustChangePassword: boolean;
  hierarchyPath: string;
  hierarchyDepth: number;
  locationConsentAt: Date | null;
  locationConsentVersion: string | null;
  /** Set by the auth middleware for the life of the request. */
  sessionId?: string | null;
};

const AUTH_USER_CACHE_TTL_MS = 15_000;
const VISIBLE_IDS_CACHE_TTL_MS = 10_000;
const authUserCache = new Map<string, { user: AuthUser; expiresAt: number }>();
const authUserInFlight = new Map<string, Promise<AuthUser | null>>();
const visibleIdsCache = new Map<string, { ids: string[]; expiresAt: number }>();

export function invalidateAuthUserCache(userId?: string): void {
  visibleIdsCache.clear();
  if (userId) {
    authUserCache.delete(userId);
  } else {
    authUserCache.clear();
  }
}

export async function loadAuthUser(userId: string): Promise<AuthUser | null> {
  const now = Date.now();
  const cached = authUserCache.get(userId);
  if (cached && cached.expiresAt > now) {
    return { ...cached.user };
  }

  const existing = authUserInFlight.get(userId);
  if (existing) {
    const res = await existing;
    return res ? { ...res } : null;
  }

  const promise = (async () => {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        role: { include: { permissions: true } },
        teamMemberships: { select: { teamId: true } },
        teamsLed: { select: { id: true } },
      },
    });
    if (!user) return null;

    const teamIds = [
      ...new Set([...user.teamMemberships.map((m) => m.teamId), ...user.teamsLed.map((t) => t.id)]),
    ];

    const authUser: AuthUser = {
      id: user.id,
      email: user.email,
      employeeCode: user.employeeCode,
      firstName: user.firstName,
      lastName: user.lastName,
      roleId: user.roleId,
      roleKey: user.role.key,
      roleName: user.role.name,
      portal: user.role.portal,
      permissions: new Set(user.role.permissions.map((p) => p.permission)),
      departmentId: user.departmentId,
      managerId: user.managerId,
      teamIds,
      timezone: user.timezone,
      status: user.status,
      mustChangePassword: user.mustChangePassword,
      hierarchyPath: user.hierarchyPath,
      hierarchyDepth: user.hierarchyDepth,
      locationConsentAt: user.locationConsentAt,
      locationConsentVersion: user.locationConsentVersion,
    };

    authUserCache.set(userId, { user: authUser, expiresAt: Date.now() + AUTH_USER_CACHE_TTL_MS });
    return { ...authUser };
  })().finally(() => {
    authUserInFlight.delete(userId);
  });

  authUserInFlight.set(userId, promise);
  return promise;
}

export function can(user: AuthUser, permission: string): boolean {
  return user.permissions.has('*') || user.permissions.has(permission);
}

/** Widest scope the user holds for `base` (e.g. "task.read"), or null. */
export function scopeFor(user: AuthUser, base: string): Scope | null {
  if (user.permissions.has('*')) return 'all';
  for (const scope of SCOPE_PRIORITY) {
    if (user.permissions.has(`${base}.${scope}`)) return scope;
  }
  return null;
}

export function requireScope(user: AuthUser, base: string): Scope {
  const scope = scopeFor(user, base);
  if (!scope) throw forbidden(`Missing permission: ${base}`);
  return scope;
}

export function hasScopeAtLeast(user: AuthUser, base: string, minimum: Scope): boolean {
  const scope = scopeFor(user, base);
  return scope !== null && SCOPE_RANK[scope] >= SCOPE_RANK[minimum];
}

/**
 * Employee ids the user may see at the given scope.
 * `null` means "everyone" — callers should then apply no user filter at all.
 */
export async function visibleUserIds(user: AuthUser, scope: Scope): Promise<string[] | null> {
  if (scope === 'all') return null;

  const cacheKey = `${user.id}:${scope}:${user.departmentId ?? ''}:${user.teamIds.join(',')}`;
  const cached = visibleIdsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.ids;
  }

  const now = new Date();
  const grantsPromise = prisma.userAccessGrant.findMany({
    where: {
      granteeId: user.id,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    select: { targetUserId: true },
  });

  if (scope === 'own') {
    const activeGrants = await grantsPromise;
    const result = [...new Set([user.id, ...activeGrants.map((g) => g.targetUserId)])];
    visibleIdsCache.set(cacheKey, { ids: result, expiresAt: Date.now() + VISIBLE_IDS_CACHE_TTL_MS });
    return result;
  }

  if (scope === 'reports') {
    const [subtree, activeGrants] = await Promise.all([subtreeUserIds(user.id), grantsPromise]);
    const result = [...new Set([...subtree, ...activeGrants.map((g) => g.targetUserId)])];
    visibleIdsCache.set(cacheKey, { ids: result, expiresAt: Date.now() + VISIBLE_IDS_CACHE_TTL_MS });
    return result;
  }

  const [activeGrants, reports, teamMembers, deptPeers] = await Promise.all([
    grantsPromise,
    prisma.user.findMany({
      where: { managerId: user.id },
      select: { id: true },
    }),
    scope === 'team' && user.teamIds.length
      ? prisma.teamMember.findMany({
          where: { teamId: { in: user.teamIds } },
          select: { userId: true },
        })
      : Promise.resolve([]),
    scope === 'department' && user.departmentId
      ? prisma.user.findMany({
          where: { departmentId: user.departmentId },
          select: { id: true },
        })
      : Promise.resolve([]),
  ]);

  const ids = new Set<string>([user.id, ...activeGrants.map((g) => g.targetUserId)]);
  reports.forEach((r) => ids.add(r.id));
  teamMembers.forEach((m) => ids.add(m.userId));
  deptPeers.forEach((p) => ids.add(p.id));

  const result = [...ids];
  visibleIdsCache.set(cacheKey, { ids: result, expiresAt: Date.now() + VISIBLE_IDS_CACHE_TTL_MS });
  return result;
}

/** Convenience: resolve `base` to a Prisma `where` fragment on a user column. */
export async function userScopeFilter(
  user: AuthUser,
  base: string,
  column = 'userId',
): Promise<Record<string, unknown>> {
  const scope = requireScope(user, base);
  const ids = await visibleUserIds(user, scope);
  if (ids === null) return {};
  return { [column]: { in: ids } };
}

/** Throws unless the actor may act on the given employee at `base` scope. */
export async function assertCanTouchUser(
  user: AuthUser,
  base: string,
  targetUserId: string,
): Promise<void> {
  const scope = requireScope(user, base);
  const ids = await visibleUserIds(user, scope);
  if (ids === null || ids.includes(targetUserId)) return;
  throw forbidden('This employee is outside your access scope');
}
