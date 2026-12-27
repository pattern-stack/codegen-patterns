/**
 * May this actor do this, and on which rows (ADR-049 §4, ACCESS-2a)? Framework-free.
 *
 * An actor's grants are resolved once, where the requester is resolved (`grant-resolver.ts`), and travel on it. So
 * everything here reads the requester and nothing else: it is synchronous, and it holds nothing to inject.
 */
import { namesNobody, tryGetRequester, type RequesterContext } from '../base-classes/tenant-context';
import { ForbiddenError, UnauthorizedError, type NonRetryable } from '../errors';
import { createLogger, getLoggerFactory, type LoggerFactory } from '../logger';
import { nobodySignedIn, workspaceRequired } from '../requester';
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

const logger = createLogger('access');
/** Said once for each logger the app sets. */
const TOLD_OF_WORKSPACE = new WeakSet<LoggerFactory>();

/**
 * The caller is told to name a workspace, and may hear no more. Whoever wrote the sign-in may have left it out of what that
 * returns, so the log says where it is read from.
 */
function sayWhereAWorkspaceIsReadFrom(): void {
  const factory = getLoggerFactory();
  if (TOLD_OF_WORKSPACE.has(factory)) return;
  TOLD_OF_WORKSPACE.add(factory);
  logger.warn(
    'a request was told to name a workspace (workspace_required) because its requester had no `tenantId`, which is what ' +
      "the app's sign-in returns. In a requester port's `resolve`, or an IUserContext's `resolveRequester`, of your own, " +
      'return the workspace the request acts in as `tenantId`. With identity, the request has to name one.',
  );
}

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

  /**
   * Throws unless the requester holds the permission: 403 when they may not, 401 when nobody is asking, and 400 when they
   * named no workspace, so nobody can say yet what they hold.
   */
  require(permission: P): void {
    this.requireAny([permission]);
  }

  /**
   * Throws unless the requester holds one of these: a link's methods ask for either end's. An end that needs several is a list,
   * which passes when they are all held.
   */
  requireAny(anyOf: AnyOf<P>): void {
    requireAnyOf(tryGetRequester(), anyOf, (levels) => levels.size > 0);
  }
}

/** The ways past a check, one of which is enough: each a permission, or several that are all needed. */
export type AnyOf<P extends string> = readonly [P | readonly P[], ...(P | readonly P[])[]];

/**
 * The one refusal of somebody who may not, for a service's check and a live feed's: throws unless `requester` holds one of these at
 * a level `enough` accepts.
 */
export function requireAnyOf<P extends string>(requester: RequesterContext | undefined, anyOf: AnyOf<P>, enough: (levels: ReadonlySet<RowLevel>) => boolean): void {
  const ways = anyOf.map((way): readonly P[] => (typeof way === 'string' ? [way] : (way as readonly P[])));
  const permissions = ways.map((way) => way.join(' and '));
  if (requester === undefined) throw new UnauthorizedError(nobodySaid(permissions), { code: 'unauthenticated' });
  if (ways.some((way) => way.every((permission) => enough(grantedLevels(requester, permission))))) return;
  if (namesNobody(requester)) {
    throw nobodySignedIn(named(permissions));
  }
  // A tenant entered since is one somebody named, so naming another wouldn't help there.
  if (requester.needsWorkspace && requester.tenantId === undefined && requester.tenantScope !== 'all') {
    sayWhereAWorkspaceIsReadFrom();
    throw workspaceRequired();
  }
  throw new ForbiddenError(`this needs ${named(permissions)}, ${refusedAs(requester.roles ?? [])}`, {
    code: 'not_granted',
    details: permissions.length === 1 ? { permission: permissions[0]! } : { permissions: [...permissions] },
  });
}

function named(permissions: readonly string[]): string {
  return permissions.length === 1 ? `the permission ${permissions[0]}` : `one of the permissions ${permissions.join(', ')}`;
}

/**
 * No requester at all: every request has one, so this is code nobody gave an actor. The handler comes first, because there
 * a stranger is behind it, and `system` would give them everything the app's own work may do.
 */
function nobodySaid(permissions: readonly string[]): string {
  return (
    `nobody has said who is asking, and this needs ${named(permissions)}. In a socket or message handler: ` +
    'access.runAs(await requesterOf(handshake), fn). In a script or a cron, where nobody is behind it: ' +
    'access.runAs(systemActor(tenantId), fn). In a test: asActor(…).'
  );
}

/** Why, by the actor's own roles, and what to do. Never who does hold it. */
function refusedAs(roles: readonly string[]): string {
  if (roles.length === 0) return 'and whoever is asking has no role: ask whoever manages access for one that has it';
  const which = roles.length === 1 ? `the role ${roles[0]} doesn't have` : `none of the roles ${roles.join(', ')} has`;
  return `which ${which}: ask whoever manages access for a role that does`;
}
