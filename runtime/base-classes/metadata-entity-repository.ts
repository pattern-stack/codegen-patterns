/**
 * MetadataEntityRepository<TEntity, TTable>
 *
 * Family-specific base for metadata entities (field values, field history, tags).
 * Adds entity-scoped lookups, type filtering, history ordering, and the batch upsert.
 *
 * Concrete repos extend this and declare their table + behaviors.
 */
import { eq, and, desc } from 'drizzle-orm';
import type { AnyRelations } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { BaseRepository, type ConflictKey } from './base-repository';
import { assertBaseOnlyKind } from './inheritance';
import { insertOnlyRefusal } from './versions';
import type { DrizzleTx } from '../types/drizzle';

export abstract class MetadataEntityRepository<
  TEntity,
  TTable extends PgTable,
  TRelations extends AnyRelations,
> extends BaseRepository<TEntity, TTable, TRelations> {
  /**
   * The uniques `upsertMany` may name, printed by the generator from the facts the table's own constraints print from:
   * each one's columns without the tenant's, and whether the rows with no tenant have an index of their own. A partial
   * one, one over an expression, a global one (`tenant: false`) and one over a `match:` column that can be empty are not
   * among them. Empty on a table that declares no other, and on a joined-table child, whose row is written with its base's.
   */
  protected readonly uniqueKeys: readonly ConflictKey[] = [];

  /**
   * On a family's base, the kinds that have a child table, each with the call that writes both rows. A row of one of
   * them, written here alone, would have no child, so `upsertMany` refuses it.
   */
  protected readonly childKinds: Readonly<Record<string, string>> = {};

  /**
   * Insert each row, or update the row already under its key, each with its own values (`upsertRows`, UPSERT-1).
   *
   * `conflictTarget` is the columns of one unique this table declares, in any order; leave the tenant column out, it is
   * added on a tenant-scoped repository. A row names every required column, and a value for each column of the key. On a
   * row that is there, a column the input doesn't name keeps its value, an explicit `null` clears it, and the row keeps
   * its user. The batch lands whole or not at all, in a savepoint of a caller's transaction: two batches on one
   * transaction go one after another.
   */
  async upsertMany(
    inputs: Array<Partial<TEntity>>,
    conflictTarget: ReadonlyArray<keyof TTable['_']['columns'] & string>,
    tx?: DrizzleTx,
  ): Promise<TEntity[]> {
    // It returns rows and not which it added, so a caller would never learn that a row already there kept its own values.
    const { insertOnly } = this.behaviors;
    if (insertOnly !== undefined) throw insertOnlyRefusal(insertOnly, `updated by an upsert on (${conflictTarget.join(', ')})`);
    const key = this.uniqueKeyOf(conflictTarget);
    for (const input of inputs) assertBaseOnlyKind(this.entityName, this.insertedKind(input), this.childKinds);
    return (await this.upsertRows(inputs, key, tx)).map(({ row }) => row);
  }

  private uniqueKeyOf(columns: readonly string[]): ConflictKey {
    const key = this.uniqueKeys.find(
      ({ conflictTarget: own }) => own.length === columns.length && own.every((name) => columns.includes(name)),
    );
    if (key !== undefined) return key;
    const list = (names: readonly string[]) => `(${names.join(', ')})`;
    throw new Error(
      `${this.constructor.name}.upsertMany: ${list(columns)} is not a unique it can upsert on. ` +
        (this.uniqueKeys.length === 0
          ? 'It has none. '
          : `Those it can: ${this.uniqueKeys.map(({ conflictTarget }) => list(conflictTarget)).join(', ')}` +
            (this.behaviors.tenantScoped ? ', each within the tenant. ' : '. ')) +
        "Never one: a unique with a 'where:', an expression, 'tenant: false' or a 'match:' column that can be empty, one that " +
        "does not name the owner of a row under a version, and any of a joined-table child, which upsertByNaturalKey writes with its base.",
    );
  }

  /**
   * Find metadata by entity ID and entity type (compound lookup).
   */
  async findByEntityIdAndType(entityId: string, entityType: string): Promise<TEntity[]> {
    const rows = await this.baseQuery(
      and(
        eq(this.col('entityId'), entityId),
        eq(this.col('entityType'), entityType),
      ),
    );
    return rows as TEntity[];
  }

  /**
   * List all metadata records for an entity.
   */
  async listByEntityId(entityId: string): Promise<TEntity[]> {
    const rows = await this.baseQuery(eq(this.col('entityId'), entityId));
    return rows as TEntity[];
  }

  /**
   * List metadata history for an entity, ordered by validFrom descending.
   */
  async listHistoryByEntityId(entityId: string): Promise<TEntity[]> {
    const rows = await this.baseQuery(eq(this.col('entityId'), entityId))
      .orderBy(desc(this.col('validFrom')));
    return rows as TEntity[];
  }
}
