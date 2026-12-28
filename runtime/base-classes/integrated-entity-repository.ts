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
import { onceMore } from '../given-up';
import { inTransactionAgain } from './inheritance';
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { AnyRelations } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { DrizzleTx } from '../types/drizzle';
import { BaseRepository } from './base-repository';
import { assertBaseOnlyKind, EmptyKeyError } from './inheritance';
import { isTenantItself, ownerOfNew, tableScope, tenantAxisPredicate, USER_KEY, type TableScope } from './scope-filters';
import { column } from './table-columns';
import { CrossTenantWriteError, tryGetRequester } from './tenant-context';
import type {
  IntegrationFkLookup,
  IntegrationFkResolver,
  IntegrationLocalFk,
  IntegrationUpsertConfig,
} from './integration-upsert-config';
import { rowFor } from '../keyed-row';
import type { Found, SinkDelete } from './sink-delete';

/** What a delete at the source may do to the row it names. Each write is the repository's, over that one row. */
interface SyncDelete {
  /** Marks the row, if it isn't deleted yet. */
  mark(): Promise<{ id: unknown } | null>;
  remove(): Promise<{ id: unknown } | null>;
  /** Takes the identity off the row, which then no change finds. */
  unlink(): Promise<{ id: unknown } | null>;
}

/** What each `integration.sink.delete` does (SYNC-DELETE-1). `null`: no row changed, so nothing is logged or sent. */
const SINK_DELETES: Record<SinkDelete, (row: SyncDelete) => Promise<{ id: unknown } | null>> = {
  soft: (row) => row.mark(),
  hard: (row) => row.remove(),
  tombstone: (row) => row.unlink(),
  noop: async () => null,
};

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
   * caller can't write throws `OutOfScopeWriteError` (USER-1). On a family base, a
   * record that comes back as another kind is `KindMismatchError` (UPSERT-1), and
   * one whose kind has a table of its own is refused before any statement: a row
   * written here alone would have no child (`childKinds`).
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
    const empty = !w['externalId'] ? 'externalId' : !provider ? 'provider' : null;
    if (empty !== null) {
      throw new EmptyKeyError(this.entityName, this.col(empty).name, 'a synced row needs an identity', '');
    }
    assertBaseOnlyKind(this.entityName, this.insertedKind(w), this.childKinds);
    // A `belongs_to` onto a synced user names the owner by its external id: `resolveFk` answers for that one.
    const userByFk = cfg.fkResolvers.some((fk) => fk.column === USER_KEY);
    const owned =
      this.behaviors.userTracking && !userByFk
        ? { [USER_KEY]: ownerOfNew(w[USER_KEY] as string | null | undefined, this.constructor.name) }
        : {};

    const run = async (db: DrizzleTx): Promise<TIntegrationProjection> => {
      // 1. FK resolution (provider-scoped). Strict → throw; else opportunistic null.
      const resolvedFks: Record<string, string | null> = {};
      for (const fk of cfg.fkResolvers) {
        resolvedFks[fk.column] = await this.resolveFk(db, fk, w[fk.writeKey], provider, w['externalId'] as string);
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
      // Nor the kind: the guard below only lets a row of the same one through.
      if (this.discriminator !== null) delete set[this.discriminator];
      if (this.behaviors.userTracking) {
        const user = this.col(USER_KEY);
        set[USER_KEY] = sql`coalesce(${user}, excluded.${sql.identifier(user.name)})`;
      }
      // A row the source deleted comes back with the record; one a person deleted stays deleted (SYNC-DELETE-1). In the
      // statement itself, so it reads the row as it is when written.
      if (this.behaviors.softDelete) {
        set['deletedAt'] = sql`case when ${this.col('deletedAtSource')} is null then ${this.col('deletedAt')} else null end`;
        set['deletedAtSource'] = null;
      }
      await this.assertFollowedReadable(values, db, { lifecycle: false, current: this.matchedByUpsert(cfg, values), row: String(w['externalId']) });

      const conflict = this.conflictTarget(cfg, values);
      const rows = await db
        .insert(this.tableRef)
        .values(values)
        .onConflictDoUpdate({
          ...conflict,
          set: this.setOrNoOp(set),
          // A conflict writes a row that exists, so it carries what `update` does (the scope, lifecycle off), and the kind.
          setWhere: this.conflictGuard(conflict.targetWhere),
        })
        .returning();
      if (rows.length === 0) throw await this.upsertRefusal(db, [values], cfg);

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

    return inTransactionAgain(this.db, tx, run);
  }

  /**
   * Canonical-projected lookup by external id (differ-ready), with whether the row is deleted and who deleted it.
   * `null` when no local row exists. Provider-scoped so a HubSpot id can't match a Salesforce row.
   */
  async findByExternalIdProjected(
    externalId: string,
    provider: string,
  ): Promise<Found<TIntegrationProjection> | null> {
    const rows = await this.db
      .select()
      .from(this.tableRef)
      // `scopeAnd` WITHOUT `{ softDelete }` — the differ must still see a
      // soft-deleted row to decide what changed — but WITH the user and tenant
      // guards, which a raw statement would otherwise skip entirely.
      .where(this.syncedRow(externalId, provider))
      .limit(1);
    const row = rows[0] as TEntity | undefined;
    if (!row) return null;
    const { deletedAt, deletedAtSource } = row as { deletedAt?: Date | null; deletedAtSource?: Date | null };
    const deleted =
      !this.behaviors.softDelete || !deletedAt
        ? null
        : { at: deletedAt, by: deletedAtSource ? ('source' as const) : ('person' as const) };
    return { record: this.toProjection(row), deleted };
  }

  /** The row of an identity, deleted or not: the caller's tenant and user, without the lifecycle. */
  private syncedRow(externalId: string, provider: string, extra?: SQL): SQL | undefined {
    return this.scopeAnd(
      and(eq(this.col('provider'), provider), eq(this.col('externalId'), externalId), extra),
    );
  }

  /**
   * The source deleted the record: what `integrationConfig.delete` says is done to its row (`SINK_DELETES`), and
   * `{ id }` comes back, or `null` when no row changed, as for a delete that is read again.
   *
   * A real delete takes what `delete()` takes (parts, a family's rows, custom-field values), and is refused by the
   * database where a reference holds the row.
   */
  async deleteByExternalId(
    externalId: string,
    provider: string,
    tx?: DrizzleTx,
  ): Promise<{ id: string } | null> {
    // Same class as `delete()` by id: inside `withAllTenants()` the tenant
    // predicate is dropped, so this would delete whichever tenant owns that
    // `(provider, external_id)`. A sync that means to act on a tenant must say
    // which one, with `withTenantScope`.
    this.assertTenantWritable('deleteByExternalId');
    const db = this.runner(tx);
    const update = async (set: Record<string, unknown>, extra?: SQL) => {
      const rows = await db
        .update(this.tableRef)
        .set(set)
        .where(this.syncedRow(externalId, provider, extra))
        .returning({ id: this.col('id') });
      return rows[0] ?? null;
    };
    const row: SyncDelete = {
      mark: () => {
        const now = new Date();
        return update({ deletedAt: now, deletedAtSource: now, updatedAt: now }, isNull(this.col('deletedAt')));
      },
      // A row that is already deleted keeps its identity: without it, the source's next send would make a second row
      // of what a person deleted.
      unlink: () =>
        update(
          { externalId: null, provider: null, updatedAt: new Date() },
          this.behaviors.softDelete ? isNull(this.col('deletedAt')) : undefined,
        ),
      remove: async () => (await this.hardDelete(this.syncedRow(externalId, provider), tx)) as { id: unknown } | null,
    };
    const written = await onceMore(tx, () => rowFor('sink delete', SINK_DELETES, this.integrationConfig.delete)(row));
    return written ? { id: written.id as string } : null;
  }

  protected override deleteValues(): Record<string, unknown> {
    // A person's delete is nobody else's: a mark of the source that an undelete of the app's own left standing goes.
    return { ...super.deleteValues(), deletedAtSource: null };
  }

  protected override restoreValues(): Record<string, unknown> {
    // Whoever restores a row says it is there: what the sync wrote of the source goes with `deletedAt`.
    return { ...super.restoreValues(), deletedAtSource: null };
  }

  /**
   * Batch integration upsert — concretizes the former abstract stub. Delegates to
   * `integrationUpsertOne` per input inside one transaction. Inputs are raw partial
   * rows: provider is read from each input's own `provider` column; rows
   * missing `externalId`/`provider` are skipped.
   */
  async integrationUpsert(inputs: Array<Partial<TEntity>>): Promise<TEntity[]> {
    if (inputs.length === 0) return [];
    return inTransactionAgain(this.db, undefined, async (tx) => {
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
   *
   * A parent the caller can't read is not found (REF-2), so no refusal holds its local id, unless the row being synced
   * (`externalId`) names it already.
   */
  private async resolveFk(
    db: DrizzleTx,
    fk: IntegrationFkResolver,
    rawExternalId: unknown,
    provider: string,
    externalId: string,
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
        // The tenant itself is one row over all tenants, so there its external id names one (TEN-2).
        if (on.tenantScoped && !isTenantItself(on) && tryGetRequester()?.tenantScope === 'all') {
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
    let id = (rows[0]?.id as string | undefined) ?? null;
    if (id !== null) {
      const synced = and(eq(this.col('provider'), provider), eq(this.col('externalId'), externalId), this.scopeAnd());
      if ((await this.askFollowed({ [fk.column]: id }, db, { lifecycle: false, current: synced })).refused !== null) id = null;
    }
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
