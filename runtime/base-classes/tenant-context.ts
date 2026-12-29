/**
 * Ambient requester context — AsyncLocalStorage-backed tenant scope.
 *
 * The alternative to threading `userId`/`organizationId` through every
 * repository/service signature. Set ONCE at each boundary the generated app
 * owns, read implicitly inside `BaseRepository` (see `scopePredicate`).
 *
 * ## Where to set it (boundaries)
 *
 *   - A request (HTTP, tRPC, MCP) — whoever it authenticated. An OAuth callback:
 *     whoever started the connect (`storeAs`, AUTH-1)
 *   - A job's step, an event's handler, an integration run — the app itself,
 *     `systemActor(tenantId)`: superuser on the user axis, in the tenant of the
 *     work. The runtime sets these (ACCESS-2b-1).
 *   - Your own seed, script, timer or webhook — `systemActor(tenantId)` where the
 *     work is the app's own, or the person it acts for
 *
 * Call `runAs(requester, fn)` on the app's access step (`access/`): it resolves
 * what the requester may do, then enters it here. `withRequester` enters it as
 * it is, so a permission asked for inside throws; an HTTP layer enters each
 * request through `enterRequest`. The context propagates
 * through every `await` to all downstream repo/service calls without being
 * passed explicitly.
 *
 * ## Where to read it
 *
 *   - `BaseRepository.scopePredicate()` filters every read by the ambient
 *     scope when the repo declares `userTracking: true`, and a create stamps
 *     `user_id` from it (USER-1).
 *   - `BaseRepository.tenantPredicate()` reads `tenantId` the same way when the
 *     repo declares `tenantScoped: true` (ADR-042 / TEN-1), and `create()`
 *     stamps `tenant_id` from it. The two axes are independent: a repo may
 *     carry either, both, or neither.
 *
 * A repo that carries either throws when there is no context
 * (`requireRequester`). There is no mode that reads such a table unscoped.
 *
 * ## Two axes, one context
 *
 * `userId`/`scope` is the USER axis; `tenantId`/`tenantScope` is the TENANT
 * axis. They are assembled into one WHERE by `scopeAnd()` and never substitute
 * for each other — `scope: 'superuser'` drops the user filter and leaves the
 * tenant filter standing, which is exactly what a background job wants.
 *
 * ## Why AsyncLocalStorage over an explicit parameter
 *
 * Threading `userId` (and later `organizationId`) through dozens of method
 * signatures is pure parameter pollution. Ambient context also lets a repo
 * make the "I forgot to scope" mistake impossible at runtime:
 * `requireRequester()` throws when no context is active, surfacing a missing
 * boundary call loudly rather than silently returning everyone's rows.
 *
 * ## Not-found semantics
 *
 * When a row exists but belongs to a different requester, scoped reads return
 * `null`/`[]` — identical to "truly doesn't exist". No existence oracle;
 * callers throw NotFound uniformly. Standard security practice.
 *
 * ## Testing
 *
 * Tests that exercise scoped repos must wrap the call in `withRequester(...)`,
 * with a `tenantId` (or inside `withAllTenants`) when the entity is
 * tenant-scoped. An unwrapped call throws — by design.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { SYSTEM_ROLE, type Grants } from '../access/names';
import type { NonRetryable } from '../errors';

/**
 * Data-visibility scope. The auth layer decides which scope a request is
 * allowed to claim; the repo trusts whatever the ambient context says.
 *
 * - `'user'`: filter every read by `user_id = ctx.userId`. Default.
 * - `'org'`: filter every read by membership in the requester's org, resolved
 *   via `user_id IN (ctx.orgUserIds)` rather than via a per-entity
 *   `organization_id` column. Works for every user-owned table and keeps repos
 *   single-table — the org member list is pre-resolved at the boundary.
 * - `'superuser'`: no scope filter. Engineering / internal-tools only.
 *
 * AUTHORIZATION (who is allowed to claim each scope) lives in boundary
 * middleware, not in the repo. The repo trusts the ambient context — same
 * trust model as a threaded `userId`.
 */
export type RequesterScope = 'user' | 'org' | 'superuser';

/** What kind of actor is asking (ADR-049 §4): a person, an agent acting for the app, or the app's own work. */
export type RequesterKind = 'user' | 'agent' | 'system';

export interface RequesterContext {
  /**
   * The user making the request — the audit-trail "who actually did this",
   * in every scope. Optional because only the USER axis reads it: a boundary
   * that establishes only a tenant (a job, a webhook, a probe) need not invent
   * one (#853). A `user_tracking` repository in `'user'` scope requires it and
   * throws `MissingUserIdError` without it.
   */
  readonly userId?: string;
  /**
   * Who is really there, when they act as `userId`: an admin who looks at the app as one of its users. Set by the sign-in that
   * lets them; absent, nobody acts for anybody. It grants nothing and filters nothing: every row and permission is `userId`'s.
   * What asks is what would tie the person at the browser to `userId`, an OAuth connect, and it refuses. Said once, it holds for
   * the whole request: whatever is entered inside it and doesn't say it gets it too, the app's own actor included. To stop
   * acting inside one, say that who is really there is `userId` itself.
   */
  readonly actedBy?: string;
  /**
   * The organization the requester belongs to. Meaningful for `scope === 'org'`;
   * may be null or absent for `'user'` (users with no org), `'superuser'`
   * (cross-org reads) and tenant-only boundaries.
   */
  readonly organizationId?: string | null;
  /**
   * Data-visibility scope. Defaults to `'user'` when omitted.
   */
  readonly scope?: RequesterScope;
  /**
   * For `scope === 'org'`: the list of user IDs in the requester's org,
   * pre-resolved by the boundary middleware that established the `'org'`
   * scope (one `SELECT users.id WHERE organization_id = X` at the trust
   * boundary). Repos use this as a literal `IN (...)` filter — they never
   * JOIN to `users` themselves. Required when `scope === 'org'`.
   */
  readonly orgUserIds?: readonly string[];
  /**
   * The tenant this request acts within (ADR-042 / TEN-1). Read by
   * `BaseRepository.tenantPredicate()` when the repo declares
   * `tenantScoped: true`. Three states, all meaningful:
   *
   *   - `string`  → scope every read/write to this tenant.
   *   - `null`    → the null-tenant PARTITION (system / cross-tenant rows):
   *                 filters `IS NULL`, stamps NULL on create. NOT a wildcard.
   *   - absent    → no tenant established: throws `MissingTenantIdError`.
   *
   * Seeded at the SAME boundary that seeds `userId` (see "Where to set it").
   */
  readonly tenantId?: string | null;
  /**
   * Tenant-axis visibility — the counterpart of `scope` on the user axis.
   *
   *   - `'tenant'` (default) → apply the tenant predicate.
   *   - `'all'`              → drop it. Cross-tenant tooling: tenant
   *     resolution at signup, super-admin reads, migrations. A READ hatch:
   *     reads see every tenant, an INSERT must name its owner via an explicit
   *     `tenantId` (`stampTenant()` throws otherwise), and a by-id UPDATE or
   *     DELETE is refused outright (`CrossTenantWriteError`) — with the filter
   *     dropped it would match whichever tenant owns that id. Narrow to one
   *     tenant with `withTenantScope(tenantId, fn)` to write.
   *
   * Set via `withAllTenants(fn)`, never hand-assembled at a boundary.
   */
  readonly tenantScope?: 'tenant' | 'all';
  /**
   * The actor's access roles (ADR-049 §4), in the workspace the request named. Absent and empty say different things:
   *
   *   - **absent**: the way in names no role. The app's `access.default_role` applies (`withGrants`).
   *   - `[]`: somebody looked, and there are none: a person in no workspace, or whose last role was taken away. They hold
   *     nothing.
   *
   * Set by the way in: identity's resolver from the membership (ID-1), a Nest app from its `IUserContext`.
   */
  readonly roles?: readonly string[];
  /** What it is called: absent, a person. A label, never a right: only `systemActor` makes the app itself (`isTheAppItself`). */
  readonly kind?: RequesterKind;
  /**
   * What the actor may do: permission → the levels held (ACCESS-2a). Resolved from `roles` once, where the requester is
   * resolved, by the app's `withGrants`, and read by `grantedLevels` / `Access` (`runtime/access/`) alone. Never set by
   * hand: a requester without it is one whose way in skipped the step, and asking it for a permission throws.
   */
  readonly grants?: Grants;
  /**
   * Somebody signed in who holds nothing because they named no workspace, in an app that has them (ACCESS-2c-2). A refused
   * permission then tells them to name one, not to ask for a role they may already have. Set by `withGrants` alone.
   */
  readonly needsWorkspace?: boolean;
}

/** Whether a user id or a role says anything. A blank one is what a missing header leaves: `''.split(',')` is `['']`. */
const isNamed = (name: string | undefined): boolean => /\S/.test(name ?? '');

/** Whether a requester names a user. A blank id is no user. */
export function namesUser(requester: RequesterContext | undefined): requester is RequesterContext & { readonly userId: string } {
  return isNamed(requester?.userId);
}

/** Whether a requester names nobody: no user and no role (a boundary that set only a tenant), or blank ones. Nobody is signed in. */
export function namesNobody(requester: RequesterContext): boolean {
  return !namesUser(requester) && !requester.roles?.some(isNamed);
}

/**
 * Nobody is signed in: somebody looked (ACCESS-2b-2). It names nobody and holds nothing, so asking it for a permission is a
 * 401. Not the same as no requester, which says that nobody has looked, and which every scoped read refuses as a mistake.
 */
export const NOBODY: RequesterContext = Object.freeze({ roles: [], grants: new Map() });

const als = new AsyncLocalStorage<RequesterContext | undefined>();

/**
 * The requester as the context will hold it: with who is really there (`actedBy`) from the one it is entered inside, when it
 * doesn't say. Code inside a request builds requesters that don't (a scope helper, `runAs`), and is still in that request.
 */
function insideThisOne(ctx: RequesterContext): RequesterContext {
  const requester = withTenantRead(ctx);
  const actedBy = als.getStore()?.actedBy;
  return actedBy && !requester.actedBy ? { ...requester, actedBy } : requester;
}

/**
 * Set the ambient requester context for the duration of `fn`. The context
 * propagates through `await` boundaries to all downstream calls. Nesting is
 * fine — an inner `withRequester` overrides the outer for its callback.
 *
 * `fn`'s value is AWAITED INSIDE the context (READ-1 §6, #842). A Drizzle query
 * is a lazy thenable: it builds its statement — and the relations manifest's hop
 * callbacks read this ALS — only when `.then` is called. `als.run(ctx, fn)` alone
 * would return an un-awaited builder, the caller's `await` would build it after
 * the context had exited, and the hops would see no requester. Awaiting here
 * forces the build while the context is active, for every hatch that routes
 * through this one.
 *
 * A run's two words for "no tenant" (`NO_TENANT`, the engine's `SYSTEM_TENANT`) are read here, the one door into the
 * context: a job's step may hand its own `tenantId` to `runAs`, `withTenantScope` or this, and no repository ever sees
 * a word where a tenant's id belongs (ACCESS-2b-1).
 */
export function withRequester<T>(
  ctx: RequesterContext,
  fn: () => PromiseLike<T> | T,
): Promise<T> {
  return als.run(insideThisOne(ctx), async () => await fn());
}

/** The requesters an HTTP layer entered, as the objects the context held. See {@link callerNow}. */
const ENTERED = new WeakSet<RequesterContext>();

/**
 * Run the rest of a request as whoever it is from, or as `NOBODY` (ACCESS-2b-2). For an HTTP layer, and for a step of the
 * app's own that says more about who a request is from, like the tenant its host names. Nothing of the requester before it
 * stays but who is really there (`actedBy`), which a step that builds its requester from parts would lose without a word.
 *
 * Where a request arrives, call it inside `withNoRequester`: the context it started in may be another request's.
 *
 * What it adds to `withRequester`: something this requester lacks is the caller's to fix, so a missing tenant or user is a
 * 4xx that says so. Anything entered inside (a scope, the app's own work) is the app's choice, and there the same error
 * is a crash.
 */
export function enterRequest<T>(requester: RequesterContext, fn: () => PromiseLike<T> | T): Promise<T> {
  // A copy, so the object is this request's alone, and what it holds is too: `NOBODY`'s grants and a role's are one map for
  // the whole process. `NOBODY` entered with `withRequester` is not a request.
  const entered = { ...insideThisOne(requester), ...(requester.grants ? { grants: new Map(requester.grants) } : {}) };
  ENTERED.add(entered);
  return als.run(entered, async () => await fn());
}

/** Who sent the request, as far as they said: nobody, a role with no person (an API key), or a person. */
export type Caller = 'nobody' | 'role' | 'person';

/**
 * Who sent the request that is running, when the requester is the one the HTTP layer entered: the same object. Null when
 * something has been entered since, or nothing has: what is missing then is not the caller's mistake.
 */
export function callerNow(): Caller | null {
  const requester = tryGetRequester();
  if (requester === undefined || !ENTERED.has(requester)) return null;
  if (namesUser(requester)) return 'person';
  return namesNobody(requester) ? 'nobody' : 'role';
}

/** {@link callerNow}, for an operation that needs a tenant and got none: null too when the request named one. */
export function callerWithNoTenant(): Caller | null {
  const requester = tryGetRequester();
  return requester?.tenantId === undefined && requester?.tenantScope !== 'all' ? callerNow() : null;
}

/**
 * Run `fn` with no requester, whatever context it is called in: what `withRequester` is for a caller nobody has resolved.
 * `fn`'s value is awaited inside, as there.
 *
 * **Only for an entry point**: the code a message or a connection arrives at, before it knows who is asking. What starts
 * inside another's context would otherwise run as that person. A request goes on inside it, as somebody or as `NOBODY`
 * (`enterRequest`). It is no way out of a scope for an app's own code: with no requester a scoped table throws, on a read
 * and on a write. For the app's own work use `systemActor`; to cross tenants, `withTenantScope` / `withAllTenants`.
 */
export function withNoRequester<T>(fn: () => PromiseLike<T> | T): Promise<T> {
  return als.run(undefined, async () => await fn());
}

/**
 * Read the ambient requester context. Throws if no context is active — by
 * design: an unwrapped call site is a missing boundary. `owner` names what was
 * being read or written (a repository, a hop, `db.query.<table>` on the scoped
 * client), so the throw points at it.
 */
export function requireRequester(owner?: string): RequesterContext {
  const ctx = tryGetRequester();
  if (!ctx) {
    throw new Error(
      `${owner === undefined ? '' : `${owner}: `}No requester context active. Wrap the entry point in ` +
        'withRequester({ userId, tenantId, ... }, fn). See tenant-context.ts.',
    );
  }
  return ctx;
}

/**
 * Read the ambient requester context without throwing. Returns `undefined`
 * when no context is active. For code that legitimately runs outside a request
 * and touches no scoped table.
 */
export function tryGetRequester(): RequesterContext | undefined {
  return als.getStore();
}

/**
 * Resolve the effective scope for the ambient context, defaulting to `'user'`.
 */
export function requireRequesterScope(): RequesterScope {
  return requireRequester().scope ?? 'user';
}

/**
 * Convenience helpers for setting scope explicitly. All three preserve
 * `userId` in the context (audit trail) regardless of scope.
 *
 * - `withUserScope`: regular end-user requests. Most call sites.
 * - `withOrgScope`: admin / org-shared resource access. The caller MUST verify
 *   the requester's role permits `'org'` before calling — the helper does not
 *   enforce authorization. `orgUserIds` is pre-resolved at the boundary.
 * - `withSuperuserScope`: engineering scripts / internal tools. `organizationId`
 *   is null (cross-org is the point). Same authorization caveat applies.
 *
 * Each sets which ROWS are read, and builds a new requester from its arguments, so none of them carries roles or grants:
 * a permission check inside one throws `MissingGrantsError`. For work that is checked, call `runAs`, which resolves what
 * the actor may do. Leaving `roles` out of a requester means the app's default role, so write them out:
 *
 *   // for a person, with identity: their membership decides
 *   await app.system('requester').runAs({ principalId, workspaceId }, fn);
 *   // for a person, without
 *   await access.runAs({ userId, tenantId, roles: ['member'] }, fn);
 *   // the app's own work
 *   await access.runAs(systemActor(tenantId), fn);
 */
export function withUserScope<T>(
  userId: string,
  organizationId: string | null,
  fn: () => PromiseLike<T> | T,
): Promise<T> {
  return withRequester({ userId, organizationId, scope: 'user' }, fn);
}

export function withOrgScope<T>(
  userId: string,
  organizationId: string,
  orgUserIds: readonly string[],
  fn: () => PromiseLike<T> | T,
): Promise<T> {
  return withRequester(
    { userId, organizationId, scope: 'org', orgUserIds },
    fn,
  );
}

export function withSuperuserScope<T>(
  userId: string,
  fn: () => PromiseLike<T> | T,
): Promise<T> {
  return withRequester(
    { userId, organizationId: null, scope: 'superuser' },
    fn,
  );
}

// ============================================================================
// Tenant axis (ADR-042 / TEN-1)
// ============================================================================

/**
 * Sentinel actor id for work that no user initiated — a job run entering the ALS
 * from its own tenant (see the jobs subsystem's `tenantRunScope`, JOBS-3). A
 * run carries a tenant but no user, so the
 * audit-trail `userId` field needs a value that is obviously not a person.
 * `systemActor` is the requester that carries it.
 *
 * It is paired with `scope: 'superuser'` at every site that uses it: a job is a
 * TENANT-level actor, not a user-level one. Entering the ALS with this id under
 * the default `'user'` scope would filter every `userTracking` repository to a
 * user that does not exist, silently returning nothing.
 */
export const SYSTEM_ACTOR_ID = '__system__';

/**
 * How a job's run says that its work belongs to no tenant anybody named (ACCESS-2b-1). A run keeps its tenant as a
 * required string, so the two answers that aren't a tenant have a word each: this one, and the engine's own
 * `SYSTEM_TENANT` (`@pattern-stack/jobs`) for `null`, the null-tenant partition.
 */
export const NO_TENANT = '__no_tenant__';

/** What each word says. The first is the engine's `SYSTEM_TENANT`; this file can't import a package not every app has. */
const TENANT_WORDS: ReadonlyMap<string, null | undefined> = new Map([
  ['__system__', null],
  [NO_TENANT, undefined],
]);

/**
 * Whose work a run's `tenantId` says it is, in ADR-042's three states: a tenant; `null`, the rows that belong to none;
 * `undefined`, nobody said. The one reading of the two words. `withRequester` applies it, so code calls it only for a
 * tenant it stores itself.
 */
export function tenantOf(tenantId: string | null | undefined): string | null | undefined {
  return typeof tenantId === 'string' && TENANT_WORDS.has(tenantId) ? TENANT_WORDS.get(tenantId) : tenantId;
}

/** The requester with its tenant read: with nobody having said, no `tenantId` at all. */
export function withTenantRead(requester: RequesterContext): RequesterContext {
  const tenant = tenantOf(requester.tenantId);
  if (tenant === requester.tenantId) return requester;
  const { tenantId: _word, ...rest } = requester;
  return tenant === undefined ? rest : { ...rest, tenantId: tenant };
}

/**
 * The mark `systemActor` leaves. A symbol nobody else can name: a sign-in builds a requester from strings, so none it
 * returns, whatever `kind` or roles it copies from a token, is the app itself. It stays on a copy (`{ ...requester }`),
 * so `withTenantScope` and `withGrants` keep it.
 */
const THE_APP_ITSELF: unique symbol = Symbol('the app itself');

/** Whether the requester is the app's own actor, the only one the role `system` grants anything to. */
export function isTheAppItself(requester: RequesterContext): boolean {
  return (requester as { [THE_APP_ITSELF]?: true })[THE_APP_ITSELF] === true;
}

/**
 * How an answer is a copy of the app's own actor: it has its mark, or only its `kind`, as one kept as JSON has, or one that
 * copied a token's claims. Null: it is no copy.
 */
type Copy = 'marked' | 'by its kind' | null;
type Said = { readonly [K in keyof RequesterContext]-?: RequesterContext[K] };

/**
 * What of a requester a sign-in may say, field by field (ACCESS-2b-2): each row gives what goes through, or `undefined` for
 * nothing. A new field of `RequesterContext` doesn't compile until it has a row, because one that slips through can be a
 * reach nobody granted. What a copy of the app's own actor has is not the sign-in's word.
 */
const A_SIGN_IN_MAY_SAY: { readonly [K in keyof Said]: (said: Said[K], copy: Copy) => Said[K] | undefined } = {
  // A blank id, or one that names the app, names nobody.
  userId: (userId) => personSignedIn({ userId }),
  // As said, whoever it names: one left out would let through what refuses somebody who acts as another. Empty says nobody does.
  actedBy: (actedBy) => actedBy || undefined,
  organizationId: (organizationId) => organizationId,
  // The app's own reach over every user, unless the sign-in says it of somebody itself.
  scope: (scope, copy) => (copy !== null && scope === 'superuser' ? undefined : scope),
  orgUserIds: (orgUserIds) => orgUserIds,
  // A blank one names no tenant, so it is left out and the caller is asked for a workspace. `null` is a tenant somebody named.
  tenantId: (tenantId) => (tenantId === null || isNamed(tenantId) ? tenantId : undefined),
  // Every tenant's rows is never a request's reach: a sign-in that looks a key up across tenants reads inside it.
  tenantScope: () => undefined,
  // `system` is the app's own. The actor's copy that has it and no other has said nothing of roles, so the app's default one
  // applies. Any other list left with none says none, and so does an untyped `null`: a column with nothing in it.
  roles: (roles, copy) => {
    if (roles === undefined) return undefined;
    const theirs = (roles ?? []).filter((role) => role !== SYSTEM_ROLE);
    return copy === 'marked' && theirs.length === 0 && roles?.includes(SYSTEM_ROLE) ? undefined : theirs;
  },
  kind: (kind) => (kind === 'system' ? undefined : kind),
  // Both are resolved from the roles, after this (`withGrants`).
  grants: () => undefined,
  needsWorkspace: () => undefined,
};

/**
 * The requester a sign-in's answer makes: a person, a key, or nobody, and never the app itself (ACCESS-2b-2). The code that
 * finds out who is asking runs as the app's own actor, so an answer built from the one it runs as (`{ ...requireRequester(),
 * userId }`) is a copy of it, which would hold what `system` holds and read every user's rows, or every tenant's. So nothing
 * is taken off: only what a sign-in may say is copied, from every answer.
 */
export function fromSignIn(answer: RequesterContext): RequesterContext {
  const copy: Copy = isTheAppItself(answer) ? 'marked' : answer.kind === 'system' ? 'by its kind' : null;
  const said = Object.entries(A_SIGN_IN_MAY_SAY).map(([field, says]) => [
    field,
    (says as (said: unknown, copy: Copy) => unknown)(answer[field as keyof RequesterContext], copy),
  ]);
  return Object.fromEntries(said.filter(([, value]) => value !== undefined)) as RequesterContext;
}

/**
 * The actor of work no person started: a job run, an integration run, an event handler. The one construction of it. Run
 * it with `runAs` on the app's access step (`GrantResolver`), which resolves what the role `system` holds.
 *
 * `tenantId` is whose work it is, in ADR-042's three states: a tenant; `null`, the rows that belong to none; `undefined`,
 * nobody said, and a tenant-scoped repository then throws, naming itself. A run's word for either of the last two is
 * read (`tenantOf`), so whoever has a run's `tenantId` passes it on as it is.
 */
export function systemActor(tenantId: string | null | undefined): RequesterContext {
  const tenant = tenantOf(tenantId);
  const actor: RequesterContext & { readonly [THE_APP_ITSELF]: true } = {
    [THE_APP_ITSELF]: true,
    userId: SYSTEM_ACTOR_ID,
    kind: 'system',
    roles: [SYSTEM_ROLE],
    organizationId: null,
    scope: 'superuser',
    ...(tenant === undefined ? {} : { tenantId: tenant }),
  };
  return actor;
}

/**
 * Work the app does itself (a job, a sync) was started with nobody signed in, and the start named no tenant. The app's
 * mistake, never the visitor's: a plain error, so a request that ends in it is a 500, and logged.
 */
export class StartedByNobodyError extends Error implements NonRetryable {
  override readonly name = 'StartedByNobodyError';
  readonly nonRetryable = true as const;
}

/** A start of the app's own work, as `tenantOfStart` has to describe it. */
export interface OwnWorkStart {
  /** The tenant the start named: `undefined` when it named none. */
  readonly asked: string | null | undefined;
  /** What is started, as the message names it: `job 'invoice.send'`. */
  readonly what: string;
  /** The start as its author writes it, with this in it: `(it) => \`start(…, { ${it} })\``. */
  readonly write: (tenant: string) => string;
  /** Whether any entity's rows belong to a tenant (`access.tenants`). */
  readonly tenants: boolean;
}

/**
 * The tenant a start of the app's own work names, or its requester's: the one rule for a job's start and a sync's
 * (ACCESS-2b-1). `undefined`: somebody started it, who has none.
 *
 * **With nobody signed in the start has to name it.** The work does what `system` may do, whoever starts it, so a public
 * route that starts some would hand a stranger the app's own rights without a word in the code. Naming the tenant, or
 * `null`, is that word. A tenant a boundary took from the request (its host) is not: nobody who writes the start has said it.
 */
export function tenantOfStart({ asked, what, write, tenants }: OwnWorkStart): string | null | undefined {
  if (asked !== undefined) return asked;
  const requester = tryGetRequester();
  if (requester !== undefined && !namesNobody(requester)) return requester.tenantId;
  throw new StartedByNobodyError(
    `${what} was started with nobody signed in. It runs as the app itself, with what the role 'system' may do, so a start that ` +
      'nobody signed in for has to say that it means to, by naming the tenant it works in: ' +
      (tenants ? `${write('tenantId')}, or ${write('tenantId: null')} for rows that belong to none (only an entity with 'tenant_scoped: { nullable: true }' has any).` : `${write('tenantId: null')}.`),
  );
}

/**
 * Raised when a tenant-scoped repository cannot resolve a tenant — i.e. a
 * context is active but carries no `tenantId`, or `withAllTenants` is in
 * effect on a WRITE.
 *
 * Mirrored ADR-022's jobs subsystem error of the same name in shape and
 * three-state contract, but is deliberately a SEPARATE class:
 * `base-classes` must not depend on a subsystem (the arrow points the other
 * way — `auth` imports this file), and the two carry different payloads.
 *
 * `owner` names the repository, so the throw points at the declaration.
 */
export class MissingTenantIdError extends Error implements NonRetryable {
  override readonly name = 'MissingTenantIdError';
  readonly nonRetryable = true as const;

  /**
   * Whose request this was thrown in, when they named no tenant and can; null when the mistake is the app's (`callerNow`).
   * Kept here because whoever catches it is outside the call that threw it.
   */
  readonly caller: Caller | null = callerWithNoTenant();

  constructor(public readonly owner: string) {
    super(
      `${owner}: no tenant in the ambient requester context. This table ` +
        'is tenant-scoped, so it is never read or written unscoped. Say whose work it is where it starts: ' +
        'runAs({ userId, tenantId, … }, fn) for a person, ' +
        'runAs(systemActor(tenantId), fn) for the app itself — or, for ' +
        'deliberate cross-tenant work, withAllTenants(fn) / ' +
        'withTenantScope(tenantId, fn). A sign-in that looks somebody up across tenants reads inside withAllTenants, and ' +
        'says who signed in after it. See tenant-context.ts.',
    );
  }
}

/**
 * Raised when a write would store a row that belongs to no tenant in a table whose rows all belong to one (#868): the
 * context says `tenantId: null` (a job run under `SYSTEM_TENANT`, `withTenantScope(null, …)`), or the payload does. The
 * column is NOT NULL, so the database would refuse it anyway, as a 23502 that names no cause.
 *
 * Distinct from {@link MissingTenantIdError}: there no tenant was established; here "none" was, and this table has no
 * place for it.
 */
export class TenantRequiredError extends Error implements NonRetryable {
  override readonly name = 'TenantRequiredError';
  readonly nonRetryable = true as const;

  /** Whose request this was thrown in, when their sign-in says they are in no tenant; null when the mistake is the app's (`callerNow`). */
  readonly caller: Caller | null = tryGetRequester()?.tenantId === null ? callerNow() : null;

  constructor(
    public readonly owner: string,
    public readonly column: string,
  ) {
    super(
      `${owner}: this write names no tenant, and ${column} is required. Run it inside ` +
        'withTenantScope(tenantId, fn), or declare `tenant_scoped: { nullable: true }` on the entity if some of its ' +
        'rows belong to no tenant. See tenant-context.ts.',
    );
  }
}

/**
 * Raised when a write would put a row in, or move a row to, a tenant other than
 * the ambient one — or when a by-id write is attempted while the tenant filter
 * is deliberately dropped.
 *
 * Distinct from `MissingTenantIdError`, which means "no tenant was established".
 * Here a tenant IS established; the write disagrees with it. Conflating the two
 * would make the error lie about its cause.
 *
 * The whole point of an ambient scope is that ordinary request-scope code
 * cannot name a tenant. A payload that carries its own `tenant_id` is code
 * naming one, so it is only honoured when it agrees with the ambient tenant, or
 * inside `withAllTenants(...)` — where naming the owner is mandatory precisely
 * because nothing else can supply it.
 */
export class CrossTenantWriteError extends Error {
  override readonly name: string = 'CrossTenantWriteError';

  constructor(
    public readonly owner: string,
    reason: string,
    /** What the app can do instead. */
    wayAcross = 'A tenant-scoped repository writes within the ambient tenant only. To act on another ' +
      'tenant deliberately, wrap the call in withTenantScope(tenantId, fn), ' +
      'which makes the choice explicit and auditable.',
  ) {
    super(`${owner}: refusing a cross-tenant write — ${reason}. ${wayAcross} See tenant-context.ts.`);
  }
}

/**
 * A hard delete would have to take another tenant's row: a family child that a `belongs_to` with `on_delete: cascade`
 * hangs under the deleted row (FAM-1). Thrown before anything is deleted. Unlike the other cross-tenant writes this can
 * be an ordinary request, so it has an answer of its own (`known-errors.ts`), which does not say whose row it is.
 */
export class CrossTenantDeleteError extends CrossTenantWriteError {
  override readonly name: string = 'CrossTenantDeleteError';

  constructor(
    owner: string,
    reason: string,
    /** Whether the entity being deleted is `tenant_scoped`: `withAllTenants()` refuses every delete of one that is. */
    { ownTableTenantScoped }: { ownTableTenantScoped: boolean },
  ) {
    super(
      owner,
      reason,
      'Delete or re-point those rows first, each within its own tenant.' +
        (ownTableTenantScoped
          ? ''
          : " This entity has no tenant, so the delete can also run inside withAllTenants(fn), which takes every tenant's rows with it."),
    );
  }
}

/**
 * Ids that name the app and no person: a job's actor, and the `'system'` a sync
 * run nobody started passes as its user. Never the owner of a row (USER-1).
 */
const NOT_A_USER: ReadonlySet<unknown> = new Set([SYSTEM_ACTOR_ID, 'system']);

/** `id` when it names a person, else `undefined`: nobody. */
export function personOf(id: string | undefined): string | undefined {
  return NOT_A_USER.has(id) ? undefined : id;
}

/** The person a requester names, else `undefined`: a blank id, the app's own actor and a key with no user id are none. */
export function personSignedIn(requester: Pick<RequesterContext, 'userId'> | undefined): string | undefined {
  const userId = requester?.userId;
  return userId !== undefined && isNamed(userId) ? personOf(userId) : undefined;
}

/**
 * Thrown by a `user_tracking` repository that needs a user and has none (the
 * user-axis twin of `MissingTenantIdError`). On a read: `'user'` scope, and the
 * context carries no `userId` (#853); without the throw the user filter would
 * silently drop. On a create: the row names no owner and nobody is acting for
 * one, as in a job (USER-1).
 */
export class MissingUserIdError extends Error {
  override readonly name = 'MissingUserIdError';

  /** Whose request this was thrown in, or null when the mistake is the app's: as `MissingTenantIdError` keeps it. */
  readonly caller: Caller | null = callerNow();

  constructor(
    public readonly owner: string,
    on: 'read' | 'create' = 'read',
  ) {
    super(
      on === 'read'
        ? `${owner}: requester context has no userId, but this table's rows are scoped by user ` +
            "(user_tracking, 'user' scope). Seed userId at the boundary, or claim " +
            "'superuser' / 'org' scope. See tenant-context.ts."
        : `${owner}: a row here belongs to a user (user_tracking), and this one names none: no userId in the ` +
            'input, and the requester is not a user (a job is not). Name the owner with userId. ' +
            'See tenant-context.ts.',
    );
  }
}

/**
 * Raised when a write names a user whose rows the ambient requester may not
 * write (USER-1), the user-axis twin of `CrossTenantWriteError`. Without it a
 * caller could make a row that vanishes from its own reads and appears among
 * another user's. `userId: null` (a row that belongs to nobody, where the
 * column allows one) is a superuser's to write.
 */
export class CrossUserWriteError extends Error {
  override readonly name = 'CrossUserWriteError';

  /** Whose request this was thrown in, or null when the mistake is the app's: as `MissingTenantIdError` keeps it. */
  readonly caller: Caller | null;

  constructor(
    public readonly owner: string,
    public readonly userId: string | null,
  ) {
    super(
      `${owner}: refusing to write a row that belongs to ${userId === null ? 'nobody' : `user '${userId}'`}, ` +
        "which is outside the requester's scope. A user writes its own rows, 'org' scope its members', " +
        "'superuser' anyone's. See tenant-context.ts.",
    );
    // An id that names the app comes from the app's code, whoever is asking.
    this.caller = userId !== null && personOf(userId) === undefined ? null : callerNow();
  }
}

/**
 * The ambient tenant, for `owner` (a repository or a hop). NEVER `undefined`:
 * `requireRequester()` throws for "no context at all", and
 * `MissingTenantIdError` for "a context that forgot the tenant" — returning
 * `undefined` there would read every tenant's rows, the exact failure tenant
 * scoping exists to prevent.
 *
 * An explicit `null` is a value, not an absence: it selects the null-tenant
 * partition (system / cross-tenant rows).
 */
export function getTenantId(owner: string): string | null {
  const ctx = requireRequester(owner);
  if (ctx.tenantId === undefined) throw new MissingTenantIdError(owner);
  return ctx.tenantId;
}

/**
 * Run `fn` acting within `tenantId` — or, with `null`, within the null-tenant
 * partition. The escape hatch for deliberate cross-tenant work that still has
 * ONE owner: an admin acting on a named tenant, a migration walking tenants.
 *
 * Requires an outer context (it inherits `userId` / `scope` from it) — a
 * boundary is still a boundary. To act with no tenant filter at all, use
 * `withAllTenants`.
 *
 * It changes which rows are read and written, never who is asking: `roles` and `grants` stay those of the workspace the
 * REQUEST named. An owner there still holds an owner's grants in here, whatever they are in `tenantId`.
 */
export function withTenantScope<T>(
  tenantId: string | null,
  fn: () => PromiseLike<T> | T,
): Promise<T> {
  return withRequester({ ...requireRequester(), tenantId, tenantScope: 'tenant' }, fn);
}

/**
 * Run `publish`, which records an event about a row of an entity that has no tenant (ACCESS-2b-1). The row belongs to
 * none, so when the requester names no tenant its event is the null partition's, which every bus takes: a nightly job, a
 * scheduled sync or a script can write such a row, and say so. A requester who has a tenant keeps it. An event about a
 * row that HAS one never comes here, and with nobody naming it is still refused.
 *
 * The base service and the generated change emitters call it. It enters a context for the publish alone, and nothing
 * there but the bus asks who the requester is.
 */
export function aboutUntenantedRow<T>(publish: () => PromiseLike<T> | T): Promise<T> {
  const requester = tryGetRequester();
  return requester?.tenantId !== undefined ? withRequester(requester, publish) : aboutRowOf(null, publish);
}

/**
 * Run `publish`, which records an event about a row of `tenantId`, in that tenant and still as the requester. For the
 * writes whose row isn't in the requester's own: one made inside `withAllTenants()`, and one of the tenant's own table,
 * where a new row is a tenant that nobody could have named yet, and there may be no requester (TEN-2).
 */
export function aboutRowOf<T>(tenantId: string | null, publish: () => PromiseLike<T> | T): Promise<T> {
  return withRequester({ ...tryGetRequester(), tenantId, tenantScope: 'tenant' }, publish);
}

/**
 * Run `fn` across EVERY tenant — super-admin tooling, and the bootstrap case
 * that cannot be expressed any other way: resolving which tenant a signup
 * belongs to, when the tenant lookup itself cannot be tenant-scoped.
 *
 * **This is a READ hatch.** The tenant predicate is dropped, so reads see every
 * tenant. Writes are deliberately narrower, because there is no ambient tenant
 * left for a write to mean:
 *
 *   - an **insert** must name its owner. `tenantId` on the input is mandatory
 *     here and may be any tenant; without it `stampTenant()` throws
 *     `MissingTenantIdError`. One into the tenant's own table names none: the
 *     row it makes is the tenant (TEN-2).
 *   - a **by-id update or delete** is REFUSED outright
 *     (`CrossTenantWriteError`). With the filter dropped, `scopeAnd()` would
 *     match any tenant's row by id, so the statement's blast radius is every
 *     tenant at once. Narrow to one tenant with `withTenantScope(tenantId, fn)`
 *     first — an admin that means to write should have to say whose row it is.
 *
 * Requires an outer context, for the same reason `withTenantScope` does, and like it keeps the actor: `roles` and
 * `grants` stay those of the workspace the request named, over every tenant's rows.
 */
export function withAllTenants<T>(fn: () => PromiseLike<T> | T): Promise<T> {
  return withRequester({ ...requireRequester(), tenantScope: 'all' }, fn);
}
