/**
 * Joined-table inheritance — the read helpers (RFC-0006 §3, §6; #875).
 *
 * A child entity (`inherits: communication`) is two rows sharing one id: the
 * base's and the child's. The generated repositories read them as ONE statement
 * on RQBv2 — the base is a relation, a child is a relation — and these two pure
 * functions shape the result. There is no second query path here: `columns`,
 * `with`, the scope and the one-statement rule all belong to the read that
 * produced the row.
 *
 * The WRITE half (RFC-0006 §4) lives here too: `splitByOwner`, `inSavepoint`, `inTransaction`,
 * `holdsInserted`, `assertBaseOnlyKind`, `fillDerivedColumns` and the errors the pair writes and the upserts throw, and
 * `baseRowsUnder`, which a hard delete of anything a child hangs under asks first (FAM-1). The write itself is the child
 * repository's generated `create` / `update` / `delete` / `upsertByNaturalKey`;
 * these are the pure parts those methods share.
 */

import { and, eq, is, isNull, SQL, sql } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { DrizzleClient, DrizzleTx } from '../types/drizzle';
import { refuseOlderGeneratedCode } from './read-surface';
import { tenantAxisPredicate, type TableScope } from './scope-filters';
import { column } from './table-columns';
import { CrossTenantDeleteError } from './tenant-context';
import { onceMore } from '../given-up';

/**
 * The row a flat read returns: the root minus its base relation, plus the base's columns.
 *
 * `K` is any key, not `keyof R`: a generated repository names it inside a generic
 * method (`MeetingFlat<W>`), where `R` is a deferred relational-query result and
 * `K extends keyof R` is TS2344 (measured). The conditional resolves once `R` is
 * concrete.
 */
export type Flattened<R, K extends PropertyKey> = Omit<R, K> & (K extends keyof R ? R[K] : never);

/**
 * Hoist a to-one relation's columns to the root. Pure; no query.
 *
 * `const flat = flattenBase(meeting, 'communication')` — `{ id, kind, title,
 * occurredAt, … }`. The base's columns win a name clash (there is none: R4
 * refuses a field both tables declare), and the base key itself is dropped.
 */
export function flattenBase<R extends Record<K, object>, K extends keyof R & string>(
  row: R,
  baseKey: K,
): Flattened<R, K> {
  const { [baseKey]: base, ...own } = row;
  return { ...own, ...base } as Flattened<R, K>;
}

/**
 * A base row was read for a kind that has a child table, but the child row is
 * missing: the base was inserted and the child never was. The database allows
 * it (the base is inserted first, RFC-0006 §2.2); the generated write path
 * prevents it and `findOrphans()` finds it. A read throws instead of returning a
 * half-typed row.
 */
export class OrphanBaseError extends Error {
  constructor(
    readonly id: string,
    readonly kind: string,
    readonly childKey: string,
  ) {
    super(
      `Orphan base row: ${id} has kind '${kind}', which has a child table, but no '${childKey}' row exists for it.`,
    );
    this.name = 'OrphanBaseError';
  }
}

/**
 * Narrow a base row read with its children to the discriminated union.
 *
 * `childKeyByKind` maps each kind that HAS a child table to the relation key the
 * read included it under (`{ meeting: 'meeting', email: 'email' }`). A base-only
 * kind is absent from the map and passes through bare. A kind in the map whose
 * child came back `null` (or absent) throws {@link OrphanBaseError}.
 *
 * "A null child is an orphan" is sound because R5 bars a child's own lifecycle axes, the child's tenant column is
 * pinned to its base's by a composite FK, and a base row whose child's owner is out of scope is out of scope itself
 * (`children`, FAM-2): a base row visible at the root always has its child visible at the hop.
 *
 * A child relation the read did not include (`findAllKinds({ kinds: ['meeting'] })`
 * joins only `meeting`) is never an orphan: the caller filtered to kinds it
 * joined, so every row's child key is present in the row.
 *
 * Pure: it does not read the database. The row's other children are removed so
 * each variant carries only its own kind's child.
 */
export function asKind<U>(
  row: object,
  discriminator: string,
  childKeyByKind: Readonly<Record<string, string>>,
): U {
  const record = row as Record<string, unknown>;
  const kind = record[discriminator];
  const out: Record<string, unknown> = { ...record };
  const ownChild = typeof kind === 'string' ? childKeyByKind[kind] : undefined;
  for (const childKey of Object.values(childKeyByKind)) {
    if (childKey !== ownChild) delete out[childKey];
  }
  if (ownChild !== undefined && (record[ownChild] === null || record[ownChild] === undefined)) {
    throw new OrphanBaseError(String(record['id']), String(kind), ownChild);
  }
  return out as U;
}

// ============================================================================
// Writes (RFC-0006 §4)
// ============================================================================

/**
 * An update tried to change a row's kind (RFC-0006 §4.1). A meeting does not
 * become an email: delete and create. The database refuses the same change for
 * any row that has a child (its own kind CHECK refuses what the kind FK carries
 * down); this names the cause, and refuses it for a base-only kind too.
 */
export class KindImmutableError extends Error {
  constructor(readonly entity: string) {
    super(`${entity}: 'kind' is immutable. A row does not change kind — delete it and create the other one.`);
    this.name = 'KindImmutableError';
  }
}

/**
 * An upsert found a row with that key under ANOTHER kind (RFC-0006
 * §4.2). The write is refused — nothing is updated, whether or not the caller
 * owns the transaction.
 */
export class KindMismatchError extends Error {
  constructor(
    readonly entity: string,
    readonly expectedKind: string,
    detail = 'a row with this key already exists under another kind',
  ) {
    super(`${entity}: ${detail} (expected kind '${expectedKind}'). Nothing was written.`);
    this.name = 'KindMismatchError';
  }
}

/**
 * A write through the BASE named a kind that has a child table (RFC-0006 §4.1).
 * Only the child's own create path writes both rows; the base alone would leave
 * an orphan (§2.2).
 */
export class KindRequiresChildError extends Error {
  constructor(
    readonly entity: string,
    readonly kind: string,
    readonly createPath: string,
  ) {
    super(`${entity}: kind '${kind}' has a child table. Create it through ${createPath}, which writes both rows.`);
    this.name = 'KindRequiresChildError';
  }
}

/**
 * An update named a column the database derives from a parent row (a `match:`
 * column, RFC-0006 §2.4 / M4) without changing the foreign key it is derived
 * from. The value is never client input.
 */
export class MatchColumnImmutableError extends Error {
  constructor(
    readonly entity: string,
    readonly column: string,
    readonly foreignKey: string,
  ) {
    super(
      `${entity}: '${column}' is derived from '${foreignKey}' and cannot be set. ` +
        `It follows '${foreignKey}': change that and the repository re-derives it.`,
    );
    this.name = 'MatchColumnImmutableError';
  }
}

/**
 * An upsert found the row its key names, but the ambient scope does not let this
 * caller write it: another user's row (`user_tracking`), a part of one (PART-2),
 * or a family's base row whose kind belongs to one (FAM-2). Nothing was written. There is no existing error for this: a scoped
 * `update()` simply matches no row and returns `undefined`, which an upsert's
 * `{ row, created }` result cannot express.
 */
export class OutOfScopeWriteError extends Error {
  constructor(readonly entity: string) {
    super(
      `${entity}: a row with this key exists but is outside the caller's scope (another tenant's, another user's, or one that belongs to such a row). ` +
        'Nothing was written.',
    );
    this.name = 'OutOfScopeWriteError';
  }
}

/**
 * Two rows of one batch upsert have the same key, so which one the row should end up as is not decided
 * (UPSERT-1). Nothing was written. Postgres is the judge of "the same": two spellings of one uuid are one key.
 */
export class RepeatedKeyError extends Error {
  constructor(
    readonly entity: string,
    readonly key: readonly string[],
    options?: { cause?: unknown },
  ) {
    super(`${entity}: two rows of the batch have the same (${key.join(', ')}). Nothing was written.`, options);
    this.name = 'RepeatedKeyError';
  }
}

/**
 * A row names an empty value in the key it is upserted on. Two empty values never collide (IDENT-1), so nothing would
 * ever conflict with it, and every run would insert another row (UPSERT-1; R11 is the same rule at generation).
 */
export class EmptyKeyError extends Error {
  constructor(
    readonly entity: string,
    readonly column: string,
    needs = 'an upsert needs its key',
    waysOut = `Give each row one. For a field, 'required: true' makes sure of it; or, when being empty is itself a value, declare ` +
      `its unique under 'unique_indexes:' with 'nulls_not_distinct: true', in place of 'unique: true'. `,
  ) {
    super(
      `${entity}: ${needs}: '${column}' is empty. Two empty values never collide, so every run would insert another row. ` +
        `${waysOut}Nothing was written.`,
    );
    this.name = 'EmptyKeyError';
  }
}

/**
 * A `unique: true` finder found two rows (UNIQUE-1). The unique is per person and per tenant, so a reader who sees several
 * people's or tenants' rows can meet one of each.
 */
export class SeveralRowsError extends Error {
  constructor(
    readonly repository: string,
    readonly finder: string,
  ) {
    super(
      `${repository}.${finder}: 'unique: true' says one row at most, and two fit. A reader who sees several people's or ` +
        `tenants' rows can meet one of each: run it as one person in one tenant, or add the column that tells them apart ` +
        `to 'by:'. If one person sees both, no unique in the database holds them to one: declare it under 'unique_indexes:'.`,
    );
    this.name = 'SeveralRowsError';
  }
}

/** The one row of a `unique: true` finder that read up to two, or `null`; two is {@link SeveralRowsError}. */
export function atMostOne<T>(rows: readonly T[], repository: string, finder: string): T | null {
  if (rows.length > 1) throw new SeveralRowsError(repository, finder);
  return rows[0] ?? null;
}

/**
 * Split a flat input into the base's slice and the child's. Pure.
 *
 * `baseKeys` are the base table's column keys. A key the base owns goes to
 * `base` (`id`, the kind and the tenant column too: the child carries those as
 * copies the base row supplies, so they are never written from the input).
 * Every other key is the child's own. An `undefined` value is dropped: it is an
 * absent key, not an instruction to clear.
 */
export function splitByOwner<T extends object>(
  input: T,
  baseKeys: ReadonlySet<string>,
): { base: Partial<T>; own: Partial<T> } {
  const base: Record<string, unknown> = {};
  const own: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    (baseKeys.has(key) ? base : own)[key] = value;
  }
  return { base: base as Partial<T>, own: own as Partial<T> };
}

/**
 * Join the caller's transaction when one is passed, otherwise open one. A `delete`
 * has it, a pair's and one that takes base rows with it (FAM-1): each reads, and
 * then writes once. A write that a caller may catch halfway and go on from needs
 * {@link inSavepoint}.
 */
export function inTransaction<T>(
  db: DrizzleClient,
  tx: DrizzleTx | undefined,
  fn: (tx: DrizzleTx) => Promise<T>,
): Promise<T> {
  return tx ? fn(tx) : db.transaction((t) => fn(t as unknown as DrizzleTx));
}

/**
 * The rule of a write that is several statements (a child's row and its base's):
 * a transaction, or a savepoint of the caller's. All of it lands or none does,
 * also for a caller that catches the error and goes on.
 *
 * Writes on one transaction go one after another, never in parallel: every
 * savepoint at one depth has the same name, so undoing one undoes the rows that
 * others wrote beside it, after they were reported as saved.
 */
export function inSavepoint<T>(
  db: DrizzleClient,
  tx: DrizzleTx | undefined,
  fn: (tx: DrizzleTx) => Promise<T>,
): Promise<T> {
  return (tx ?? db).transaction((t) => fn(t as unknown as DrizzleTx));
}

/**
 * {@link inTransaction} and {@link inSavepoint} for a repository's own statements: in a transaction opened here they run
 * once more when Postgres gives it up (`onceMore`, RETRY-1). `fn` may run twice, so it holds statements and nothing that
 * leaves the database. The two above run once, whatever is in them.
 */
export function inTransactionAgain<T>(db: DrizzleClient, tx: DrizzleTx | undefined, fn: (tx: DrizzleTx) => Promise<T>): Promise<T> {
  return onceMore(tx, () => inTransaction(db, tx, fn));
}

export function inSavepointAgain<T>(db: DrizzleClient, tx: DrizzleTx | undefined, fn: (tx: DrizzleTx) => Promise<T>): Promise<T> {
  return onceMore(tx, () => inSavepoint(db, tx, fn));
}

/**
 * What an insert put in this column: the value it carried, or for a key left out (`undefined`) the column's default,
 * `null` with none. A default that is an expression (`now()`) is cast to the column's type, as Postgres casts it on the
 * way in: a `date` column holds the day, and `now()` is a moment.
 */
export function insertedValue(column: PgColumn, value: unknown): unknown {
  if (value !== undefined) return value;
  const fallback: unknown = column.default;
  return is(fallback, SQL) ? sql`cast(${fallback} as ${sql.raw(column.getSQLType())})` : (fallback ?? null);
}

/**
 * "This column holds what the insert carried", for the one read behind a refused upsert: which row did its key hit? A
 * key left out went in as the column's default ({@link insertedValue}), and an empty one is matched with `IS NULL`, because
 * `= NULL` matches no row.
 */
export function holdsInserted(column: PgColumn, value: unknown): SQL {
  const inserted = insertedValue(column, value);
  return inserted === null ? isNull(column) : eq(column, inserted);
}

/**
 * The mark a child's pair write passes to its base's repository (`create` /
 * `upsertByNaturalKey`) to say "the child owns this write": the base then does
 * not refuse the child's own kind. A write that does not carry it is a write
 * through the base (RFC-0006 §4.1).
 */
export const PAIR_WRITE: unique symbol = Symbol('pair-write');
/**
 * {@link PAIR_WRITE}, and the base row is written though nothing of it differs: a child's `upsertByNaturalKey` that
 * changed only the child, so the pair's times, which are the base's, move as an update of it would move them (IMPORT-1).
 */
export const PAIR_TOUCH: unique symbol = Symbol('pair-touch');
export type PairWrite = typeof PAIR_WRITE | typeof PAIR_TOUCH;

/**
 * Refuse a write through a BASE that names a kind with a child table
 * (RFC-0006 §4.1): `createPathByKind` maps each such kind to the create path
 * that writes both rows. A base-only kind (absent from the map) passes, and so
 * does a child's own pair write (`via === PAIR_WRITE`). The base repository is
 * the one owner of this rule — the service keeps no copy.
 */
export function assertBaseOnlyKind(
  entity: string,
  kind: unknown,
  createPathByKind: Readonly<Record<string, string>>,
  via?: PairWrite,
): void {
  if (via === PAIR_WRITE || via === PAIR_TOUCH) return;
  if (typeof kind === 'string' && Object.prototype.hasOwnProperty.call(createPathByKind, kind)) {
    throw new KindRequiresChildError(entity, kind, createPathByKind[kind]!);
  }
}

// ============================================================================
// Hard deletes that cascade to a child (FAM-1)
// ============================================================================

/**
 * One step down from a deleted row, as the relations manifest prints it (`CASCADES`): the database takes the rows of
 * `to` whose `key` names that row. `base` is set when those rows are family children: the table whose row, under the same
 * id, the database leaves behind.
 */
export interface CascadeStep {
  readonly to: string;
  readonly key: string;
  readonly base?: string;
}

/** What a repository's hard delete walks: its own table, the manifest's `CASCADES`, and `SCOPES` for each table's handle. */
export interface CascadeWalk {
  readonly from: string;
  readonly steps: Readonly<Record<string, readonly CascadeStep[]>>;
  readonly tables: Readonly<Record<string, TableScope<PgTable>>>;
}

/** `<col> = any($1)`: the ids as ONE array parameter, so a wide cascade meets no parameter limit. */
function isOneOf(col: PgColumn, ids: readonly unknown[]): SQL {
  return sql`${col} = any(${sql.param(ids)})`;
}

/** One table's base rows that a hard delete has to take itself: `delete(table).where(where)`. */
export interface BaseRows {
  readonly table: PgTable;
  readonly id: PgColumn;
  readonly where: SQL;
}

/**
 * Lock, and return, the base row of every family child the delete of `id` is about to cascade to (FAM-1), one entry per
 * base table. It deletes nothing: the caller deletes these and its own row, in ONE statement. Any of THOSE rows may point
 * at any other (a roll at its cover, one base row at another), `restrict` by default, so no order of separate statements is
 * right for every model; Postgres checks a key between two of them once both are gone. It promises no such thing for a row
 * that leaves only by a cascade of the statement: a part of one base row that points at another base row, `restrict` or
 * `no action`, can still refuse the delete, depending on which base row Postgres takes first.
 *
 * A child's key points at its base, never the other way, so a cascade that reaches the child by a key of its own leaves
 * the base row orphaned. This walks the cascading keys down from the row and collects those base rows. Runs in the
 * caller's transaction, with the caller's row already locked `FOR UPDATE`.
 *
 *  - **Every row met is locked before what hangs under it is read**, so a row added meanwhile either is seen or fails its
 *    foreign key. A base row is locked before its child, the order the child's own delete locks them in (base, then its
 *    cascade), and the rows of one table in id order: otherwise two deletes that meet the same rows can deadlock.
 *  - **Base and child are never joined.** That is one statement less, and one Postgres can plan as a nested loop over the
 *    whole set.
 *  - **Nothing here filters.** The database takes every child row its key names, soft-deleted or not, whoever's it is; a
 *    base row left out would be the orphan this exists to prevent. The caller's row was found under its whole scope,
 *    which is the guard. The tenant is the one exception, and it refuses rather than filters: see below.
 */
export async function baseRowsUnder(tx: DrizzleTx, walk: CascadeWalk, id: unknown, owner: string): Promise<BaseRows[]> {
  const seen = new Map<string, Set<unknown>>();
  const unseen = (table: string, ids: readonly unknown[]): unknown[] => {
    const known = seen.get(table) ?? new Set<unknown>();
    seen.set(table, known);
    return ids.filter((x) => !known.has(x) && known.add(x));
  };
  const scopeOf = (table: string): TableScope<PgTable> => {
    const scope = walk.tables[table];
    if (scope === undefined) throw new Error(`${owner}: the relations manifest's CASCADES names '${table}', which its SCOPES does not have.`);
    return scope;
  };

  const baseRows = new Map<string, unknown[]>();
  const queue = [{ table: walk.from, ids: unseen(walk.from, [id]) }];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const step of walk.steps[next.table] ?? []) {
      const ids = unseen(step.to, await rowsUnder(tx, walk.from, step, next.ids, scopeOf, owner));
      if (ids.length === 0) continue;
      queue.push({ table: step.to, ids });
      if (step.base === undefined) continue;
      const taken = unseen(step.base, ids);
      if (taken.length === 0) continue;
      baseRows.set(step.base, [...(baseRows.get(step.base) ?? []), ...taken]);
      // A base can be an owner too: what hangs under it goes as well.
      queue.push({ table: step.base, ids: taken });
    }
  }
  return [...baseRows].map(([name, ids]) => {
    const { table } = scopeOf(name);
    const rowId = column(table, 'id', owner);
    return { table, id: rowId, where: isOneOf(rowId, ids) };
  });
}

/** The ids of `step.to`'s rows that hang under `ids`, locked; each one's base row locked before it, where there is one. */
async function rowsUnder(
  tx: DrizzleTx,
  from: string,
  step: CascadeStep,
  ids: readonly unknown[],
  scopeOf: (table: string) => TableScope<PgTable>,
  owner: string,
): Promise<unknown[]> {
  const scope = scopeOf(step.to);
  const { table } = scope;
  const rowId = column(table, 'id', owner);
  const hangsHere = isOneOf(column(table, step.key, owner), ids);
  if (step.base === undefined) {
    const rows = await tx.select({ id: rowId }).from(table).where(hangsHere).orderBy(rowId).for('update');
    return rows.map((row) => row.id);
  }

  const { table: baseTable } = scopeOf(step.base);
  const baseId = column(baseTable, 'id', owner);
  const bases = await tx
    .select({ id: baseId })
    .from(baseTable)
    .where(sql`${baseId} = any(array(select ${rowId} from ${table} where ${hangsHere}))`)
    .orderBy(baseId)
    .for('update');
  if (bases.length === 0) return [];

  // Asked again now the base rows are held: a child moved elsewhere in between keeps its base row. The tenant is asked
  // on the child, whose tenant column is its base's by a composite key. Every key between two tenants is held to the tenant as
  // well (KEY-1), and one that may cross can't cascade, so only a `belongs_to` onto a row that has no tenant can reach another
  // tenant's row. That is refused: leaving the row out would orphan it, and taking it would be a write across tenants nobody named. Here, before anything is deleted, so a
  // caller that catches the error in its own transaction and goes on has lost nothing.
  const ours = tenantAxisPredicate(table, scope, owner);
  const rows = await tx
    .select({ id: rowId, ours: ours === undefined ? sql<boolean>`true` : sql<boolean>`(${ours})` })
    .from(table)
    .where(and(isOneOf(rowId, bases.map((row) => row.id)), hangsHere))
    .orderBy(rowId)
    .for('update');
  const theirs = rows.filter((row) => row.ours !== true).length;
  if (theirs > 0) {
    throw new CrossTenantDeleteError(owner, `delete() would cascade to ${theirs} '${step.to}' row(s) of another tenant`, {
      ownTableTenantScoped: scopeOf(from).tenantScoped,
    });
  }
  return rows.map((row) => row.id);
}

// ============================================================================
// `match:` — columns derived from a parent row (RFC-0006 §2.4)
// ============================================================================

/**
 * One parent a derived column can be read from: the foreign key to it (this
 * table's key and column), and the parent's primary key and the column whose
 * value is copied.
 */
export interface ParentSource {
  /** This table's foreign-key key (`communicationId`) … */
  readonly fkKey: string;
  /** … and its column, read when an update leaves the key alone. */
  readonly fkColumn: PgColumn;
  /** The parent table, and its primary-key column. */
  readonly parentTable: PgTable;
  readonly parentId: PgColumn;
  /** The parent's column the derived column copies. */
  readonly parentValue: PgColumn;
  /**
   * The tenant the foreign key carries beside the id (KEY-1): this table's key and column, and the parent's column. A parent
   * in another tenant then reads as no parent. Absent when the key carries none: the target isn't tenant-scoped, or the
   * reference may cross (`cross_tenant`).
   */
  readonly tenant?: { readonly key: string; readonly column: PgColumn; readonly parentColumn: PgColumn };
}

/** A column the database derives from its parents: `sources` in declaration order, the first that resolves wins. */
export interface DerivedColumn {
  readonly key: string;
  readonly sources: readonly ParentSource[];
  /** What a write whose parent isn't there stores, where a CHECK holds the column: a value it allows. Else {@link anyValueOf}'s. */
  readonly anyValue?: string;
}

/**
 * Any value of a column's type, as a SQL literal, by the column's Drizzle class (KEY-1). What a derived column gets when a
 * write names a parent that doesn't exist: no parent has the pair, so the foreign key refuses the row, and this is never
 * stored. Every type a `match:` can copy has a row; a test holds the table to the types the generator emits.
 */
const ANY_VALUE: Readonly<Record<string, (column: PgColumn) => string>> = {
  PgUUID: () => `'00000000-0000-0000-0000-000000000000'`,
  // An enum is text with a CHECK (ENUM-1), asked before the key: its first choice, where `''` would break the rule.
  PgText: (column) => `'${(column.enumValues?.[0] ?? '').replaceAll(`'`, `''`)}'`,
  PgVarchar: () => `''`,
  PgInteger: () => `0`,
  PgNumeric: () => `0`,
  PgBoolean: () => `false`,
  PgTimestamp: () => `'epoch'`,
  PgDateString: () => `'epoch'`,
  PgJsonb: () => `'{}'`,
};

const textLiteral = (value: string): SQL => sql.raw(`'${value.replaceAll(`'`, `''`)}'`);

/** The literal for a derived column of `source`'s type. */
export function anyValueOf(column: PgColumn): SQL {
  // A list column (`string_array`) has its element's class: of any element type, the empty list.
  if ((column as { dimensions?: number }).dimensions) return sql.raw(`'{}'`);
  const literal = ANY_VALUE[column.columnType];
  if (literal === undefined) {
    throw new Error(`no value is known for a column of type ${column.columnType} (${column.name}). Known: ${Object.keys(ANY_VALUE).join(', ')}.`);
  }
  return sql.raw(literal(column));
}

/**
 * The parent's name inside the subquery. Without one of its own, a table that refers to itself would compare the parent with
 * the parent: `nodes.tenant_id = nodes.tenant_id`. No entity's table can start with an underscore.
 */
const PARENT = sql.identifier('_parent');
const parentColumn = (column: PgColumn): SQL => sql`${PARENT}.${sql.identifier(column.name)}`;

/**
 * Fill each derived column with a scalar subquery on its parent's primary key,
 * in the SAME statement as the write (RFC-0006 §2.4):
 * `(select kind from communications where id = $1 and tenant_id = $2)`. Several relationships
 * matching one column are tried in declaration order (`coalesce`), so a column
 * shared by two nullable foreign keys is set when either is.
 *
 * `create` always derives (the value is never client input). `update`
 * re-derives only when the payload sets a foreign key the column follows — the
 * other keys are read from the row — and refuses a payload that names the column
 * itself without changing one (M4, {@link MatchColumnImmutableError}).
 *
 * A write that names a parent that isn't there gets {@link anyValueOf} instead of NULL (KEY-1): the foreign key then refuses
 * the row and names the reference, where a NULL would fail on a column the caller never sent. An upsert hands the key as
 * `excluded.<column>` (UPSERT-1), so only the database sees whether it names a parent, and the value goes in a CASE: beside an
 * empty reference no key is checked, and the value would be stored. The database asks a CHECK before the key too, so a column
 * a generated CHECK holds brings a value of its own ({@link DerivedColumn.anyValue}).
 *
 * The parent is looked up in the row's own tenant when the key carries one. The database checks a unique and a CHECK before
 * the foreign key, so a value copied from another tenant's row would be told apart by which of them refused. Looked up this
 * way, another tenant's row and no row derive the same value, and get the same answer.
 */
export function fillDerivedColumns(
  entity: string,
  data: Record<string, unknown>,
  mode: 'create' | 'update',
  derived: readonly DerivedColumn[],
): Record<string, unknown> {
  const out = { ...data };
  const set = (key: string) => data[key] !== undefined;
  for (const column of derived) {
    const followsChanged = column.sources.some((source) => set(source.fkKey));
    if (mode === 'update') {
      if (set(column.key) && !followsChanged) {
        throw new MatchColumnImmutableError(entity, column.key, column.sources[0]!.fkKey);
      }
      if (!followsChanged) continue;
    }
    const parts: SQL[] = column.sources.map((source) => {
      const id = set(source.fkKey) ? data[source.fkKey] : mode === 'update' ? source.fkColumn : null;
      const { tenant } = source;
      // The stamped tenant on a create; an update never moves a row to another, so the row's own.
      const own = tenant === undefined ? undefined : mode === 'update' ? tenant.column : (data[tenant.key] ?? null);
      const inTenant = tenant === undefined ? sql`` : sql` and ${parentColumn(tenant.parentColumn)} = ${own}`;
      return sql`(select ${parentColumn(source.parentValue)} from ${source.parentTable} as ${PARENT} where ${parentColumn(source.parentId)} = ${id}${inTenant})`;
    });
    for (const [i, source] of column.sources.entries()) {
      const key = data[source.fkKey];
      if (key === undefined || key === null) continue;
      const any = column.anyValue === undefined ? anyValueOf(source.parentValue) : textLiteral(column.anyValue);
      if (!is(key, SQL)) {
        parts.push(any);
        break;
      }
      // A CASE of literals alone is a text, which no COALESCE takes beside a uuid or a number. The lookup for an empty key
      // finds no row, and it has the column's own type, wherever that type is declared.
      parts.push(sql`case when ${key} is not null then ${any} else ${parts[i]} end`);
    }
    out[column.key] = parts.length === 1 ? parts[0] : sql`coalesce(${sql.join(parts, sql`, `)})`;
  }
  return out;
}

/**
 * Gone (UPSERT-1), and it does nothing: repositories generated up to 0.37.1 import the name, and without it the app stops
 * on a missing export instead of saying what to do.
 */
export function upsertSet(): never {
  return refuseOlderGeneratedCode('upsertSet');
}
