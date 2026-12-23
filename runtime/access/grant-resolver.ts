/**
 * The edge step (ADR-049 §4, ACCESS-2a): a requester's roles become its grants, once, where the requester is resolved.
 * It is the app's `access` system (pattern-stack) or `ACCESS` (Nest). Nothing after it asks where roles come from.
 */
import { namesNobody, type RequesterContext } from '../base-classes/tenant-context';
import { createLogger } from '../logger';
import type { Grants, RoleSourceName, RowLevel } from './names';
import { ROLE_SOURCES, type RoleGrants } from './role-sources';

export interface GrantResolver {
  /**
   * The requester with its `roles` (the ones used, so a default role shows) and its `grants`, the union over them.
   * Pass what it returns to `withRequester`. Leaving `roles` out of the requester says the way in names no role, and
   * gets the app's default role; `roles: []` says there are none, and gets nothing.
   */
  withGrants(requester: RequesterContext): Promise<RequesterContext>;
}

export interface GrantResolverOptions {
  /** `access.role_source`. */
  readonly source: RoleSourceName;
  /** `ROLE_GRANTS`, from `<generated>/permissions.ts`. */
  readonly grants: RoleGrants;
  /** `DEFAULT_ROLE`: `access.default_role`, or null. */
  readonly defaultRole: string | null;
}

const logger = createLogger('access');

/** The one construction of the edge step: the `access` system and Nest's `AccessModule` both call it. */
export function createGrantResolver(options: GrantResolverOptions): GrantResolver {
  const source = ROLE_SOURCES[options.source](options.grants);
  const byDefault = options.defaultRole === null ? [] : [options.defaultRole];
  const warned = new Set<string>();
  return {
    async withGrants(requester) {
      const roles = requester.roles ?? (namesNobody(requester) ? [] : byDefault);
      const declared = await source.rolesIn(requester.tenantId);
      const held = roles.flatMap((role) => {
        const grants = declared.get(role);
        if (grants) return [grants];
        // The refusal can't say this: past this step only the actor's own roles are known.
        if (!warned.has(role)) {
          warned.add(role);
          logger.warn(
            `the role '${role}' is not declared, so it grants nothing. Declared roles: ${[...declared.keys()].join(', ') || 'none'}. ` +
              "Declare it, or correct the name where the requester's roles are set.",
          );
        }
        return [];
      });
      return { ...requester, roles, grants: unionOf(held) };
    },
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
