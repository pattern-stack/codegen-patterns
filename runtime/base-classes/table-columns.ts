/**
 * Column access on a widened Drizzle table.
 *
 * Lifted out of `base-repository.ts` by REL-2 (#587) because the scope
 * predicates now need it too, and `scope-filters.ts` cannot import from
 * `base-repository.ts` — that file imports the predicates. One definition, two
 * consumers, no cycle.
 */
import { getColumns } from 'drizzle-orm';
import { getTableConfig, type PgColumn, type PgTable } from 'drizzle-orm/pg-core';
import { isEncrypted, type StoredKind } from './encrypted';

/**
 * Resolve a column by its camelCase key on any Drizzle table.
 *
 * Reads the table's column map via `getColumns` (1.0's replacement for the
 * deprecated `getTableColumns`) rather than string-indexing the table type:
 * under a consumer tsconfig's `noUncheckedIndexedAccess` the lookup is
 * `PgColumn | undefined`, so a missing column is a checked case rather than an
 * `undefined` handed to `eq()` / `isNull()` that renders wrong SQL or fails
 * later with an opaque error.
 *
 * `owner` names the repository (or the relation) in the error so the throw
 * points at the declaration that is wrong.
 */
export function column(table: PgTable, name: string, owner: string): PgColumn {
  if (!hasColumn(table, name)) {
    throw new Error(`${owner}: table has no column '${name}'`);
  }
  return getColumns(table)[name] as PgColumn;
}

/**
 * Whether `name` is one of the table's OWN column keys. An own-property test,
 * not a lookup: the column map is a plain object, so `getColumns(t)['toString']`
 * is `Object.prototype.toString` — truthy, and a "column" that renders as a bind
 * parameter (`order by $1`), silently ignored. A caller-supplied key
 * (`?sort_by=…`) must be asked through here.
 */
export function hasColumn(table: PgTable, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(getColumns(table), name);
}

/** The Postgres integer types a key may have: {@link keyOf} compares them as integers. */
const INTEGER_KEY_TYPES: ReadonlySet<string> = new Set([
  'smallint',
  'integer',
  'bigint',
  'smallserial',
  'serial',
  'bigserial',
]);

/**
 * The key a value of `column` is compared by: the database's spelling, not the caller's.
 *
 * Postgres PARSES an `in (…)` operand into the column's type, so several caller
 * spellings name one row, and the row comes back in the canonical one.
 * Comparing the caller's raw string against that would silently drop the row
 * (READ-1 review #2, R-2). So both sides are canonicalised by the column's type:
 *   - `uuid` — `'A0EEBC99-…'`, `'{a0eebc99-…}'` and the unhyphenated form all
 *     become the lowercase hyphenated form;
 *   - an integer type — `'7'`, `'07'` and the driver's `7` all become `'7'`;
 *   - anything else (`text`, `varchar`, …) — its text, case kept, as Postgres
 *     compares it.
 * A spelling this does not canonicalise makes a by-ids read THROW, never drop.
 */
export function keyOf(column: PgColumn, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  const type = column.getSQLType();
  if (type === 'uuid') {
    if (typeof value !== 'string') return value;
    const hex = value.replace(/[{}-]/g, '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(hex)) return value;
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  if (INTEGER_KEY_TYPES.has(type)) {
    const text = String(value).trim();
    return /^[+-]?\d+$/.test(text) ? BigInt(text).toString() : text;
  }
  return String(value);
}

const keyColumnsByTable = new WeakMap<PgTable, ReadonlySet<string>>();

/**
 * The keys of the columns another row's foreign key could reference: the primary key's, and every plain unique
 * constraint's or index's. Read from the table once.
 *
 * An `UPDATE` that changes one of them takes Postgres's `FOR UPDATE` lock on the row, and any other `UPDATE` the weaker
 * `FOR NO KEY UPDATE`. Postgres counts a unique index only when it is over plain columns with no `WHERE`, since only
 * that one can be a foreign key's target; so does this.
 */
export function keyColumns(table: PgTable): ReadonlySet<string> {
  const known = keyColumnsByTable.get(table);
  if (known) return known;
  const { columns, indexes, uniqueConstraints, primaryKeys } = getTableConfig(table);
  const names = new Set<string>([
    ...columns.filter((c) => c.primary || c.isUnique).map((c) => c.name),
    ...primaryKeys.flatMap((pk) => pk.columns.map((c) => c.name)),
    ...uniqueConstraints.flatMap((u) => u.columns.map((c) => c.name)),
  ]);
  for (const { config } of indexes) {
    if (!config.unique || config.where !== undefined) continue;
    const indexed = config.columns.map((c) => ('name' in c ? c.name : undefined));
    if (indexed.every((name) => name !== undefined)) for (const name of indexed) names.add(name!);
  }
  const keys = new Set(
    Object.entries(getColumns(table))
      .filter(([, c]) => names.has((c as PgColumn).name))
      .map(([key]) => key),
  );
  keyColumnsByTable.set(table, keys);
  return keys;
}

/** What a column stores, by the words Drizzle says it in (`string numeric`, `object date`); any other can be a ciphertext. */
const STORED_KINDS: Readonly<Record<string, StoredKind>> = {
  boolean: 'boolean',
  number: 'integer',
  bigint: 'integer',
  int64: 'integer',
  numeric: 'decimal',
  date: 'date',
  time: 'instant',
  timestamp: 'instant',
};

/**
 * Whether `key` of a row of `table` is an encrypted column ({@link isEncrypted}), which no event carries. A family child's
 * row is flat, so a key the table doesn't have is asked of its base's. The property and the column's own name both count:
 * they can differ in a table written by hand. A key neither table has (a row somebody widened by hand) can't say what it
 * stores, and its name alone decides.
 */
export function isEncryptedKey(table: PgTable, key: string): boolean {
  const holder = hasColumn(table, key) ? table : baseTables(table).find((base) => hasColumn(base, key));
  if (holder === undefined) return isEncrypted(key, 'string');
  const { name, dataType } = getColumns(holder)[key] as { name: string; dataType: string };
  const kind = dataType.split(' ').map((word) => STORED_KINDS[word]).find((k) => k !== undefined) ?? 'string';
  return isEncrypted(key, kind) || isEncrypted(name, kind);
}

const baseTablesByTable = new WeakMap<PgTable, readonly PgTable[]>();

/** The base of a joined-table child (`inherits:`, RFC-0006): what the child's own `id` refers to. Read from the table once. */
function baseTables(table: PgTable): readonly PgTable[] {
  const known = baseTablesByTable.get(table);
  if (known) return known;
  const { id } = getColumns(table);
  const bases = getTableConfig(table)
    .foreignKeys.map((fk) => fk.reference())
    .filter(({ columns }) => columns.some((c) => c.name === id?.name))
    .map(({ foreignTable }) => foreignTable);
  baseTablesByTable.set(table, bases);
  return bases;
}
