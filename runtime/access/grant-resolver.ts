/**
 * The edge step (ADR-049 §4, ACCESS-2a): a requester's roles become its grants, once, where the requester is resolved.
 * It is the app's `access` system (pattern-stack) or `ACCESS` (Nest). Nothing after it asks where roles come from.
 *
 * `runAs` is what a way in calls (ACCESS-2b-1): the app's own work as `systemActor(tenantId)`, a person or an agent as
 * whoever they are. App code calls it too, and never `withRequester`.
 */
import { isTheAppItself, namesNobody, namesUser, withRequester, withTenantRead, type RequesterContext } from '../base-classes/tenant-context';
import { createLogger } from '../logger';
import { SYSTEM_IS_THE_APPS, SYSTEM_ROLE, type Grants, type RoleSourceName, type RowLevel } from './names';
import { ROLE_SOURCES, type RoleGrants } from './role-sources';

export interface GrantResolver {
  /**
   * The requester with its `roles` (the ones used, so a default role shows) and its `grants`, the union over them.
   * Pass what it returns to `withRequester`. Leaving `roles` out of the requester says the way in names no role, and
   * gets the app's default role; `roles: []` says there are none, and gets nothing.
   */
  withGrants(requester: RequesterContext): Promise<RequesterContext>;
  /** Run `fn` as this requester, with what its roles grant. */
  runAs<T>(requester: RequesterContext, fn: () => PromiseLike<T> | T): Promise<T>;
  /** Whether any entity's rows belong to a tenant: with one, work has to say whose it is. */
  readonly tenants: boolean;
}

export interface GrantResolverOptions {
  /** `access.role_source`. */
  readonly source: RoleSourceName;
  /** `ROLE_GRANTS`, from `<generated>/permissions.ts`. */
  readonly grants: RoleGrants;
  /** `DEFAULT_ROLE`: `access.default_role`, or null. */
  readonly defaultRole: string | null;
  /** Whether any entity is `tenant_scoped`. Generation knows, and prints it. */
  readonly tenants: boolean;
}

const logger = createLogger('access');

/** The one construction of the edge step: the `access` system and Nest's `AccessModule` both call it. */
export function createGrantResolver(options: GrantResolverOptions): GrantResolver {
  const source = ROLE_SOURCES[options.source](options.grants);
  const byDefault = options.defaultRole === null ? [] : [options.defaultRole];
  const warned = new Set<string>();
  // Logged once each. A refusal can't say this: past this step only the actor's own roles are known.
  const grantsNothing = (key: string, message: string): [] => {
    if (!warned.has(key)) {
      warned.add(key);
      logger.warn(message);
    }
    return [];
  };
  const withGrants = async (given: RequesterContext): Promise<RequesterContext> => {
    // A role source is asked about a tenant, never about a run's word for having none.
    const requester = withTenantRead(given);
    const roles = requester.roles ?? (namesNobody(requester) ? [] : byDefault);
    const declared = await source.rolesIn(requester.tenantId);
    const held = roles.flatMap((role) => {
      // A sign-in that passes a token's role names, or its `kind`, through must not hand out the app's own.
      if (role === SYSTEM_ROLE && !isTheAppItself(requester)) {
        return grantsNothing('somebody else as system', SYSTEM_IS_THE_APPS);
      }
      const grants = declared.get(role);
      if (grants) return [grants];
      // The app itself, in an app that grants its own work nothing. Every sign-in's look-up runs as it, so it is no slip, and
      // generation says it where the app has work of its own ("holds no permission").
      if (role === SYSTEM_ROLE) return [];
      return grantsNothing(
        role,
        `the role '${role}' is not declared, so it grants nothing. Declared roles: ${[...declared.keys()].join(', ') || 'none'}. ` +
          "Declare it, or correct the name where the requester's roles are set.",
      );
    });
    const { needsWorkspace: _given, ...rest } = requester;
    // Their roles come with a workspace, so they hold nothing until they name one. `null` is a tenant somebody named.
    const needsWorkspace = options.tenants && namesUser(requester) && roles.length === 0 && requester.tenantId === undefined;
    return { ...rest, roles, grants: unionOf(held), ...(needsWorkspace ? { needsWorkspace } : {}) };
  };
  return {
    tenants: options.tenants,
    withGrants,
    runAs: async (requester, fn) => withRequester(await withGrants(requester), fn),
  };
}

/** What several roles hold together, level by level. One role's map is used as it is. */
function unionOf(held: readonly Grants[]): Grants {
  if (held.length === 1) return held[0]!;
  const union = new Map<string, ReadonlySet<RowLevel>>();
  for (const grants of held) {
    for (const [permission, levels] of grants) union.set(permission, new Set([...(union.get(permission) ?? []), ...levels]));
  }
  return union;
}
