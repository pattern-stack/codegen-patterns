/**
 * May this actor do this, and on which rows (ADR-049 §4, ACCESS-2a)? Framework-free.
 *
 * An actor's grants are resolved once, where the requester is resolved (`grant-resolver.ts`), and travel on it. So
 * everything here reads the requester and nothing else: it is synchronous, and it holds nothing to inject.
 */
import { namesNobody, tryGetRequester, type RequesterContext } from '../base-classes/tenant-context';
import { ForbiddenError, UnauthorizedError, type NonRetryable } from '../errors';
import type { RowLevel } from './names';

/**
 * A requester was asked what it may do before anybody decided. A mistake in the app, not in the request: a plain error,
 * so every HTTP layer answers 500 and logs it. It is raised only when something asks.
 */
export class MissingGrantsError extends Error implements NonRetryable {
  override readonly name = 'MissingGrantsError';
  readonly nonRetryable = true as const;

  constructor(readonly permission: string) {
    super(
      `grantedLevels('${permission}'): this requester carries no grants, so nobody has decided what it may do. The way in ` +
        'that set it skipped a step: call runAs(requester, fn) instead of withRequester(requester, fn). It is on the ' +
        "`access` system (app.system('access')) or, under Nest, on ACCESS.",
    );
  }
}

const NONE: ReadonlySet<RowLevel> = new Set();

/**
 * Every level the requester holds for a permission: the one reader of its grants. Empty: not granted. A requester whose
 * grants were never resolved throws `MissingGrantsError`: never "everything", never "nothing".
 */
export function grantedLevels(requester: RequesterContext, permission: string): ReadonlySet<RowLevel> {
  if (requester.grants === undefined) throw new MissingGrantsError(permission);
  return requester.grants.get(permission) ?? NONE;
}

/**
 * What the ambient requester may do, over the app's own permissions: `new Access<Permission>()`, with `Permission` from
 * `<generated>/permissions.ts`, so a permission the app does not have is a compile error.
 */
export class Access<P extends string> {
  /** Whether the requester holds the permission, on any rows. Anyone anonymous holds none. */
  allows(permission: P): boolean {
    const requester = tryGetRequester();
    return requester !== undefined && grantedLevels(requester, permission).size > 0;
  }

  /** Throws unless the requester holds the permission: 401 when nobody is asking, 403 when they may not. */
  require(permission: P): void {
    const requester = tryGetRequester();
    if (requester !== undefined && grantedLevels(requester, permission).size > 0) return;
    if (requester === undefined || namesNobody(requester)) {
      throw new UnauthorizedError(`nobody is signed in, and this needs the permission ${permission}: sign in, then try again`);
    }
    throw new ForbiddenError(`this needs the permission ${permission}, ${refusedAs(requester.roles ?? [])}`, {
      code: 'not_granted',
      details: { permission },
    });
  }
}

/** Why, by the actor's own roles, and what to do. Never who does hold it. */
function refusedAs(roles: readonly string[]): string {
  if (roles.length === 0) return 'and whoever is asking has no role: ask whoever manages access for one that has it';
  const which = roles.length === 1 ? `the role ${roles[0]} doesn't have` : `none of the roles ${roles.join(', ')} has`;
  return `which ${which}: ask whoever manages access for a role that does`;
}
