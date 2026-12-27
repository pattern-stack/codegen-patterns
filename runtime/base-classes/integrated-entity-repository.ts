/**
 * IntegratedEntityRepository<TEntity, TTable, TIntegrationWrite, TIntegrationProjection>
 *
 * Family-specific base for Integrated entities (contacts, accounts, opportunities).
 * Adds external ID lookups and the generic inbound-integration write surface (canonical→Drizzle upsert + provider-scoped FK resolution +
 * EAV dual-write seam), driven by the concrete repo's `integrationConfig`.
 *
 * `TTable` is the concrete `pgTable(...)` type (REL-0); the write/projection
 * params default to the entity, so a non-integrated subclass names only the
 * first two. `pattern: Integrated` repos declare all four plus `integrationConfig`.
 */
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { AnyRelations } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { DrizzleTx } from '../types/drizzle';
import { BaseRepository } from './base-repository';
import { OutOfScopeWriteError } from './inheritance';
import { ownerOfNew, tableScope, tenantAxisPredicate, USER_KEY, type TableScope } from './scope-filters';
import { column } from './table-columns';
import { CrossTenantWriteError, tryGetRequester } from './tenant-context';
import type {
  IntegrationFkLookup,
  IntegrationFkResolver,
  IntegrationLocalFk,
  IntegrationUpsertConfig,
} from './integration-upsert-config';

/** What a resolver's lookup reads: the query, the resolver, this repository's own table and scope, and the identity. */
interface FkLookupQuery {
  db: DrizzleTx;
  fk: IntegrationFkResolver;
  /** Names the resolver in every refusal. */
  owner: string;
  self: TableScope<PgTable>;
  /** `(provider, external_id)` equals the write's, in the caller's tenant, on the scope's table. */
  identity: (on: TableScope<PgTable>) => SQL;
}

/** What a resolver's config names, by key; a hand-written config that leaves it out is refused by name. */
function named<K extends 'ref' | 'via'>(q: FkLookupQuery, key: K): NonNullable<IntegrationFkResolver[K]> {
  const value = q.fk[key];
  if (value === undefined) throw new Error(`${q.owner}: a '${q.fk.lookup}' lookup needs '${key}'`);
  return value as NonNullable<IntegrationFkResolver[K]>;
}

/** The id of the row with that identity, on one table. */
const byIdentity = (q: FkLookupQuery, on: TableScope<PgTable>) =>
  q.db.select({ id: column(on.table, 'id', q.owner) }).from(on.table).where(q.identity(on)).limit(1);

/**
 * How each lookup finds the parent's id, one row per `IntegrationFkResolver.lookup` (the generator's `PARENT_KEYS`
 * names the same lookups). All three ask what the upsert's own conflict target asks, which row is this identity in this
 * tenant (IDENT-1), so a parent only another tenant has is unresolved, exactly as one nobody has.
 */
const FK_LOOKUPS: Record<IntegrationFkLookup, (q: FkLookupQuery) => Promise<Array<{ id: unknown }>>> = {
  self: (q) => byIdentity(q, q.self),
  parent: (q) => byIdentity(q, named(q, 'ref')),
  // A family child's parent: resolved on its base's (provider, external_id), the id read through the child's own
  // table, so another kind's row (or a base row with no child) is unresolved, not an id the FK would refuse. The base's
  // tenant is the child's: a composite key pins the two.
  base: (q) => {
    const base = named(q, 'ref');
    const child = named(q, 'via');
    return q.db
      .select({ id: column(child, 'id', q.owner) })
      .from(base.table)
      .innerJoin(child, eq(column(child, 'id', q.owner), column(base.table, 'id', q.owner)))
      .where(q.identity(base))
      .limit(1);
  },
};

export abstract class IntegratedEntityRepository<
  TEntity,
  TTable extends PgTable,
  TRelations extends AnyRelations,
  TIntegrationWrite = Partial<TEntity>,
  TIntegrationProjection = TEntity,
> extends BaseRepository<TEntity, TTable, TRelations> {
  /**
   * Declarative integration write surface. Concrete (`pattern: Integrated`) repositories
   * declare this — the template emits it from the entity's fields + FKs.
   */
  protected abstract readonly integrationConfig: IntegrationUpsertConfig;

  /**
   * Find a single entity by its external CRM identifier.
   */
  async findByExternalId(externalId: string): Promise<TEntity | null> {
    const rows = await this.baseQuery(eq(this.col('externalId'), externalId))
      .limit(1);
    return (rows[0] as TEntity) ?? null;
  }

  /**
   * Find multiple entities by external CRM identifiers.
   */
  async findManyByExternalIds(externalIds: string[]): Promise<TEntity[]> {
    if (externalIds.length === 0) return [];
    const rows = await this.baseQuery(inArray(this.col('externalId'), externalIds));
    return rows as TEntity[];
  }

  // ==========================================================================
  // Inbound integration (#374) — canonical→Drizzle write + provider-scoped FK
  // resolution + EAV dual-write seam, all inside a SINGLE transaction.
  // Driven entirely by `this.integrationConfig`; the per-entity shape lives there.
  // ==========================================================================

  /**
   * Upsert ONE entity by its `(provider, externalId)` identity, in a single
   * transaction:
   *   1. resolve each `integrationConfig.fkResolvers` FK (provider-scoped). Strict
   *      resolvers throw on unresolved; non-strict leave the column null. Each
   *      `localFks` column is taken from the write as given (strict: throw when absent).
   *   2. insert-or-update the canonical columns via `onConflictDoUpdate` on the
   *      `conflictTarget`. Resolved FKs are only written into `set` when
   *      non-null this run (no-clobber).
   *   3. EAV dual-write of `write.fields` via `writeCustomFields` when
   *      `integrationConfig.eav` and the bag is non-empty (same tx).
   *
   * Idempotent: a second call with the same identity updates in place. Returns
   * the canonical projection (so the orchestrator records `local_id`). A write
   * with no identity is refused before any statement: an empty one never
   * conflicts, so it would insert a new row on every run.
   *
   * A user-tracked row belongs to the user the write names (`userId`), else the
   * acting one; a job acts for nobody, so a write that names none is refused
   * there before any statement. A conflicting row keeps its owner, one that has
   * none yet (it was synced before its owner was) gets the write's, and one the
   * caller can't write throws `OutOfScopeWriteError` (USER-1).
   *
   * @param write     canonical fields + parent external ids + custom-field bag
   * @param provider  adapter/provider label persisted + used to scope lookups
   * @param tx        optional outer transaction; when omitted we open our own
   */
  async integrationUpsertOne(
    write: TIntegrationWrite,
    provider: string,
    tx?: DrizzleTx,
  ): Promise<TIntegrationProjection> {
    const cfg = this.integrationConfig;
    const w = write as Record<string, unknown>;
    const self = this.constructor.name;
    const empty = !w['externalId'] ? 'externalId' : !provider ? 'provider' : null;
    if (empty !== null) {
      throw new Error(
        `${self}.integrationUpsertOne: a synced row needs an identity: '${empty}' is empty. Nothing was written.`,
      );
    }
    // A `belongs_to` onto a synced user names the owner by its external id: `resolveFk` answers for that one.
    const userByFk = cfg.fkResolvers.some((fk) => fk.column === USER_KEY);
    const owned =
      this.behaviors.userTracking && !userByFk
        ? { [USER_KEY]: ownerOfNew(w[USER_KEY] as string | null | undefined, self) }
        : {};

    const run = async (db: DrizzleTx): Promise<TIntegrationProjection> => {
      // 1. FK resolution (provider-scoped). Strict → throw; else opportunistic null.
      const resolvedFks: Record<string, string | null> = {};
      for (const fk of cfg.fkResolvers) {
        resolvedFks[fk.column] = await this.resolveFk(db, fk, w[fk.writeKey], provider);
      }
      // A parent that is not integrated is named by its local id, written as given: an absent key is left out (the
      // column is left alone), an explicit null clears it.
      const localFks: Record<string, string | null> = {};
      for (const fk of cfg.localFks) {
        const id = this.localFk(fk, w[fk.column] as string | null | undefined);
        if (id !== undefined) localFks[fk.column] = id;
      }

      // 2. Canonical → Drizzle insert-or-update by the conflict target.
      const now = new Date();
      const copyThrough: Record<string, unknown> = {};
      for (const col of cfg.writeColumns) copyThrough[col] = w[col];

      // `deriveColumns`: a `match:` column is a copy of a parent's column, filled in this statement (RFC-0006 §2.4).
      const values: Record<string, unknown> = this.deriveColumns(this.stampScope({
        externalId: w['externalId'],
        provider,
        ...owned,
        ...copyThrough,
        ...resolvedFks,
        ...localFks,
        // `createdAt` is stamped here, not left to the column's `DEFAULT now()`:
        // on a `timestamp without time zone` column (#845) that default stores
        // the SESSION zone's wall time, while a JS Date is written as UTC. It is
        // not in `set`, so a conflicting row keeps its original value.
        ...(this.behaviors.timestamps ? { createdAt: now, updatedAt: now } : {}),
      }), 'create');

      // `set` excludes the identity (externalId/provider) AND the tenant and user
      // columns, which are never in `writeColumns` — a conflicting row's tenant
      // is never rewritten, nor an owner it has. Resolved FKs are only written when non-null this run — never
      // clobber a previously resolved parent with null on a later run that
      // dropped the ref.
      const written: Record<string, unknown> = {
        ...copyThrough,
        ...(this.behaviors.timestamps ? { updatedAt: now } : {}),
      };
      for (const fk of cfg.fkResolvers) {
        if (resolvedFks[fk.column] !== null) written[fk.column] = resolvedFks[fk.column];
      }
      // A local key is the change's own statement about the parent: written when present, null included.
      Object.assign(written, localFks);
      // A foreign key this run resolved re-derives the `match:` column that follows it (and only then).
      const set = this.deriveColumns(written, 'update');
      // Belt-and-braces (#715): whatever a hand-written config lists, the
      // upsert `set` never carries the tenant column, and never moves a row to another user.
      if (this.behaviors.tenantScoped) delete set[this.tenantColumn];
      if (this.behaviors.userTracking) {
        const user = this.col(USER_KEY);
        set[USER_KEY] = sql`coalesce(${user}, excluded.${sql.identifier(user.name)})`;
      }
      await this.assertFollowedReadable(values, db, { lifecycle: false });

      const rows = await db
        .insert(this.tableRef)
        .values(values)
        .onConflictDoUpdate({
          ...this.conflictTarget(cfg, values),
          set,
          // A conflict writes a row that exists, so it carries what `update` does: the scope, lifecycle off.
          setWhere: this.scopeAnd(),
        })
        .returning();
      if (rows.length === 0) throw new OutOfScopeWriteError(self);

      const saved = rows[0] as Record<string, unknown>;

      // 3. EAV dual-write seam — same tx. No-op unless the entity opts in.
      const fields = w['fields'] as Record<string, unknown> | undefined;
      if (cfg.eav && fields && Object.keys(fields).length > 0) {
        await this.writeCustomFields(
          db,
          saved['id'] as string,
          saved[USER_KEY] as string,
          fields,
        );
      }

      return this.toProjection(saved as TEntity);
    };

    return tx ? run(tx) : this.db.transaction((t) => run(t));
  }

  /**
   * Canonical-projected lookup by external id (differ-ready). Returns `null`
   * when no local row exists. Provider-scoped so a HubSpot id can't match a
   * Salesforce row.
   */
  async findByExternalIdProjected(
    externalId: string,
    provider: string,
  ): Promise<TIntegrationProjection | null> {
    const rows = await this.db
      .select()
      .from(this.tableRef)
      // `scopeAnd` WITHOUT `{ softDelete }` — the differ must still see a
      // soft-deleted row to decide what changed — but WITH the user and tenant
      // guards, which a raw statement would otherwise skip entirely.
      .where(
        this.scopeAnd(
          and(
            eq(this.col('provider'), provider),
            eq(this.col('externalId'), externalId),
          ),
        ),
      )
      .limit(1);
    const row = rows[0] as TEntity | undefined;
    return row ? this.toProjection(row) : null;
  }

  /**
   * Integration "delete" by external id, provider-scoped. When `softDelete: true`,
   * sets `deletedAt`. When `softDelete: false`, tombstone-by-clearing: null out
   * `external_id`/`provider` so the row no longer matches future inbound
   * changes while preserving local-id references. Returns `{ id }` or `null`.
   */
  async softDeleteByExternalId(
    externalId: string,
    provider: string,
    tx?: DrizzleTx,
  ): Promise<{ id: string } | null> {
    // Same class as `delete()` by id: inside `withAllTenants()` the tenant
    // predicate is dropped, so this would tombstone whichever tenant owns that
    // `(provider, external_id)`. A sync that means to act on a tenant must say
    // which one, with `withTenantScope`.
    this.assertTenantWritable('softDeleteByExternalId');
    const db = this.runner(tx);
    const set = this.integrationConfig.softDelete
      ? { deletedAt: new Date(), updatedAt: new Date() }
      : { externalId: null, provider: null, updatedAt: new Date() };
    const rows = await db
      .update(this.tableRef)
      .set(set)
      .where(
        this.scopeAnd(
          and(
            eq(this.col('provider'), provider),
            eq(this.col('externalId'), externalId),
          ),
        ),
      )
      .returning({ id: this.col('id') });
    return rows[0] ? { id: rows[0].id as string } : null;
  }

  /**
   * Batch integration upsert — concretizes the former abstract stub. Delegates to
   * `integrationUpsertOne` per input inside one transaction. Inputs are raw partial
   * rows: provider is read from each input's own `provider` column; rows
   * missing `externalId`/`provider` are skipped.
   */
  async integrationUpsert(inputs: Array<Partial<TEntity>>): Promise<TEntity[]> {
    if (inputs.length === 0) return [];
    return this.db.transaction(async (tx) => {
      const out: TEntity[] = [];
      for (const input of inputs) {
        const rec = input as Record<string, unknown>;
        if (!rec['externalId'] || !rec['provider']) continue;
        const proj = await this.integrationUpsertOne(
          input as unknown as TIntegrationWrite,
          rec['provider'] as string,
          tx,
        );
        const id = (proj as Record<string, unknown>)['id'] as string;
        const row = await tx
          .select()
          .from(this.tableRef)
          .where(this.scopeAnd(eq(this.col('id'), id)))
          .limit(1);
        out.push(row[0] as TEntity);
      }
      return out;
    });
  }

  /**
   * The `ON CONFLICT` target for the row being written: the declared identity,
   * prefixed with the tenant column when this repository is tenant-scoped
   * (ADR-042 / TEN-1 §5.1; `tenantColumn`, #791).
   *
   * This is the write-side half of isolation, and the one `scopeAnd()` cannot
   * reach: an upsert's conflict target decides WHICH ROW gets updated before
   * any WHERE is considered. Without the prefix, tenant B's sync would UPDATE
   * tenant A's row whenever the two share an `external_id` — a cross-tenant
   * write, strictly worse than a read leak.
   *
   * The generated `integrationConfig.conflictTarget` already carries
   * the tenant column for a tenant-scoped entity (one declaration, per charter I1);
   * this method is the runtime backstop that makes a hand-written config safe
   * too, and it never double-prefixes.
   *
   * NULLs are distinct in the matching unique index, so that rows with no
   * identity never collide (IDENT-1). A row with no tenant would then never
   * conflict on it either, so where the tenant column can be empty the table has
   * a second index for those rows (`cfg.noTenantIndex`), and a write stamped with
   * no tenant targets that one.
   */
  protected conflictTarget(
    cfg: IntegrationUpsertConfig,
    values: Record<string, unknown>,
  ): { target: PgColumn[]; targetWhere?: SQL } {
    const columns = (keys: readonly string[]) => keys.map((key) => this.col(key));
    if (!this.behaviors.tenantScoped) return { target: columns(cfg.conflictTarget) };
    const identity = cfg.conflictTarget.filter((key) => key !== this.tenantColumn);
    return cfg.noTenantIndex === true && values[this.tenantColumn] === null
      ? { target: columns(identity), targetWhere: isNull(this.col(this.tenantColumn)) }
      : { target: columns([this.tenantColumn, ...identity]) };
  }

  /**
   * Project a raw row to the canonical differ shape — a generic pick over
   * `integrationConfig.projectionColumns`. Override only for synthesized projections
   * (e.g. junctions); entities use this verbatim.
   */
  protected toProjection(row: TEntity): TIntegrationProjection {
    const r = row as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const col of this.integrationConfig.projectionColumns) out[col] = r[col];
    return out as TIntegrationProjection;
  }

  /**
   * EAV dual-write seam (#374, live path lands in #124). No-op by default;
   * `eav: true` entities emit a concrete override that injects
   * `FieldValueService` and delegates to `upsertFieldsTransactional` so the
   * dual-write joins the same tx (`db`). Kept as an explicit hook so the base
   * stays portable (the FieldValueService dependency is eav-only).
   */
  protected async writeCustomFields(
    _db: DrizzleTx,
    _entityId: string,
    _userId: string,
    _fields: Record<string, unknown>,
  ): Promise<void> {
    // Intentionally empty until the entity opts into EAV.
  }

  /**
   * A local FK from the write, as given: the parent is not integrated, so the change names it by its local id.
   * `undefined` — the key is absent, leave the column alone; `null` — clear it (an empty string is no id either);
   * otherwise the id. A strict (NOT NULL) column refuses all but an id, naming the column.
   */
  private localFk(fk: IntegrationLocalFk, raw: string | null | undefined): string | null | undefined {
    if (raw) return raw;
    if (fk.strict) {
      throw new Error(
        `${this.constructor.name}.integrationUpsertOne: '${fk.column}' is required — its parent is not integrated, ` +
          `so the write carries the parent's local id (fill '${fk.column}' in the sink's buildWrite)`,
      );
    }
    return raw === undefined ? undefined : null;
  }

  /**
   * Resolve one FK from a parent external id (provider-scoped, in the caller's tenant), through the row of `FK_LOOKUPS`
   * its `lookup` names.
   * Strict resolvers throw when unresolved; non-strict return null. A null/absent write value short-circuits to null.
   */
  private async resolveFk(
    db: DrizzleTx,
    fk: IntegrationFkResolver,
    rawExternalId: unknown,
    provider: string,
  ): Promise<string | null> {
    const parentExternalId = rawExternalId as string | null | undefined;
    if (!parentExternalId) {
      if (fk.strict) {
        throw new Error(
          `${this.constructor.name}.integrationUpsertOne: missing required parent ` +
            `external id for '${fk.column}' (writeKey '${fk.writeKey}')`,
        );
      }
      return null;
    }
    const owner = `${this.constructor.name}.integrationConfig.fkResolvers['${fk.column}']`;
    const lookup = FK_LOOKUPS[fk.lookup];
    if (lookup === undefined) {
      throw new Error(`${owner}: lookup '${fk.lookup}' has no row; the rows are: ${Object.keys(FK_LOOKUPS).join(', ')}`);
    }
    const rows = await lookup({
      db,
      fk,
      owner,
      self: tableScope(this.tableRef, this.scopeConfigFor()),
      identity: (on) => {
        if (on.tenantScoped && tryGetRequester()?.tenantScope === 'all') {
          throw new CrossTenantWriteError(
            owner,
            'a parent cannot be named by its external id inside withAllTenants(): with the tenant filter dropped, ' +
              'one external id names a row in every tenant that has it',
          );
        }
        return and(
          eq(column(on.table, 'provider', owner), provider),
          eq(column(on.table, 'externalId', owner), parentExternalId),
          // The tenant, and neither the lifecycle nor the user: an identity is unique per tenant, a sync sees a
          // soft-deleted parent as the differ does, and the upsert of that parent asks for no user either.
          tenantAxisPredicate(on.table, on, owner),
        )!;
      },
    });
    const id = (rows[0]?.id as string | undefined) ?? null;
    if (id === null && fk.strict) {
      throw new Error(
        `${this.constructor.name}.integrationUpsertOne: unresolved parent ` +
          `'${parentExternalId}' (provider '${provider}') for '${fk.column}' — ` +
          `parent not integrated yet`,
      );
    }
    return id;
  }
}
