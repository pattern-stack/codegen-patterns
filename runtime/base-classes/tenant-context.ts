/**
 * Ambient requester context — AsyncLocalStorage-backed tenant scope.
 *
 * The alternative to threading `userId`/`organizationId` through every
 * repository/service signature. Set ONCE at each boundary the generated app
 * owns, read implicitly inside `BaseRepository` (see `scopePredicate`).
 *
 * ## Where to set it (boundaries)
 *
 *   - HTTP / tRPC handlers — from the authenticated `ctx.user`
 *   - OAuth callbacks — whoever started the connect (`storeAs`, AUTH-1)
 *   - Jobs — the engine enters it for every step (`tenantRunScope`): the
 *     system actor, superuser on the user axis, in the run's tenant
 *   - Seeds, scripts, timers, webhooks — `systemActor(tenantId)` where the work
 *     is the app's own
 *
 * Each boundary wraps the rest of the request in `withRequester({ userId,
 * organizationId }, () => ...)`. The context propagates through every `await`
 * to all downstream repo/service calls without being passed explicitly.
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

import type { Grants } from '../access/names';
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
  /** Absent: a person. */
  readonly kind?: RequesterKind;
  /**
   * What the actor may do: permission → the levels held (ACCESS-2a). Resolved from `roles` once, where the requester is
   * resolved, by the app's `withGrants`, and read by `grantedLevels` / `Access` (`runtime/access/`) alone. Never set by
   * hand: a requester without it is one whose way in skipped the step, and asking it for a permission throws.
   */
  readonly grants?: Grants;
}

/** Whether a requester names nobody: no user and no role (a boundary that set only a tenant). Nobody is signed in. */
export function namesNobody(requester: RequesterContext): boolean {
  return !requester.userId && !requester.roles?.length;
}

const als = new AsyncLocalStorage<RequesterContext | undefined>();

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
 */
export function withRequester<T>(
  ctx: RequesterContext,
  fn: () => PromiseLike<T> | T,
): Promise<T> {
  return als.run(ctx, async () => await fn());
}

/**
 * Run `fn` with no requester, whatever context it is called in: what `withRequester` is for a caller nobody has resolved.
 * `fn`'s value is awaited inside, as there.
 *
 * **Only for an entry point**: the code a request, a message or a connection arrives at, before it knows who is asking. A
 * request that starts inside another's context would otherwise run as that person. It is no way out of a scope for an
 * app's own code: with no requester a scoped table throws, on a read and on a write. For the app's own work use
 * `systemActor`; to cross tenants, `withTenantScope` / `withAllTenants`.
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
  const ctx = als.getStore();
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
 * a permission check inside one throws `MissingGrantsError`. For work that is checked, resolve who it is for and what
 * they may do, then `withRequester`. Say where the roles come from, because leaving `roles` out means the default role:
 *
 *   // with identity, the membership decides
 *   const who = await app.system('requester').requesterFor({ principalId, workspaceId });
 *   if ('refusal' in who) throw requesterError(who.refusal);
 *   await withRequester(await app.system('access').withGrants(who.requester), fn);
 *   // without, write them out
 *   await withRequester(await access.withGrants({ userId, tenantId, roles: ['member'] }), fn);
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

/** The role the app's own work runs as (ADR-049 §4): granted what it needs in `access.roles`, like any other. */
export const SYSTEM_ROLE = 'system';

/**
 * The actor of work no person started, in this tenant (`null`: the null-tenant partition): a job run, an integration
 * run, an event handler. The one construction of it. Its grants are not resolved yet: a way in passes it through
 * `withGrants`, as it does a person.
 */
export function systemActor(tenantId: string | null): RequesterContext {
  return { userId: SYSTEM_ACTOR_ID, kind: 'system', roles: [SYSTEM_ROLE], organizationId: null, scope: 'superuser', tenantId };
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
   * The tenant axis where this was thrown: `'all'` for a write inside `withAllTenants(…)` that named no owner, which is
   * the code's mistake, never the caller's. Kept here because whoever catches it is outside that call.
   */
  readonly tenantScope: 'tenant' | 'all' = tryGetRequester()?.tenantScope ?? 'tenant';

  constructor(public readonly owner: string) {
    super(
      `${owner}: no tenant in the ambient requester context. This table ` +
        'is tenant-scoped, so it is never read or written unscoped. Install a boundary that calls ' +
        'withRequester({ userId, organizationId, tenantId }, fn) — or, for ' +
        'deliberate cross-tenant work, withAllTenants(fn) / ' +
        'withTenantScope(tenantId, fn). See tenant-context.ts.',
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

/**
 * Thrown by a `user_tracking` repository that needs a user and has none (the
 * user-axis twin of `MissingTenantIdError`). On a read: `'user'` scope, and the
 * context carries no `userId` (#853); without the throw the user filter would
 * silently drop. On a create: the row names no owner and nobody is acting for
 * one, as in a job (USER-1).
 */
export class MissingUserIdError extends Error {
  override readonly name = 'MissingUserIdError';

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

  constructor(
    public readonly owner: string,
    public readonly userId: string | null,
  ) {
    super(
      `${owner}: refusing to write a row that belongs to ${userId === null ? 'nobody' : `user '${userId}'`}, ` +
        "which is outside the requester's scope. A user writes its own rows, 'org' scope its members', " +
        "'superuser' anyone's. See tenant-context.ts.",
    );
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
 *     `MissingTenantIdError`.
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
