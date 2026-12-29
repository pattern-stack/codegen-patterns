/**
 * The scope predicate, for ONE table — REL-2 (#587) §3.
 *
 * A nested read that filters the root by tenant and then joins a child table
 * unfiltered is a cross-tenant read path wearing a type signature. The rule this
 * file exists to make structural is charter I3: *the root and every hop of an
 * include tree carry the same guards, built by the same function.*
 *
 * Four call sites, one implementation:
 *
 *  1. `BaseRepository.scopePredicate()` — the root of the core
 *     `select().from()` builder, folded into the single `WHERE` by `scopeAnd()`.
 *  2. The generated repository's RQBv2 root filter —
 *     `{ RAW: this.rootFilter(pred) }` on `db.query.<table>.findFirst/findMany`,
 *     which is the path EVERY generated read takes (READ-1 §3). Note the `t`: the relational
 *     query builder ALIASES the root, so the predicate must render against the
 *     handle it passes the callback, never against the repository's own.
 *  3. The emitted relations manifest — `where: { RAW: (t) => hopScope(t, …) }`
 *     on every relation whose target declares a scope, so the predicate travels
 *     with the RELATION rather than with the call site.
 *  4. The scoped client's root (`./scoped-client`, SCOPE-1) — `hopScope` over
 *     `SCOPES.<table>`, ANDed into every `db.query.<table>` read, so a read
 *     written by hand is scoped at its root too.
 *
 * (3) is the whole reason this is a free function over an arbitrary `PgTable`
 * rather than a method. REL-2 §1.4 measured the alternative — a repository that
 * rewrites the caller's include tree — and found a reachable unscoped hop:
 * RQBv2 traverses a relation in two places, the `with:` lateral AND the
 * `where: { <relation>: … }` EXISTS subquery, and a rewriter only ever sees the
 * first. With the predicate on the relation, both are scoped, and so is a
 * hand-written `db.query.*` that never goes through a repository at all.
 *
 * The ALS is read HERE, at query-build time, once per traversed relation —
 * measured in REL-2 §1.2, and the reason a module-level manifest can carry a
 * per-request predicate at all.
 *
 * ONE divergence from TEN-1 §8, recorded in REL-2 §3: TEN-1 anticipated the root
 * resolving the tenant once and passing the VALUE down to each hop. It cannot,
 * because the hop predicate lives in the generated manifest and has no call site
 * to receive it from — a hand-written `db.query.*` reaches the same relation. So
 * each hop reads the ALS itself. The result is identical (the value is constant
 * within a request) and it is what makes the predicate travel with the relation
 * rather than with the caller, which is the whole finding of §1.4.
 */
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';

import { refuseOlderGeneratedCode } from './read-surface';
import { column, keyOf } from './table-columns';
import type { DrizzleClient } from '../types/drizzle';
import {
  CrossUserWriteError,
  getTenantId,
  isTheAppItself,
  MissingUserIdError,
  namesNobody,
  namesUser,
  personOf,
  requireRequester,
  tryGetRequester,
  type RequesterContext,
  type RequesterScope,
} from './tenant-context';

/**
 * One table's declared scope posture. Every field comes from the entity YAML —
 * `tenant_scoped:` and the `timestamps` / `soft_delete` / `user_tracking`
 * behaviors — never from inspecting the table's columns (charter I1: a
 * `'tenantId' in getColumns(table)` test would be re-deriving what the
 * declaration already says).
 *
 * The repository carries it as `BaseRepository.scopeConfig`; the manifest
 * carries it as a per-entity constant beside the edges it applies to.
 *
 * It is printed twice: as SQL by {@link scopeFilter}, and as an Electric feed's
 * rule by `feedRule` (`runtime/sync/feed-rule.ts`, SYNC-0). A key added here
 * needs both.
 */
export type ScopeConfig = TenantAxis & {
  /** The `soft_delete` behavior — exclude rows with a `deleted_at`. */
  softDelete: boolean;
  /** The `user_tracking` behavior — filter by the ambient requester's scope. */
  userTracking: boolean;
  /**
   * `inherits:` (RFC-0006 §2.3) — the BASE's scope, for a child table.
   * `soft_delete` and `user_tracking` live on the base only, with no copy on the
   * child (`deleted_at` is mutable, a copy would drift), so a child row is in
   * scope only if its base row is. Emitted only when the base's scope can drop a
   * row (its `soft_delete` / `user_tracking`, or — a base that is a part — its
   * `ownerScope`, PART-2); a tenant-only family emits nothing here, because the
   * child's own tenant column carries the tenant axis.
   */
  baseScope?: BaseScope;
  /**
   * `part_of` (ADR-048 §2, PART-2): the OWNER's scope, for a part. A part is in
   * scope exactly when its owner is — a soft-deleted owner, or one the requester
   * may not read, takes its parts with it, on every read path. Emitted only when
   * the owner can drop a row (its own `soft_delete` / `user_tracking`, a
   * `baseScope`, or an `ownerScope` of its own: chains are allowed, P3).
   */
  ownerScope?: OwnerScope;
  /**
   * `pattern: Junction` (LINK-1): the two entities a link joins, for a link. A link has no scope columns of its own;
   * it is in scope exactly when both its ends are. An end that can drop no row is left out, so this is absent when
   * neither can.
   */
  ends?: readonly LinkEnd[];
  /**
   * `discriminator:` (FAM-2): a family base's children whose owner can drop a row. A base row is in scope only while its
   * child's owner is, as the child is, or a read across kinds would find a base row without its child. Never on a child's
   * `baseScope`: the child's own `ownerScope` says it.
   */
  children?: readonly ChildScope[];
  /**
   * `seen_through:` (PEOPLE-1), for the entity that is a person: a request sees the people with a membership in the
   * workspace it names. Which requester sees whom is {@link seenThroughPredicate}'s to say.
   */
  seenThrough?: SeenThrough;
};

/**
 * The membership a person is seen through: `EXISTS (SELECT 1 FROM <membership> WHERE <membership>.<key> = <person>.id AND
 * <the membership's own scope>)`. Not a {@link LinkEnd}: `key` is the membership's column, not this row's.
 */
export interface SeenThrough {
  /** The membership's table, as exported from the generated schema. */
  table: PgTable;
  /** The membership's key onto the person, by property key, e.g. `'userId'`. */
  key: string;
  /**
   * The membership's scope, its tenant axis ALWAYS on, also where the membership's own reads have none (identity's is
   * `tenant_scoped: false`): without it a member of any workspace would be seen from every other.
   */
  scope: ScopeConfig;
}

/**
 * The owner-row half of a part's scope: `EXISTS (SELECT 1 FROM <owner> WHERE
 * <owner>.id = <part>.<key> AND <the owner's own scope>)`. `scope` is the owner's
 * whole scope without its tenant axis — the part's tenant column is pinned to the
 * owner's by the composite key (PART-1's tenant pin) — so it carries the owner's
 * own `baseScope` / `ownerScope`, and a chain is one nested `EXISTS` per level.
 * An owner that is the tenant itself keeps its axis: nothing pins a part's key to
 * it but the axis on its `id` (TEN-2).
 */
export interface OwnerScope {
  /** The owner's table, as exported from the generated schema. */
  table: PgTable;
  /** The part's key column's property key, e.g. `'workOrderId'`. */
  key: string;
  /** The owner's scope, its tenant axis off unless it is the tenant itself. */
  scope: ScopeConfig;
}

/**
 * One end of a link: `EXISTS (SELECT 1 FROM <end> WHERE <end>.id = <link>.<key> AND <the end's own scope>)`. `scope` is
 * the end's WHOLE scope, its tenant axis included: a composite key pins a part's tenant to its owner's, and nothing
 * pins a link's.
 */
export interface LinkEnd {
  /** The end's table, as exported from the generated schema. */
  table: PgTable;
  /** The link's key column's property key, e.g. `'workshopId'`. */
  key: string;
  /** The end's scope, as the end's own reads apply it. */
  scope: ScopeConfig;
  /**
   * The property key of the column of the end that the key names, when it isn't `id`: only a checked reference
   * (`behaviors.references`, REF-2) has one, a field's `foreign_key:`. A link's end is named by its `id`.
   */
  column?: string;
}

/**
 * The base-row half of a child's scope: `EXISTS (SELECT 1 FROM <base> WHERE
 * <base>.id = <child>.id AND <the base's own scope>)`. `scope` is the base's whole
 * scope without its tenant axis — the child's own tenant column is pinned to the
 * base's by a composite FK — so a base that is itself a part carries its
 * `ownerScope` to its children (PART-2), with no rule of its own.
 */
export interface BaseScope {
  /** The base table, as exported from the generated schema. */
  table: PgTable;
  /** The base's scope, its tenant axis off. */
  scope: ScopeConfig;
}

/** One child of a family base, by its table and the owner scope it carries itself (the child's id is the base row's). */
export interface ChildScope {
  /** The child's table, as exported from the generated schema. */
  table: PgTable;
  /** The child's own `ownerScope`. */
  ownerScope: OwnerScope;
}

/**
 * The tenant half of a scope declaration, as a union the compiler enforces:
 * `tenantColumn` is REQUIRED whenever `tenantScoped` is true and absent
 * otherwise (#791). There is no default key — a declaration that says
 * "tenant-scoped" must also say on which column, so a hand-written repository
 * cannot forget it and have `create()` drop the stamp (Drizzle ignores an
 * insert key the table does not have).
 */
export type TenantAxis =
  | {
      /** `tenant_scoped: true` — filter by the ambient tenant (ADR-042). */
      tenantScoped: true;
      /**
       * The tenant column's property key on the table — `'tenantId'` for the
       * `tenant_id` column, `'organizationId'` for `organization_id`. `'id'` on
       * the tenant's own table and only there ({@link isTenantItself}).
       */
      tenantColumn: string;
    }
  | { tenantScoped: false; tenantColumn?: undefined };

/**
 * Whether a scope's table is the tenant itself (TEN-2): the entity every tenant column points at, whose rows ARE the
 * tenants. Its tenant column is its own `id`, which no other entity may declare. The predicate reads it as any other
 * column. What differs is a write: an insert makes a new tenant and names none, and its uniques hold over all tenants.
 */
export function isTenantItself(cfg: TenantAxis): boolean {
  return cfg.tenantScoped && cfg.tenantColumn === 'id';
}

/**
 * Whether a row's tenant is said only by a row above it (TEN-2): a part of the tenant, at any depth, that has no tenant
 * column. Its own `tenantScoped` is false and it is still one tenant's. Any other owner's scope has its axis off, because
 * the part has the tenant column too.
 */
export function isUnderTheTenant(cfg: ScopeConfig): boolean {
  if (cfg.tenantScoped) return false;
  for (let above = cfg.ownerScope ?? cfg.baseScope?.scope.ownerScope; above !== undefined; above = above.scope.ownerScope) {
    if (above.scope.tenantScoped) return true;
  }
  return false;
}

/** A config with nothing on — no predicate, no `where` emitted for it. */
export function isUnscoped(cfg: ScopeConfig): boolean {
  return (
    !cfg.tenantScoped &&
    !cfg.softDelete &&
    !cfg.userTracking &&
    cfg.baseScope === undefined &&
    cfg.ownerScope === undefined &&
    cfg.ends === undefined &&
    cfg.children === undefined &&
    cfg.seenThrough === undefined
  );
}

/**
 * A scope with its lifecycle guards off — what a write that must match a
 * soft-deleted row applies (`BaseRepository.scopeConfigFor` with no guards:
 * `restore`, an upsert, an integration write by external id, and a link's by
 * its pair): `softDelete` off here and at every level below it (a child's base,
 * an owner chain, a link's ends, a base's children); the user and tenant axes
 * stay. A by-id `update` / `delete` applies the guards (LAYER-3).
 *
 * `seenThrough` stays whole, the membership's own `softDelete` too: a deleted membership says who left, which is about
 * whom the caller may see and not about the person's row (PEOPLE-1).
 */
export function withoutLifecycle(cfg: ScopeConfig): ScopeConfig {
  const { baseScope, ownerScope, ends, children } = cfg;
  const owned = (o: OwnerScope): OwnerScope => ({ ...o, scope: withoutLifecycle(o.scope) });
  return {
    ...cfg,
    softDelete: false,
    ...(baseScope === undefined ? {} : { baseScope: { ...baseScope, scope: withoutLifecycle(baseScope.scope) } }),
    ...(ownerScope === undefined ? {} : { ownerScope: owned(ownerScope) }),
    ...(ends === undefined ? {} : { ends: ends.map((end) => ({ ...end, scope: withoutLifecycle(end.scope) })) }),
    ...(children === undefined ? {} : { children: children.map((child) => ({ ...child, ownerScope: owned(child.ownerScope) })) }),
  };
}

/**
 * The tenant predicate for ANY table (TEN-1 §3.1 / ADR-042 §3).
 *
 *   `null`   -> `IS NULL` (the null-tenant partition, not a wildcard).
 *   a string -> `= tenantId`.
 *
 * `tenantColumn` is the column's property key (`'tenantId'`, `'organizationId'`, …)
 * and is required — there is no default key (#791).
 *
 * Throws (naming `owner`) when the table has no such column — a declaration
 * saying `tenant_scoped: true` over a table without the column is a query that
 * would otherwise go out with one guard silently missing.
 */
export function tenantPredicateFor(
  table: PgTable,
  tenantId: string | null,
  owner: string,
  tenantColumn: string,
): SQL {
  const col = column(table, tenantColumn, owner);
  return tenantId === null ? isNull(col) : eq(col, tenantId);
}

/**
 * The tenant axis for one table, GUARDED by its declared config — the form both
 * `BaseRepository.tenantPredicate()` and every hop use.
 *
 * `undefined` when the table is not tenant-scoped, or when `withAllTenants(...)`
 * is in effect (a deliberate cross-tenant read). There is no third case:
 * `getTenantId` throws when no tenant is established, so this either filters or
 * raises.
 */
export function tenantAxisPredicate(
  table: PgTable,
  cfg: ScopeConfig,
  owner: string,
): SQL | undefined {
  if (!cfg.tenantScoped) return undefined;
  if (tryGetRequester()?.tenantScope === 'all') return undefined;
  return tenantPredicateFor(
    table,
    getTenantId(owner),
    owner,
    cfg.tenantColumn,
  );
}

/** The user column's property key (`user_tracking`; the column is `user_id`, or the entity's own by that name). */
export const USER_KEY = 'userId';

/**
 * Whose rows a requester reads and writes, one row per {@link RequesterScope} (USER-1). `null`: everyone's. The read
 * predicate and the write guard both ask it, so a row a requester may write is a row it can read back.
 */
const USERS_IN_SCOPE: Record<RequesterScope, (ctx: RequesterContext, owner: string) => readonly string[] | null> = {
  user: (ctx, owner) => {
    // A context with no user (a tenant-only boundary, #853) can't scope a user-owned table: reading unfiltered would
    // hand a tenant-only caller every user's rows.
    if (!namesUser(ctx)) throw new MissingUserIdError(owner);
    return [ctx.userId];
  },
  // An empty (or forgotten) member list is nobody's rows: fail-closed.
  org: (ctx) => ctx.orgUserIds ?? [],
  superuser: () => null,
};

function usersInScope(owner: string): readonly string[] | null {
  const ctx = requireRequester(owner);
  return USERS_IN_SCOPE[ctx.scope ?? 'user'](ctx, owner);
}

/**
 * The user-axis predicate for ANY table — `user_tracking`'s half of the scope:
 * `user_id` is one of the users in scope, or no filter for a superuser. Every
 * user-axis guard — root reads, by-id writes (`scopeAnd`), and include hops
 * (`hopScope`) — goes through here.
 */
export function userScopePredicateFor(table: PgTable, owner: string): SQL | undefined {
  const users = usersInScope(owner);
  if (users === null) return undefined;
  if (users.length === 0) return sql`false`;
  const col = column(table, USER_KEY, owner);
  return users.length === 1 ? eq(col, users[0]) : inArray(col, [...users]);
}

/**
 * Refuse a write that names a user outside the requester's scope; `null` is a row that belongs to nobody. An id that
 * names the app (`personOf`) is in no scope, a superuser's included.
 */
export function assertUserInScope(userId: string | null, owner: string): void {
  const users = usersInScope(owner);
  const isApp = userId !== null && personOf(userId) === undefined;
  if (isApp || (users !== null && (userId === null || !users.includes(userId)))) throw new CrossUserWriteError(owner, userId);
}

/**
 * The user a new row belongs to: the one the write names, else the acting user, and either way one whose rows the
 * requester may write. The system actor is nobody, so a job names the owner.
 */
export function ownerOfNew(named: string | null | undefined, owner: string): string | null {
  const userId = named === null ? null : (personOf(named) ?? personOf(requireRequester(owner).userId));
  if (userId === undefined) throw new MissingUserIdError(owner, 'create');
  assertUserInScope(userId, owner);
  return userId;
}

/**
 * The guard on a row this one follows — a child's base row (RFC-0006 §2.3), a
 * part's owner row (PART-2) or a link's end (LINK-1): this row is in scope only while that one is. One
 * `EXISTS` on that row's primary key, that row's own scope inside it (so a base
 * that is a part, or an owner that is itself a part or a family child, nests its
 * own `EXISTS`), riding every call site of {@link scopeFilter} — the root and
 * every hop — from this one place (charter I3, I4).
 *
 * `undefined` when that row's guards resolve to nothing at runtime (a
 * `user_tracking`-only base or owner read by a superuser, or a write that
 * turned the lifecycle off — {@link withoutLifecycle}).
 *
 * The subquery names the followed table by its real name, the innermost FROM
 * entry, so it holds when the outer query is aliased (RQBv2's `"d0"`). A chain
 * can name one table twice (two kinds of one family, an owner between them): each
 * level refers only to its own table and the one above, never the same (P2, P3).
 */
function followedRowPredicate(
  table: PgTable,
  followed: { table: PgTable; scope: ScopeConfig },
  key: string,
  owner: string,
): SQL | undefined {
  const guards = scopeFilter(followed.table, followed.scope, owner);
  if (guards === undefined) return undefined;
  const sameRow = eq(column(followed.table, 'id', owner), column(table, key, owner));
  return sql`exists (select 1 from ${followed.table} where ${and(sameRow, guards)})`;
}

/**
 * Whom a request may see of the people `seen_through` is about (PEOPLE-1). In this order:
 *
 *  - no requester: throws, as on every scoped table;
 *  - inside `withAllTenants()`: everybody;
 *  - the app itself, naming no workspace: everybody. `systemActor(null)` too: a sign-in runs as that, and has to find
 *    the account it is about. It is known by its mark (`isTheAppItself`) and never by `scope: 'superuser'`, which a
 *    person can have;
 *  - somebody who names neither a person nor a role: nobody;
 *  - whoever names a workspace: its members and themselves. A person of any `scope`, a superuser, a job, a key with a
 *    role and no person (which has no "themselves");
 *  - a person who names none: themselves. A key with a role and no person that names none: nobody.
 */
function seenThroughPredicate(table: PgTable, { table: memberships, key, scope }: SeenThrough, owner: string): SQL | undefined {
  if (!scope.tenantScoped) {
    throw new Error(`${owner}: 'seenThrough' has to say which workspace a membership is in (its scope's tenant column). Regenerate the project.`);
  }
  const requester = requireRequester(owner);
  const { tenantId, tenantScope, userId } = requester;
  if (tenantScope === 'all') return undefined;
  const namesWorkspace = tenantId !== undefined && tenantId !== null;
  if (!namesWorkspace && isTheAppItself(requester)) return undefined;
  if (namesNobody(requester)) return sql`false`;
  const id = column(table, 'id', owner);
  const themselves = namesUser(requester) && personOf(userId) !== undefined ? eq(id, userId) : undefined;
  if (!namesWorkspace) return themselves ?? sql`false`;
  const theirs = and(eq(column(memberships, key, owner), id), scopeFilter(memberships, scope, owner));
  return or(sql`exists (select 1 from ${memberships} where ${theirs})`, themselves);
}

/** One condition of a scope: the guard it is, and its SQL. */
interface ScopeCondition {
  axis: 'softDelete' | 'userTracking' | 'tenant' | 'baseScope' | 'ownerScope' | 'ends' | 'children' | 'seenThrough';
  sql: SQL;
}

/**
 * The guard on a family's base row (FAM-2): no child row whose owner is out of scope. Not "its child is in scope": a base
 * row that lost its child (an orphan) has no child row, and `findOrphans()` must still find it. `undefined` when the
 * owner's guards resolve to nothing, as in {@link followedRowPredicate}.
 */
function childOwnerPredicate(table: PgTable, child: ChildScope, owner: string): SQL | undefined {
  const inScope = followedRowPredicate(child.table, child.ownerScope, child.ownerScope.key, owner);
  if (inScope === undefined) return undefined;
  const sameRow = eq(column(child.table, 'id', owner), column(table, 'id', owner));
  return sql`not exists (select 1 from ${child.table} where ${sameRow} and not ${inScope})`;
}

/**
 * A scope's conditions for one table: soft-delete, then the user axis, then the
 * tenant axis, then (for an inheriting child) the base row's own scope, then
 * (for a part) the owner row's, then (for a link) each end's, then (for a family
 * base) each child's owner's, then (for a person) the membership they are seen
 * through. An axis that resolves to nothing at runtime has no entry.
 *
 * The order is fixed (and asserted) so the SQL a query renders is stable
 * whichever of the call sites built it.
 */
function scopeConditions(table: PgTable, cfg: ScopeConfig, owner: string): ScopeCondition[] {
  const conditions: ScopeCondition[] = [];
  const add = (axis: ScopeCondition['axis'], condition: SQL | undefined) => {
    if (condition !== undefined) conditions.push({ axis, sql: condition });
  };

  if (cfg.softDelete) add('softDelete', isNull(column(table, 'deletedAt', owner)));
  if (cfg.userTracking) add('userTracking', userScopePredicateFor(table, owner));
  add('tenant', tenantAxisPredicate(table, cfg, owner));
  // A child's base row joins on the child's own id (one id across the family).
  if (cfg.baseScope) add('baseScope', followedRowPredicate(table, cfg.baseScope, 'id', owner));
  // A part's owner row joins on the part's key.
  if (cfg.ownerScope) add('ownerScope', followedRowPredicate(table, cfg.ownerScope, cfg.ownerScope.key, owner));
  // A link's ends join on its two keys.
  for (const end of cfg.ends ?? []) add('ends', followedRowPredicate(table, end, end.key, owner));
  // A base row leaves with its child's owner.
  for (const child of cfg.children ?? []) add('children', childOwnerPredicate(table, child, owner));
  // A person is there for whoever shares a workspace with them.
  if (cfg.seenThrough) add('seenThrough', seenThroughPredicate(table, cfg.seenThrough, owner));

  return conditions;
}

/** The conditions as one `SQL`; `undefined` when there are none. */
function allOf(conditions: readonly ScopeCondition[]): SQL | undefined {
  return conditions.length <= 1 ? conditions[0]?.sql : and(...conditions.map((c) => c.sql));
}

/** The full scope predicate for one table. `undefined` when nothing applies. */
export function scopeFilter(
  table: PgTable,
  cfg: ScopeConfig,
  owner: string,
): SQL | undefined {
  return allOf(scopeConditions(table, cfg, owner));
}

/**
 * Which values name a row `where` lets through, by its column `col`: the one statement behind every "may this write name
 * that row" (a repository's keys, a custom field that points at a row). A value many rows name is asked about once. Compared
 * as the database spells them ({@link keyOf}).
 */
export async function rowsNamed(
  on: DrizzleClient,
  table: PgTable,
  col: PgColumn,
  values: readonly unknown[],
  where: SQL | undefined,
): Promise<(value: unknown) => boolean> {
  const asked = [...new Set(values)];
  const there = new Set<unknown>();
  // A batch is of any size, and a statement binds no more than 65,535 values, the scope's among them.
  for (let at = 0; at < asked.length; at += 30_000) {
    const rows = await on.select({ named: col }).from(table).where(and(inArray(col, asked.slice(at, at + 30_000)), where));
    for (const row of rows as { named: unknown }[]) there.add(keyOf(col, row.named));
  }
  return (value) => there.has(keyOf(col, value));
}

// ============================================================================
// A repository on the scoped client (SCOPE-1): the scope once, not twice
// ============================================================================

/**
 * The scope the scoped client is about to AND onto a statement's root, and the
 * requester it will render it for, by that statement's own table handle, while the
 * caller's filter for it is built. Set and cleared by {@link whileScopeApplies};
 * read by {@link repositoryScope} only. The client adds its scope whatever this holds.
 */
const APPLIED = new WeakMap<PgTable, { scope: ScopeConfig; requester: RequesterContext | undefined }>();

/**
 * Build a caller's root filter while `scope` is known to be ANDed onto the same
 * statement. The note lasts for this one synchronous call and is cleared even
 * when the filter throws.
 */
export function whileScopeApplies<T>(table: PgTable, scope: ScopeConfig, build: () => T): T {
  APPLIED.set(table, { scope, requester: tryGetRequester() });
  try {
    return build();
  } finally {
    APPLIED.delete(table);
  }
}

/**
 * Whether two scopes hold the very same condition on one axis, for one requester:
 * same column, and for a base's, an owner's, a link's ends, a base's children or a person's membership the same object
 * (a repository and the manifest both read `<TABLE>_SCOPE`). Anything
 * else is a different condition, and a repository keeps it.
 */
const SAME_CONDITION: Record<ScopeCondition['axis'], (a: ScopeConfig, b: ScopeConfig) => boolean> = {
  softDelete: (a, b) => a.softDelete && b.softDelete,
  userTracking: (a, b) => a.userTracking && b.userTracking,
  tenant: (a, b) => a.tenantScoped && b.tenantScoped && a.tenantColumn === b.tenantColumn,
  baseScope: (a, b) => a.baseScope !== undefined && a.baseScope === b.baseScope,
  ownerScope: (a, b) => a.ownerScope !== undefined && a.ownerScope === b.ownerScope,
  ends: (a, b) => a.ends !== undefined && a.ends === b.ends,
  children: (a, b) => a.children !== undefined && a.children === b.children,
  seenThrough: (a, b) => a.seenThrough !== undefined && a.seenThrough === b.seenThrough,
};

/**
 * {@link scopeFilter} for a repository's own guards (`BaseRepository.scopeAndOn`,
 * its one caller). On a read through the scoped client, a condition the client is
 * adding to the same statement is treated as true here: S AND f(S) returns the
 * same rows as S AND f(true), wherever in its filter the repository puts it. That
 * needs the same S, so a filter that runs under another requester than the client's
 * scope (a `withTenantScope` inside it, a callback bound elsewhere) renders in full.
 *
 * - Every condition is worked out first, so a missing requester or tenant still
 *   throws here, naming the repository.
 * - "Treated as true" is `true`, never `undefined`: Drizzle's `or(x, undefined)`
 *   is `x`, which would lose rows.
 */
export function repositoryScope(
  table: PgTable,
  cfg: ScopeConfig,
  owner: string,
): SQL | undefined {
  const conditions = scopeConditions(table, cfg, owner);
  const applied = APPLIED.get(table);
  if (applied === undefined || applied.requester !== tryGetRequester()) return allOf(conditions);
  const own = conditions.filter(({ axis }) => !SAME_CONDITION[axis](applied.scope, cfg));
  return own.length === 0 && conditions.length > 0 ? sql`true` : allOf(own);
}

/**
 * `scopeFilter`, shaped for a relation's predefined `where` — which takes a
 * `SQL`, not `SQL | undefined`. A config that resolves to nothing at runtime
 * (`user_tracking` read by a superuser) renders `true` rather than dropping the
 * relation's own join condition.
 *
 * This is the function the generated manifest calls, once per TRAVERSED
 * relation. A query with no include never invokes it (REL-2 §1.2).
 */
export function hopScope(table: PgTable, cfg: ScopeConfig, owner: string): SQL {
  return scopeFilter(table, cfg, owner) ?? sql`true`;
}

/**
 * The scope of an entity that declares none — every axis off. The manifest's
 * `SCOPES` map names it explicitly for every unscoped table, so an
 * ABSENT key is never read as "unscoped" (READ-1 §5.1): a table missing from the
 * map is a type error at `SCOPES.<table>`, not a silent no-filter.
 */
export const UNSCOPED: ScopeConfig = Object.freeze({
  tenantScoped: false,
  softDelete: false,
  userTracking: false,
});

/**
 * A {@link ScopeConfig} bound to the table it describes. The manifest emits every
 * table's scope as one (`SCOPES.<table>`, `<TABLE>_SCOPE`), so the table
 * a scope belongs to travels with it. The scoped client's `TableScopes` checks it
 * against the key it is under, so one table's scope under another's key is a compile
 * error; {@link scopeSql} compares it with the table it is given, when it is called.
 */
export type TableScope<T extends PgTable> = ScopeConfig & { readonly table: T };

/** Bind a scope to its table — what the manifest emits for every entity and junction table. */
export function tableScope<T extends PgTable>(table: T, cfg: ScopeConfig): TableScope<T> {
  // A manifest generated up to 0.37.1 says `enforcement` in every scope, and nothing does since. It builds them when it is
  // loaded, so this stops a process that builds no generated service too: a worker or a script, whose old link repositories
  // don't say what their ends are and would read every tenant's links.
  if ('enforcement' in cfg) refuseOlderGeneratedCode('The relations manifest');
  return Object.freeze({ ...cfg, table });
}

/**
 * A table, or an alias of it. An alias's type doesn't say what it is an alias of, so
 * this is as near as a type gets: anything with the table's columns. {@link scopeSql}
 * checks the rest when it is called.
 */
export type TableOrAlias<T extends PgTable> = PgTable & {
  readonly [K in keyof T['_']['columns']]: PgColumn;
};

/**
 * One table's scope as plain SQL, for a statement `db.query` can't write (SCOPE-1).
 * The manifest emits one per entity table, as `inScope.<table>`:
 *
 * ```ts
 * await db
 *   .select({ status: orders.status, lines: count(orderLines.id) })
 *   .from(orders)
 *   .leftJoin(orderLines, and(eq(orderLines.orderId, orders.id), inScope.order_lines(orderLines, 'OrderReport')))
 *   .where(inScope.orders(orders, 'OrderReport'))
 *   .groupBy(orders.status);
 * ```
 *
 * The root's scope goes in `where`, a joined table's in its `on`. The table is
 * required, so a self-join has to say which side it means: pass the alias. Another
 * table is refused, naming both: its rows are not what this scope describes.
 * `owner` names the reader in an error. The requester is read when this is called.
 *
 * In a hand-written `update` or `delete` it says which rows the statement can
 * reach, and that is all it does:
 *
 * - under `withAllTenants` it has no tenant filter, so a delete by id reaches any
 *   tenant's row, where a repository refuses the write;
 * - it leaves out soft-deleted rows, so a hand-written restore updates nothing.
 */
export function scopeSql<T extends PgTable>(
  scope: TableScope<T>,
): (table: TableOrAlias<T>, owner: string) => SQL {
  return (table, owner) => {
    const [given, own] = [sourceTable(table), sourceTable(scope.table)];
    if (given !== own) {
      throw new Error(
        `${owner}: inScope was given '${given}' for the scope of '${own}', which says nothing about its rows. ` +
          `Use the inScope entry of '${given}', or pass '${own}' or an alias of it.`,
      );
    }
    return hopScope(table, scope, owner);
  };
}

/** The database table behind a table or an alias of it, `schema.name`: an alias keeps the name it was made from. */
function sourceTable(table: PgTable): string {
  const { [ORIGINAL_NAME]: name, [SCHEMA]: schema } = table as unknown as Record<symbol, string | undefined>;
  return schema === undefined ? `${name}` : `${schema}.${name}`;
}

/** Where Drizzle keeps them on a table (`Table.Symbol`, left out of its types). */
const ORIGINAL_NAME = Symbol.for('drizzle:OriginalName');
const SCHEMA = Symbol.for('drizzle:Schema');

/**
 * Gone (SCOPE-1), and it does nothing: relations manifests generated up to 0.37.1 import the name, and without it the app
 * stops on a missing export instead of saying what to do. What stops such a process at load is {@link tableScope}: a manifest
 * only calls this inside a function. A root read is scoped by the client itself now.
 */
export function scopedRoot(): never {
  return refuseOlderGeneratedCode('scopedRoot');
}
