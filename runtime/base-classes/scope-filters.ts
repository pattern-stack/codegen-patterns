/**
 * The scope predicate, for ONE table — REL-2 (#587) §3.
 *
 * A nested read that filters the root by tenant and then joins a child table
 * unfiltered is a cross-tenant read path wearing a type signature. The rule this
 * file exists to make structural is charter I3: *the root and every hop of an
 * include tree carry the same guards, built by the same function.*
 *
 * Three call sites, one implementation:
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
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

import { column } from './table-columns';
import {
  CrossUserWriteError,
  getTenantId,
  MissingUserIdError,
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
};

/**
 * The owner-row half of a part's scope: `EXISTS (SELECT 1 FROM <owner> WHERE
 * <owner>.id = <part>.<key> AND <the owner's own scope>)`. `scope` is the owner's
 * whole scope without its tenant axis — the part's tenant column is pinned to the
 * owner's by the composite key (PART-1's tenant pin) — so it carries the owner's
 * own `baseScope` / `ownerScope`, and a chain is one nested `EXISTS` per level.
 */
export interface OwnerScope {
  /** The owner's table, as exported from the generated schema. */
  table: PgTable;
  /** The part's key column's property key, e.g. `'workOrderId'`. */
  key: string;
  /** The owner's scope, its tenant axis off. */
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
       * `tenant_id` column, `'organizationId'` for `organization_id`.
       */
      tenantColumn: string;
    }
  | { tenantScoped: false; tenantColumn?: undefined };

/** A config with nothing on — no predicate, no `where` emitted for it. */
export function isUnscoped(cfg: ScopeConfig): boolean {
  return (
    !cfg.tenantScoped &&
    !cfg.softDelete &&
    !cfg.userTracking &&
    cfg.baseScope === undefined &&
    cfg.ownerScope === undefined &&
    cfg.ends === undefined
  );
}

/**
 * A scope with its lifecycle guards off — what a by-id WRITE applies
 * (`BaseRepository.scopeConfigFor` with no guards): `softDelete` off here and at
 * every level below it (a child's base, an owner chain, a link's ends); the user
 * and tenant axes stay. So an `update` / `delete` of a part whose owner is
 * soft-deleted still matches the part, as one of a child whose base is
 * soft-deleted does.
 */
export function withoutLifecycle(cfg: ScopeConfig): ScopeConfig {
  const { baseScope, ownerScope, ends } = cfg;
  return {
    ...cfg,
    softDelete: false,
    ...(baseScope === undefined ? {} : { baseScope: { ...baseScope, scope: withoutLifecycle(baseScope.scope) } }),
    ...(ownerScope === undefined ? {} : { ownerScope: { ...ownerScope, scope: withoutLifecycle(ownerScope.scope) } }),
    ...(ends === undefined ? {} : { ends: ends.map((end) => ({ ...end, scope: withoutLifecycle(end.scope) })) }),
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
    if (ctx.userId === undefined) throw new MissingUserIdError(owner);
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
 * `user_tracking`-only base or owner read by a superuser, or a by-id write that
 * turned the lifecycle off — {@link withoutLifecycle}).
 *
 * The subquery names the followed table by its real name, the innermost FROM
 * entry, so it holds when the outer query is aliased (RQBv2's `"d0"`); R-rules
 * and P2/P3 keep a chain from naming one table twice.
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
 * The full scope predicate for one table: soft-delete, then the user axis, then
 * the tenant axis, then (for an inheriting child) the base row's own scope, then
 * (for a part) the owner row's, then (for a link) each end's.
 * `undefined` when nothing applies.
 *
 * Conjunct order is fixed (and asserted) so the SQL a query renders is stable
 * whichever of the three call sites built it.
 */
export function scopeFilter(
  table: PgTable,
  cfg: ScopeConfig,
  owner: string,
): SQL | undefined {
  const conditions: SQL[] = [];

  if (cfg.softDelete) conditions.push(isNull(column(table, 'deletedAt', owner)));

  if (cfg.userTracking) {
    const user = userScopePredicateFor(table, owner);
    if (user) conditions.push(user);
  }

  const tenant = tenantAxisPredicate(table, cfg, owner);
  if (tenant) conditions.push(tenant);

  // A child's base row joins on the child's own id (one id across the family).
  const inherited = cfg.baseScope && followedRowPredicate(table, cfg.baseScope, 'id', owner);
  if (inherited) conditions.push(inherited);

  // A part's owner row joins on the part's key.
  const owned = cfg.ownerScope && followedRowPredicate(table, cfg.ownerScope, cfg.ownerScope.key, owner);
  if (owned) conditions.push(owned);

  // A link's ends join on its two keys.
  for (const end of cfg.ends ?? []) {
    const inScope = followedRowPredicate(table, end, end.key, owner);
    if (inScope) conditions.push(inScope);
  }

  if (conditions.length === 0) return undefined;
  if (conditions.length === 1) return conditions[0];
  return and(...conditions);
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
 * a scope belongs to travels with it in the TYPE: {@link scopedRoot} infers its
 * table from it, and handing one table's scope to another table's query is a
 * compile error rather than a wrong posture (READ-1 §5.2).
 */
export type TableScope<T extends PgTable> = ScopeConfig & { readonly table: T };

/** Bind a scope to its table — what the manifest emits for every entity and junction table. */
export function tableScope<T extends PgTable>(table: T, cfg: ScopeConfig): TableScope<T> {
  return Object.freeze({ ...cfg, table });
}

/**
 * The ROOT half of a scoped read, for code that calls `db.query.<table>`
 * itself rather than going through a generated repository (READ-1 §5.2, #843).
 *
 * The relations manifest scopes every HOP of such a read; nothing scopes its
 * root. AND this into the root `where` — through the manifest's
 * `rootScope.<table>(owner)`, which is this over `SCOPES.<table>`:
 *
 * ```ts
 * await db.query.accounts.findMany({
 *   where: { AND: [{ id: { in: ids } }, rootScope.accounts('AccountLoader')] },
 * });
 * ```
 *
 * It takes a {@link TableScope}, never a bare `ScopeConfig`: `T` is the scope's
 * own table, so the `RAW` callback only fits that table's query.
 *
 * It is `hopScope` shaped as a filter — the same `scopeFilter` a repository's
 * root and every manifest hop use — and it renders against the handle RQBv2
 * passes the callback, i.e. the aliased root.
 */
export function scopedRoot<T extends PgTable>(
  scope: TableScope<T>,
  owner: string,
): { RAW: (table: T) => SQL } {
  return { RAW: (table: T) => hopScope(table, scope, owner) };
}
