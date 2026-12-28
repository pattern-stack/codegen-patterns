/**
 * BaseRepository<TEntity, TTable, TRelations>
 *
 * Abstract base class providing standard CRUD operations via Drizzle ORM.
 * Every generated repository extends this class.
 *
 * Family-specific bases (CrmEntityRepository, etc.) extend this in v0.1
 * without any changes to BaseRepository.
 *
 * NOT @Injectable — concrete repositories are @Injectable and inject DRIZZLE.
 */
import { onceMore } from '../given-up';
import { aliasedTable, and, asc, desc, eq, getColumns, getTableName, inArray, is, isNotNull, isNull, ne, or, sql, SQL } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import type {
  AnyPgSelectQueryBuilder,
  PgColumn,
  PgSelectKind,
  PgTable,
} from 'drizzle-orm/pg-core';
import type { AnyColumn, AnyRelations, InferSelectModel } from 'drizzle-orm';
import type { DrizzleClient, DrizzleTx } from '../types/drizzle';
import { driverErrorOf, MissingReferenceError } from '../db-constraint-errors';
import {
  baseRowsUnder,
  type CascadeWalk,
  EmptyKeyError,
  holdsInserted,
  insertedValue,
  inSavepointAgain,
  inTransaction,
  inTransactionAgain,
  KindMismatchError,
  MatchColumnImmutableError,
  OutOfScopeWriteError,
  RepeatedKeyError,
} from './inheritance';
import { column, isEncryptedKey, keyColumns, keyOf } from './table-columns';
import { assertFeedReadsWhatRepositoryReads, assertGeneratedReadsOwned, GENERATED_READS } from './read-surface';
import { askedOnce, assertChangeable, assertUpsertKeepsVersion, changeNeedsVersion, insertOnlyRefusal, VersionOperations, type ChangeById, type NewRow, type RowChange, type VersionTree } from './versions';
import {
  assertUserInScope,
  isTenantItself,
  isUnderTheTenant,
  ownerOfNew,
  repositoryScope,
  rowsNamed,
  scopeFilter,
  tenantAxisPredicate,
  tenantPredicateFor,
  USER_KEY,
  userScopePredicateFor,
  withoutLifecycle,
  type BaseScope,
  type ChildScope,
  type LinkEnd,
  type OwnerScope,
  type SeenThrough,
  type ScopeConfig,
  type TenantAxis,
} from './scope-filters';
import {
  CrossTenantWriteError,
  MissingTenantIdError,
  TenantRequiredError,
  getTenantId,
  tryGetRequester,
} from './tenant-context';

// REL-2 (#587) moved these two out of this file and into the modules that own
// them — `column()` to `./table-columns` and the tenant predicate to
// `./scope-filters`, which needs both and which this file imports (a cycle
// otherwise). Re-exported here because that is where every existing caller
// reaches for them, and one definition with two import paths is not two
// definitions.
export { column, hasColumn } from './table-columns';
export { tenantPredicateFor } from './scope-filters';

/**
 * Render a tenant value for an error message. `null` is a real partition, not
 * an absence, so it must not print as "none" — the two mean different things
 * and an operator reading the error needs to tell them apart.
 */
function describeTenant(value: unknown): string {
  if (value === null) return 'the null-tenant partition';
  if (value === undefined) return 'no tenant';
  return `'${String(value)}'`;
}

// ============================================================================
// Typed reads
// ============================================================================

/**
 * A `$dynamic()` Drizzle SELECT builder with its row type replaced by `TRow`.
 *
 * `PgSelectDynamic<T>` is `PgSelectKind<…, T['_']['result'], …>`
 * (`pg-core/query-builders/select.types.d.ts`), so substituting the result slot
 * retypes the builder while every chained `.where()` / `.orderBy()` / `.limit()`
 * keeps working. `baseQuery()` needs this because the statement builders are
 * fed the WIDENED table (see `BaseRepository.tableRef`), whose rows are an
 * index signature; the rows actually selected are the concrete table's select
 * model. See `docs/specs/REL-0.md` §M2/§M4.
 */
export type RowsOf<Q extends AnyPgSelectQueryBuilder, TRow> = PgSelectKind<
  Q['_']['hkt'],
  Q['_']['tableName'],
  Q['_']['selection'],
  Q['_']['selectMode'],
  Q['_']['nullabilityMap'],
  true,
  never,
  TRow[],
  Q['_']['selectedFields']
>;

// ============================================================================
// Interfaces
// ============================================================================

/**
 * On the row of an update that also writes custom fields, which are no column of it (FIELDS-2): its `updated_at` must
 * then move, or a live feed says nothing. A symbol, so no request can send it.
 */
export const WRITES_FIELDS: unique symbol = Symbol('writesFields');

/**
 * `now`, or one millisecond after what the row has when that is later. The statement that writes it reads the row's, so
 * it moves also when the clock stands still, is set back or is another server's.
 */
const laterThanStored = (column: AnyColumn, now: Date): SQL => sql`greatest(${sql.param(now, column)}, ${column} + interval '1 millisecond')`;

/** What one statement may bind: Postgres counts a statement's parameters in 16 bits. */
export const MOST_BOUND_VALUES = 65_535;

/** By code unit, not by locale: every process has to agree on it. */
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The name of the keys an upsert reads by, joined beside its table: no table's, which starts with a letter. */
const UPSERT_KEYS = sql.raw('_upsert_keys');

/**
 * The depth of each node of a graph given by what stands above each one: 0 with nothing above, else one more than the
 * deepest above it. The nodes of a ring share one depth. Without recursion: a chain is as long as a batch.
 */
function depthsOf(above: ReadonlyArray<readonly number[]>): number[] {
  const depths = new Array<number>(above.length).fill(0);
  // Tarjan's strongly connected components: a ring is found whole, and after all that stands above it.
  const seen = new Array<number | undefined>(above.length);
  const low = new Array<number>(above.length).fill(0);
  const open: number[] = [];
  const isOpen = new Array<boolean>(above.length).fill(false);
  let count = 0;
  const path: { node: number; next: number }[] = [];
  const enter = (node: number) => {
    low[node] = seen[node] = count++;
    isOpen[node] = true;
    open.push(node);
    path.push({ node, next: 0 });
  };
  for (let start = 0; start < above.length; start++) {
    if (seen[start] === undefined) enter(start);
    while (path.length > 0) {
      const at = path.at(-1)!;
      const to = above[at.node]![at.next++];
      if (to !== undefined) {
        if (seen[to] === undefined) enter(to);
        else if (isOpen[to]) low[at.node] = Math.min(low[at.node]!, seen[to]!);
        continue;
      }
      path.pop();
      const from = path.at(-1);
      if (from !== undefined) low[from.node] = Math.min(low[from.node]!, low[at.node]!);
      if (low[at.node] !== seen[at.node]) continue;
      const ring = open.splice(open.lastIndexOf(at.node));
      for (const node of ring) isOpen[node] = false;
      const inRing = new Set(ring);
      let depth = 0;
      for (const node of ring) for (const up of above[node]!) if (!inRing.has(up)) depth = Math.max(depth, depths[up]! + 1);
      for (const node of ring) depths[node] = depth;
    }
  }
  return depths;
}

/**
 * Behavior flags for the repository. Controls automatic timestamp injection,
 * soft-delete filtering, and the two ambient scope axes.
 *
 * Every field is REQUIRED. `tenantScoped` is not optional-with-a-default
 * precisely because a silent `false` is the failure mode it guards against:
 * a repository that forgot to state its posture would read every tenant.
 * Stating it is one line per literal, and the compiler asks for it.
 *
 * `tenantScoped: true` REQUIRES `tenantColumn` (the column's property key,
 * `'tenantId'` / `'organizationId'`, or `'id'` on the tenant's own table, TEN-2):
 * {@link TenantAxis} is a union, so a literal that says scoped and omits the
 * column does not compile (#791).
 */
export type BehaviorConfig = TenantAxis & {
  timestamps: boolean;
  softDelete: boolean;
  userTracking: boolean;
  /**
   * The tenant column can be NULL: some rows belong to no tenant (`tenant_scoped: { nullable: true }`, or a declared
   * column that says so). Absent means every row has one, and a write with no tenant is refused by name
   * ({@link TenantRequiredError}, #868) instead of failing on the column's NOT NULL.
   */
  tenantNullable?: true;
  /**
   * `inherits:` (RFC-0006 §2.3): a child's reads are in scope only while its
   * base row is — the base's scope, which the child does not declare. Absent for
   * a plain entity and for a tenant-only family.
   */
  baseScope?: BaseScope;
  /**
   * `part_of` (PART-2): a part's reads are in scope only while its owner's row
   * is. Absent unless the owner can drop a row. The generated repository reads
   * both from the relations manifest's `<TABLE>_SCOPE`, the one printed copy.
   */
  ownerScope?: OwnerScope;
  /**
   * `version_of` (VERSION-1): the tree this entity is in, on the version itself and on every entity under it — what
   * `changing` refuses a write to a frozen version by. Absent for an entity under no version. Read from the relations
   * manifest's `<TABLE>_TREE`, the one printed copy.
   */
  version?: VersionTree;
  /**
   * `insert_only` (VERSION-1): the entity's name, for the refusal, when its rows are only ever added. Every update and
   * delete is then refused before anything is read. Absent on any other entity.
   */
  insertOnly?: string;
  /**
   * `pattern: Junction` (LINK-1): a link's reads are in scope only while both its ends' rows are. Only a link has
   * them, and there the key is required (`JunctionIntegrationRepository`).
   */
  ends?: readonly LinkEnd[];
  /**
   * REF-2: the keys whose target can drop a row inside the tenant (private, soft-deleted, or following such a row). A
   * write that names one is refused unless its writer can read that row. They narrow no read: a row stays readable when
   * the one it names is hidden. Read from the relations manifest's `<TABLE>_REFERENCES`, the one printed copy.
   */
  references?: readonly LinkEnd[];
  /**
   * `discriminator:` (FAM-2): a family base's reads leave out a row whose child's owner is out of scope. Absent unless a
   * child has such an owner.
   */
  children?: readonly ChildScope[];
  /**
   * `seen_through:` (PEOPLE-1): this entity is a person, read only by whoever may see them through a membership. Read
   * from the relations manifest's `<TABLE>_SCOPE`, the one printed copy.
   */
  seenThrough?: SeenThrough;
  /**
   * A column the server numbers (an option's `position`): a create that leaves `key` out gets one more than the highest
   * among the rows with the same `within`, which names a row of `owner`. Absent on any other entity.
   */
  numbered?: Numbering;
};

/** {@link BehaviorConfig.numbered}. `key` and `within` are property keys. */
export interface Numbering {
  readonly key: string;
  readonly within: string;
  readonly owner: PgTable;
}

/** The most a numbered column holds. Rows past it share it, and the reads' second sort column tells them apart. */
const LAST_NUMBER = 2_147_483_647;

/**
 * The unique an upsert names, by its columns (camel keys). A tenant-scoped repository adds the tenant column, so a
 * caller never holds it. Generated from the facts the table's constraints print from (UPSERT-1).
 */
export interface ConflictKey {
  readonly conflictTarget: readonly string[];
  /**
   * The table's tenant column and one of these can both be empty, so the rows with no tenant have a unique index of
   * their own: these columns, `WHERE <tenant> IS NULL` (IDENT-1). A row with no tenant targets it.
   */
  readonly noTenantIndex?: boolean;
  /**
   * Its unique is NULLS NOT DISTINCT: an empty value is a value, and two of them are one key. Without it a row whose key
   * holds an empty value is refused ({@link EmptyKeyError}), because nothing could ever conflict with it.
   */
  readonly emptyValuesEqual?: boolean;
}

/** One statement of a batch upsert: the rows that share it, and where each stands in the batch. */
export interface UpsertStatement {
  readonly at: number[];
  readonly values: Record<string, unknown>[];
  readonly conflict: { target: PgColumn[]; targetWhere?: SQL; set: Record<string, unknown> };
  /** The columns whose new value has to differ for the row already there to be written; `null`: write it whatever. */
  readonly compared: readonly string[] | null;
  /** The key columns these rows leave empty: the read that follows matches them with `IS NULL`. */
  readonly empty: readonly string[];
}

/** One row of an upsert: whether it was inserted, and whether anything was written. An inserted row is changed. */
export interface Upserted<TRow> {
  row: TRow;
  created: boolean;
  changed: boolean;
}

/**
 * The keys a write names that its caller can't, but every row it matches has already: each the column itself, as an update
 * sets it, so the row keeps the key it has when it is written.
 */
export type KeptKeys = Readonly<Record<string, SQL>>;

/** A key of a row that names another row, and what a write that names one asks of it ({@link BaseRepository.followed}). */
interface NamedRow extends LinkEnd {
  /** The table the key is a column of: this one, or a family child's base. */
  readonly of: PgTable;
  /** A key of `behaviors.references`. Its scope says whose row it may be, the tenant included. */
  readonly reference?: true;
}

/** One ordering term: a COLUMN KEY rather than a rendered expression, or a value the table has no column for. */
export type SortTerm = ColumnSort | ValueSort;

export interface ColumnSort {
  /** camelCase column key on this entity's table. */
  column: string;
  direction: 'asc' | 'desc';
}

/** Rows without the value come last, whichever way it goes. */
export interface ValueSort {
  value: RowValue;
  direction: 'asc' | 'desc';
}

/** A value of a row that is no column of its table (a custom field's): a function of the table handle, as {@link RowFilter} is. */
export type RowValue = (table: PgTable) => SQL;

/**
 * A row predicate as a FUNCTION of the table handle (READ-1 §4, #840).
 *
 * Never a pre-rendered `SQL`: a generated read executes on the relational query
 * builder, which ALIASES the root (`"accounts" as "d0"`), so an expression built
 * against the real table names a FROM-clause entry that is not in scope and
 * Postgres rejects the statement. A function is handed whichever handle the
 * executing path holds — the alias there, this repository's own table on the
 * core builder — so one value is right on both.
 *
 * `undefined` means "no predicate".
 */
export type RowFilter<TTable extends PgTable> = (table: TTable) => SQL | undefined;

/**
 * Options for `list()` — the many-row read. Generic over the table, with no
 * default: a `where` written against the wrong table must not compile.
 *
 * There is deliberately no pre-rendered `where: SQL` and no `orderBy: SQL`
 * (READ-1 §4, charter I7): both rendered against the real table name and failed
 * on the aliased path (REL-2 §10 Found #2 / #9, #840).
 */
export interface ListOptions<TTable extends PgTable> {
  where?: RowFilter<TTable>;
  /**
   * The ordering as column KEYS + directions, rendered against whichever table
   * handle the executing path holds. One description, two renderings.
   */
  sort?: readonly SortTerm[];
  limit?: number;
  offset?: number;
}

/**
 * Rejects an EMPTY column mask at compile time (READ-1 §2.4). `columns: {}`
 * selects nothing at runtime and types as an empty row, which is never what a
 * caller meant; the runtime throws too (`BaseRepository.checkColumns`).
 */
export type NonEmptyMask<C> = C extends undefined
  ? unknown
  : keyof C extends never
    ? { readonly 'a columns mask must name at least one column': never }
    : unknown;

/**
 * The shape knobs every generated read takes (READ-1 §2.3): a `with` include
 * tree and a root `columns` mask. Both are inferred AT THE CALL SITE by the
 * generated method's own type parameters — the base cannot type them (REL-2
 * §2.1, TS2536) and only names the slots. `W` first, `C` second: the order
 * `<Entity>Result<W, C>` takes, everywhere.
 */
export interface ReadOptions<W, C> {
  columns?: C & NonEmptyMask<C>;
  with?: W;
}

// ============================================================================
// BaseRepository
// ============================================================================

export abstract class BaseRepository<
  TEntity,
  TTable extends PgTable,
  TRelations extends AnyRelations,
> {
  /**
   * The Drizzle table schema for this entity, at its CONCRETE type.
   * Concrete repositories declare this as a class property; generated ones
   * pass `typeof <tablePlural>` as `TTable` and initialise it with the table
   * itself, so `this.table['someColumn']` is checked in generated code and the
   * relation graph (REL-2) has a real type to hang a typed `with` include on.
   */
  protected abstract readonly table: TTable;

  /**
   * This repository's table widened to the non-generic `PgTable` that the
   * Drizzle statement builders can resolve.
   *
   * Measured on 1.0.0-rc.4 (`docs/specs/REL-0.md` §M1/§M2): a NAKED type
   * parameter defers every builder conditional — `TableLikeHasEmptySelection<T>`
   * on `.from()` and `TReturning extends undefined ? … : TReturning[]` on
   * `.returning()` — so `select().from(this.table)` and
   * `insert(this.table).…returning()` do not type-check inside this class. The
   * same expressions resolve completely for a value of declared type `PgTable`.
   *
   * This is a plain widening assignment, NOT an assertion: `PgTable` is
   * declared covariant (`PgTable<out T extends TableConfig>`) and a concrete
   * `pgTable(...)` is assignable to it. (`PgTableWithColumns<TableConfig>` is
   * NOT — that is what DRZ-2 measured and why the in-place narrowing failed.)
   *
   * Every statement in this class and the family bases goes through here; the
   * concrete `this.table` is what subclasses read.
   */
  protected get tableRef(): PgTable {
    return this.table;
  }

  /**
   * Behavior flags controlling automatic behavior injection.
   * Override in concrete repositories to enable behaviors.
   */
  protected readonly behaviors: BehaviorConfig = {
    timestamps: false,
    softDelete: false,
    userTracking: false,
    tenantScoped: false,
  };

  /**
   * What the errors of this repository's upserts call it: the entity's name, printed by the generator into one that upserts, and
   * the class's own in a hand-written one.
   */
  protected readonly entityName: string = this.constructor.name;

  /**
   * The key of the discriminator column (`'kind'`) of a joined-table family's base (`discriminator:`, RFC-0006);
   * `null` on every other table. A row never changes its kind, so no upsert sets it or updates a row of another kind.
   */
  protected readonly discriminator: string | null = null;

  /**
   * On a family's base, the kinds that have a child table, each with the call that writes both rows. A row of one of
   * them, written here alone, would have no child, so `upsertMany` and `integrationUpsertOne` refuse it.
   */
  protected readonly childKinds: Readonly<Record<string, string>> = {};

  /**
   * Where this table's hard delete finds the family children it cascades to (FAM-1), so their base rows go with them. A
   * generated repository sets it, from the relations manifest, when some key cascades to its table; with no steps for
   * that table, and here, a delete is one statement.
   */
  protected readonly cascades: CascadeWalk | undefined = undefined;

  /**
   * The Drizzle client, bound to THIS project's relation graph.
   *
   * `TRelations` is the generated `defineRelations()` manifest's type (REL-1),
   * which is what makes `this.db.query.<table>.findFirst({ with: … })` resolve in
   * a generated subclass. Third type parameter, NO default: `EmptyRelations`
   * would let a repository that forgot to pass its manifest compile and then
   * silently accept no includes (REL-2 §2.2, charter I7).
   *
   * The base cannot type the include itself — with `TRelations` and the relation
   * key as naked type parameters, `DBQueryConfig<…>['with']` is a TS2536 (REL-2
   * §2.1). So the base carries the handle; the generated subclass carries the
   * signature.
   */
  protected readonly db: DrizzleClient<TRelations>;

  constructor(db: DrizzleClient<TRelations>) {
    this.db = db;
  }

  /**
   * Fail at CONSTRUCTION when the injected client was built without this
   * project's relations manifest (READ-1 review #8a). Every generated read runs
   * on `db.query.<key>`, which exists only on a client built with
   * `drizzle({ client, relations })` (wrapped by `scopedClient` or not); without it, every read — not only an
   * include — would fail later as `undefined is not an object`. Called by the
   * generated constructor with its table's manifest key.
   */
  protected requireRelationalQuery(key: string): void {
    const query = (this.db as { query?: Record<string, unknown> }).query;
    if (query?.[key] === undefined) {
      throw new Error(
        `${this.constructor.name}: the injected Drizzle client has no relational query for '${key}'. ` +
          'Generated reads run on db.query.<table>, so the client bound to DRIZZLE must be built with ' +
          "this project's manifest: scopedClient(drizzle({ client, relations }), SCOPES), with `relations` and " +
          '`SCOPES` from the generated relations.ts.',
      );
    }
  }

  /**
   * Fail at CONSTRUCTION when a class between this base and the generated
   * repository `owner` — a pattern base class, a capability mixin — overrides
   * `findById` / `findByIds` / `list`. The generated class defines those itself
   * (its typed `columns` / `with` signatures cannot live here, REL-2 §2.1), so
   * such an override would never run; this makes that loud instead of silent
   * (READ-1 §3.4). Called by the generated constructor with its own class. A
   * subclass of `owner` is not checked — its override runs.
   */
  protected claimGeneratedReads(owner: abstract new (...args: never[]) => unknown): void {
    assertGeneratedReadsOwned(
      this,
      owner,
      BaseRepository,
      GENERATED_READS,
      'To narrow which rows EVERY read sees, override `scopeAndOn` (the one root-predicate assembly every read and ' +
        '`count` use); to wrap a read, give the wrapper its own name or override it on a subclass of the generated class.',
    );
  }

  /**
   * Fail at CONSTRUCTION when a class of the app's narrows this repository's rows itself (`scopeAndOn`, `baseQuery`,
   * `behaviors`), because they are a live feed and the feed reads the manifest's scope alone (SYNC-2). Called by the
   * generated constructor of an entity or a link that has a feed, and by no other.
   */
  protected claimFeedScope(): void {
    assertFeedReadsWhatRepositoryReads(this, BaseRepository);
  }

  /**
   * Pick the runner for a write: the caller-supplied transaction handle
   * if present, otherwise the repository's own client. Keeps the `tx`
   * parameter purely additive — callers without a transaction call as
   * before. Used by the write methods below + consumer overrides.
   */
  protected runner(tx?: DrizzleTx): DrizzleClient {
    return tx ?? this.db;
  }

  /**
   * Resolve one of this table's columns by its camelCase key. Throws (naming
   * the repository) when the table has no such column — see `column()`.
   */
  protected col(name: string): PgColumn {
    return column(this.tableRef, name, this.constructor.name);
  }

  // ============================================================================
  // Read Operations
  // ============================================================================

  /**
   * Find a single entity by its primary key.
   * Returns null if not found (or soft-deleted when softDelete=true).
   */
  async findById(id: string): Promise<TEntity | null> {
    const rows = await this.baseQuery(eq(this.col('id'), id)).limit(1);
    return (rows[0] as TEntity) ?? null;
  }

  /**
   * Find entities by their primary keys — READ-1 §2.4's semantics, which the
   * generated override keeps on its relational path:
   *
   *   - `[]` returns `[]` and issues no statement — after the scope's boundary
   *     checks, so a missing context throws on `[]` too;
   *   - duplicate ids are read once and returned once;
   *   - rows come back in INPUT order (first occurrence) — `in (…)` does not
   *     preserve it, so the rows are re-sorted here;
   *   - a missing, soft-deleted or out-of-scope id is simply absent (no
   *     existence oracle; no `null` placeholders).
   *
   * One `in ($1…$n)`: Postgres caps a statement at 65 535 parameters, and the
   * list is not chunked — chunking would silently become several statements.
   */
  async findByIds(ids: readonly string[]): Promise<TEntity[]> {
    const unique = this.uniqueIds(ids);
    if (unique.length === 0) {
      this.assertReadScope();
      return [];
    }
    const rows = await this.baseQuery(inArray(this.col('id'), unique));
    return this.inInputOrder(rows, unique, false) as TEntity[];
  }

  /**
   * List entities with optional filtering, pagination, and ordering.
   * `where` is a {@link RowFilter} — handed this repository's own table here. `tx` is the caller's transaction: a read
   * inside one has to use its connection.
   */
  async list(options?: ListOptions<TTable>, tx?: DrizzleTx): Promise<TEntity[]> {
    let query = this.baseQuery(options?.where?.(this.table), tx);

    const sorted = this.orderByOn(this.tableRef, options?.sort);
    if (sorted) {
      query = query.orderBy(...sorted) as typeof query;
    }
    if (options?.limit !== undefined) {
      query = query.limit(options.limit) as typeof query;
    }
    if (options?.offset !== undefined) {
      query = query.offset(options.offset) as typeof query;
    }

    const rows = await query;
    return rows as TEntity[];
  }

  /**
   * Count entities matching an optional {@link RowFilter} — the same value a
   * caller hands `list()`, so a page's rows and its total describe one set.
   * Soft-deleted rows are always excluded when softDelete=true.
   *
   * Routes the caller predicate through `scopeAnd()` — the SAME assembly
   * (`scopeAndOn`) `baseQuery()` and every generated read's `rootFilter` use —
   * rather than re-listing the guards here. It used to hand-assemble them, which
   * is how it silently drifted out of the choke point (SCOPE-0, #616); there is
   * now exactly one place a guard is added.
   */
  async count(where?: RowFilter<TTable>): Promise<number> {
    const query = this.db
      .select({ count: sql<number>`cast(count(*) as integer)` })
      .from(this.tableRef)
      .$dynamic();

    const scoped = this.scopeAnd(where?.(this.table), {
      softDelete: true,
    });

    const rows = await (scoped ? query.where(scoped) : query);
    // Postgres answers a count with one row, always: anything else is a fault, which a 0 would hide as "there are none".
    const count = rows[0]?.count;
    if (count === undefined || !Number.isInteger(count)) {
      throw new Error(`${this.constructor.name}.count: the database answered with no count (${rows.length} rows). It always gives one, so this is a fault, not a 0.`);
    }
    return count;
  }

  /**
   * Check whether an entity with the given id exists.
   */
  async exists(id: string): Promise<boolean> {
    const result = await this.findById(id);
    return result !== null;
  }

  // ============================================================================
  // Write Operations
  // ============================================================================

  /**
   * Insert a new entity. Timestamps are auto-injected when timestamps=true; the
   * tenant and the user it belongs to are stamped from the ambient requester
   * ({@link stampScope}). A row that follows another (a part, a link) is refused
   * when the caller can't read that one ({@link assertFollowedReadable}).
   */
  async create(input: Partial<TEntity>, tx?: DrizzleTx): Promise<TEntity> {
    const data = this.numberable(this.insertValues(input as Record<string, unknown>));
    // First whether the caller may see what the write names, then the version's freeze: a refusal by the freeze names it.
    await this.assertFollowedReadable(data, tx);
    return this.changing({ kind: 'create', input: data }, tx, async (runner) => {
      const rows = await this.runner(runner).insert(this.tableRef).values(data).returning();
      return rows[0] as TEntity;
    });
  }

  /**
   * Run `fn` in a transaction this repository opens, and hand it the handle its writes take. The way a service puts a
   * write and its events together (LAYER-3): the repository stays the only holder of `db`.
   */
  transaction<T>(fn: (tx: DrizzleTx) => Promise<T>): Promise<T> {
    return inTransaction(this.db, undefined, fn);
  }

  /**
   * The live row an update is about to change, on the update's own connection and locked until its transaction ends
   * (LAYER-3): what the service compares the written row with. `null` when `update` would match nothing.
   *
   * The core builder, not the generated relational read, so this row and the update's `RETURNING` are mapped by the
   * same code and a difference between them is a difference in the data. `input` is what the update will write: it
   * decides the lock ({@link lockFor}).
   *
   * Refused inside `withAllTenants()`, as the write it is for: a caller that reads here and writes somewhere else must
   * not get another tenant's row to write about.
   *
   * Under a version (VERSION-1) it asks what `update` asks, in the same order, because it runs before it: the owner
   * `input` names, then the version, which it locks before the row ({@link changing}).
   */
  async findForWrite(id: string, input: Partial<TEntity>, tx?: DrizzleTx): Promise<TEntity | null> {
    this.refuseInsertOnly('update');
    this.assertTenantWritable('findForWrite');
    const written = input as Record<string, unknown>;
    if (this.behaviors.version !== undefined && !(await this.ownersReadable(id, written, tx))) return null;
    return this.changing({ kind: 'update', id, input: written }, tx, async (handle) => {
      const rows = await this.runner(handle)
        .select()
        .from(this.tableRef)
        .where(this.liveRow(id))
        .for(this.lockFor(input, this.tableRef));
      return (rows[0] as TEntity | undefined) ?? null;
    });
  }

  /**
   * Update a live row by id and return it. updatedAt is auto-injected when
   * timestamps=true. The SET payload may not move the row to another tenant or
   * to a user out of scope (`guardScopeOnUpdate`), nor under an owner the caller
   * can't read, a soft-deleted one included, as a `create` may not. On a
   * tenant-scoped repository the call is refused inside `withAllTenants()`
   * (`assertTenantWritable`).
   *
   * `null` when no live row in the caller's scope has the id: missing, another
   * tenant's or user's, or soft-deleted. {@link restore} brings a soft-deleted
   * row back.
   */
  async update(id: string, input: Partial<TEntity>, tx?: DrizzleTx): Promise<TEntity | null> {
    this.refuseInsertOnly('update');
    this.assertTenantWritable('update');
    let guarded: Record<string, unknown>;
    let data: Record<string, unknown>;
    try {
      guarded = this.guardScopeOnUpdate(this.withTimestamps(input as Record<string, unknown>, 'update'));
      data = this.deriveColumns(guarded, 'update');
    } catch (err) {
      // Another tenant or user in the input is refused only for a row that is there: one that isn't is not found, whatever
      // the update names, as a service with events answers, whose locked read comes first (HTTP-1).
      if (!(await this.isLive(id, tx))) return null;
      throw err;
    }
    // First whether the caller may see what the update names, then the version's freeze: a refusal by the freeze names it.
    const kept = await this.ownersReadable(id, data, tx);
    if (kept === null) return null;
    // Derived again: a column copied from the row a kept key names follows the key the row has when it is written.
    if (Object.keys(kept).length > 0) data = this.deriveColumns({ ...guarded, ...kept }, 'update');
    // Nothing to set, and SQL has no empty SET: the row as it is, asked for in the same order and under the update's own
    // lock (HTTP-1).
    if (Object.values(data).every((value) => value === undefined)) return this.findForWrite(id, input, tx);
    return this.changing({ kind: 'update', id, input: input as Record<string, unknown> }, tx, async (runner) => {
      const rows = await this.runner(runner)
        .update(this.tableRef)
        .set(data)
        .where(this.liveRow(id))
        .returning();
      return (rows[0] as TEntity | undefined) ?? null;
    });
  }

  /**
   * Delete a live row by id and return it, `null` when there was none (as {@link update}).
   * - softDelete=true: sets deletedAt to current timestamp. A second delete matches nothing.
   * - softDelete=false: hard-deletes the row, and with it the base row of every family child that delete cascades to
   *   (FAM-1, `baseRowsUnder`), in one transaction: the caller's when a `tx` is passed, else one opened here
   */
  async delete(id: string, tx?: DrizzleTx): Promise<TEntity | null> {
    this.refuseInsertOnly('delete');
    this.assertTenantWritable('delete');
    return this.changing({ kind: 'delete', id }, tx, async (handle) => {
      const thisRow = this.liveRow(id);
      if (this.behaviors.softDelete) {
        const rows = await this.runner(handle).update(this.tableRef).set(this.deleteValues()).where(thisRow).returning();
        return (rows[0] as TEntity | undefined) ?? null;
      }
      return this.hardDelete(thisRow, handle);
    });
  }

  /**
   * The hard half of a delete, over the one row `where` names: the row, with the base row of every family child the
   * delete cascades to (FAM-1). `delete` calls it inside `changing`, with the live row of an id; a sync calls it with
   * the row of an external id (SYNC-DELETE-1), and no synced entity is in a version tree.
   */
  protected async hardDelete(where: SQL | undefined, handle: DrizzleTx | undefined): Promise<TEntity | null> {
    const { cascades } = this;
    if (cascades?.steps[cascades.from] === undefined) {
      const rows = (await this.runner(handle).delete(this.tableRef).where(where).returning()) as TEntity[];
      return rows[0] ?? null;
    }
    return inTransaction(this.db, handle, async (t) => {
      // Locked, so nothing can be added under the row while the walk reads what is there. Out of scope: nothing is taken.
      const [row] = await t.select({ id: this.col('id') }).from(this.tableRef).where(where).for('update');
      if (row === undefined) return null;
      const baseRows = await baseRowsUnder(t, cascades, row.id, this.constructor.name);
      // ONE statement: a key between any two rows IN it is checked after both are gone, `restrict` or not. A row that
      // leaves only by a cascade of it has no such promise (`baseRowsUnder`).
      const taken = baseRows.map(({ table, id: rowId, where: gone }, i) =>
        t.$with(`base_rows_${i + 1}`).as(t.delete(table).where(gone).returning({ id: rowId })),
      );
      // By id alone: the row is locked, and its scope was asked when it was. Asked again, a scope that has moved since (its
      // owner handed to another user) would match no row here, and the base rows would go without it.
      const rows = (await t.with(...taken).delete(this.tableRef).where(eq(this.col('id'), row.id)).returning()) as TEntity[];
      return rows[0] ?? null;
    });
  }

  /**
   * Bring a soft-deleted row in the caller's scope back, and return it; `null` when no deleted row has the id. No
   * service, route or command calls it, and it records no event. Throws on an entity with no `soft_delete`.
   *
   * A unique covers the live rows alone (UNIQUE-1), so another row may have taken the value since: the driver's 23505
   * is thrown, which both HTTP layers answer with a 409.
   */
  async restore(id: string, tx?: DrizzleTx): Promise<TEntity | null> {
    if (!this.behaviors.softDelete) {
      throw new Error(`${this.constructor.name}.restore: this entity has no soft_delete, so a deleted row is gone.`);
    }
    this.assertTenantWritable('restore');
    return this.changing({ kind: 'restore', id }, tx, async (handle) => {
      const rows = await this.runner(handle)
        .update(this.tableRef)
        .set(this.withTimestamps(this.restoreValues(), 'update'))
        .where(this.deletedAnd(eq(this.col('id'), id)))
        .returning();
      return (rows[0] as TEntity | undefined) ?? null;
    });
  }

  /** What a person's soft delete writes (`delete`): what a subclass keeps beside `deletedAt` is set here. */
  protected deleteValues(): Record<string, unknown> {
    return { deletedAt: new Date() };
  }

  /** What `restore` writes. */
  protected restoreValues(): Record<string, unknown> {
    return { deletedAt: null };
  }

  // ============================================================================
  // Upsert (UPSERT-1): the one owner of what an upsert writes, over which rows
  // ============================================================================

  /**
   * Insert each row, or update the row already under its key. `key` is a unique the table declares; the family bases
   * and the generated repositories each name theirs. The result is in input order: `created` says whether the row
   * was inserted, `changed` whether anything was written.
   *
   *   - A row may name another of its batch by the `id` the batch gives it: such a key is asked after the write, and
   *     must be among the ids written (REF-2).
   *   - A row with an empty value in its key is `EmptyKeyError`, unless the key says two empty values are equal.
   *   - Each row writes its own values ({@link conflictSet}). Rows that name different columns go in different
   *     statements: in one, a column that only some of them name is `excluded.<default>` for the others.
   *   - Each row is stamped as `create()` stamps it, and an owner it names is one the caller can read
   *     ({@link assertFollowedReadable}). A soft-deleted owner counts as one, which it doesn't for an `update()`: a
   *     sync may write a part back whole whatever became of its owner.
   *   - A row whose named values are the ones there is left alone: no new `updated_at`, no new row version, and
   *     `changed: false`. Postgres compares them, so `12.5` is `12.50`. A row that names only its key is never changed.
   *   - It updates a row only where `update()` would, and only one of the same kind ({@link conflictGuard}). A row it
   *     may not write throws `OutOfScopeWriteError` or `KindMismatchError`, equal values or not. A row it updates keeps its
   *     user, whomever the input names: a job may write anyone's row, a request only what its requester may. A part goes
   *     under the owner its row names, as an `update()` moves it.
   *   - One key twice is `RepeatedKeyError`. Postgres decides what "the same" is: `21000` inside a statement, one `id`
   *     returned twice across two.
   *   - It is written in an order of its own ({@link upsertStatements}), so a unique value can't move from one row to
   *     another inside one batch.
   *   - The batch lands whole or not at all. In a caller's transaction it runs in a savepoint, whatever its size, so a
   *     caller that catches any refusal can go on, one by Postgres included. {@link upsertRow} is one row without that.
   *     Batches on one transaction go one after another, never in parallel (`inSavepoint` says why).
   *
   * A soft-deleted match is updated and stays deleted, where an `update()` finds no row.
   */
  protected async upsertRows(
    inputs: ReadonlyArray<Partial<TEntity>>,
    key: ConflictKey,
    tx?: DrizzleTx,
  ): Promise<Array<Upserted<TEntity>>> {
    if (inputs.length === 0) return [];
    const statements = this.upsertStatements(inputs, key);
    try {
      return await inSavepointAgain(this.db, tx, (t) => this.writeUpsert(t, statements, key));
    } catch (error) {
      if (driverErrorOf(error, ['21000']) === null) throw error;
      throw new RepeatedKeyError(this.entityName, this.keyColumns(key), { cause: error });
    }
  }

  /**
   * {@link upsertRows} for one row: the write, and for a row it did not write a read, in the caller's transaction or
   * one of its own. A refusal of its own writes nothing and leaves the caller's transaction usable, and an error
   * Postgres raises ends it, as `create()`'s does. A row that names itself by its own `id` is written and then asked,
   * so it is taken back in a savepoint.
   */
  protected async upsertRow(
    input: Partial<TEntity>,
    key: ConflictKey,
    tx?: DrizzleTx,
    /** `rewrite`: write the row that is there also when nothing of it differs. A child's upsert asks its base to. */
    options: { rewrite?: boolean } = {},
  ): Promise<Upserted<TEntity>> {
    const statements = this.upsertStatements([input], key, options.rewrite === true);
    const write = (t: DrizzleTx) => this.writeUpsert(t, statements, key);
    const [written] = this.namesItsOwnRows([input]) ? await inSavepointAgain(this.db, tx, write) : await inTransactionAgain(this.db, tx, write);
    return written!;
  }

  /**
   * The statements of an upsert. Under a version (VERSION-1) each row is asked for as a new one is: a key that names the
   * row's owner finds only rows of that owner, so the version the values name is the one the row found is under. A key
   * that doesn't is refused ({@link assertUpsertKeepsVersion}).
   */
  private async writeUpsert(
    tx: DrizzleTx,
    statements: readonly UpsertStatement[],
    key: ConflictKey,
  ): Promise<Array<Upserted<TEntity>>> {
    const everyRow = statements.flatMap(({ values }) => values);
    const { version } = this.behaviors;
    if (version !== undefined) assertUpsertKeepsVersion(version, this.tableRef, key.conflictTarget, this.constructor.name);
    // First whether the caller may see what the rows name, then the freeze, as `create()` has it.
    const later = await this.assertBatchFollowsReadable(everyRow, key, this.runner(tx));
    const rows = statements.flatMap(({ at, values }) => values.map((input, i) => ({ kind: 'create' as const, input, at: at[i]! })));
    return this.changing(rows, tx, async (handle) => {
      const on = this.runner(handle);
      const written: Array<Upserted<TEntity>> = [];
      const ids = new Set<unknown>();
      const place = (at: number, row: unknown, created: boolean, changed: boolean) => {
        ids.add((row as { id: unknown }).id);
        written[at] = { row: row as TEntity, created, changed };
      };
      for (const statement of statements) {
        const { at, values } = statement;
        const rows = await this.upsertOf(on, statement);
        const wrote = rows.map(({ upsertCreated, ...row }) => ({ row: row as { id: unknown }, created: upsertCreated as boolean }));
        if (wrote.length === values.length) {
          wrote.forEach(({ row, created }, i) => place(at[i]!, row, created, true));
          continue;
        }
        // Postgres returns neither a row that was already so nor one the guard refused. Both are locked until this
        // transaction ends, so this read finds them as the write did.
        const there = await this.underKeys(on, statement, key);
        if (there.length < values.length) throw await this.upsertRefusal(on, values, key, ids);
        const byId = new Map(wrote.map((one) => [one.row.id, one]));
        for (const { upsertAt, ...row } of there) {
          const one = byId.get((row as { id: unknown }).id);
          place(at[Number(upsertAt)]!, one?.row ?? row, one?.created ?? false, one !== undefined);
        }
      }
      if (ids.size < written.length) throw new RepeatedKeyError(this.entityName, this.keyColumns(key));
      // A row the batch named by an `id` it did not keep was never written: the upsert found it by another unique.
      for (const { named, value } of later) {
        if (!ids.has(this.idKey(value))) throw this.missingReference(named, value);
      }
      return written;
    });
  }

  /** The columns of `input` that say whether an upsert of it changes anything. `updated_at` is set on every write. */
  protected comparedColumns(input: Record<string, unknown>, keyColumns: readonly string[]): string[] {
    return this.takenFromInput(input, keyColumns).filter((name) => !(this.behaviors.timestamps && name === 'updatedAt'));
  }

  /** `DO UPDATE`'s second condition: some compared column gets another value. With none, the row there is never written. */
  protected differs(compared: readonly string[]): SQL {
    if (compared.length === 0) return sql`false`;
    const columns = compared.map((name) => this.col(name));
    const there = sql.join(columns.map((col) => sql`${col}`), sql`, `);
    const given = sql.join(columns.map((col) => sql`excluded.${sql.identifier(col.name)}`), sql`, `);
    return sql`(${there}) is distinct from (${given})`;
  }

  /**
   * The row under each input's key that this statement may write, with the input's number (`upsertAt`). The keys go in
   * as a `VALUES` list, so Postgres compares them as it did for the write. One row under two inputs comes back twice.
   * The conditions are {@link conflictGuard}'s, with the kind written as a value: a read has no `excluded`.
   */
  protected underKeys(on: DrizzleClient, { values, conflict, empty }: UpsertStatement, key: ConflictKey) {
    const names = this.keyColumns(key);
    const given = names.filter((name) => !empty.includes(name)).map((name) => ({ name, col: this.col(name) }));
    const tuples = values.map((row, at) => {
      const cells = given.map(({ name, col }) => {
        const value = insertedValue(col, row[name]);
        return sql`cast(${is(value, SQL) ? value : sql.param(value, col)} as ${sql.raw(col.getSQLType())})`;
      });
      return sql`(${sql.join([sql.raw(String(at)), ...cells], sql`, `)})`;
    });
    const aliases = sql.raw(['at', ...given.map((_, i) => `k${i}`)].join(', '));
    const matches = and(
      ...given.map(({ col }, i) => sql`${col} = ${UPSERT_KEYS}.${sql.identifier(`k${i}`)}`),
      ...empty.map((name) => isNull(this.col(name))),
    );
    const kind = this.discriminator === null ? undefined : eq(this.col(this.discriminator), this.insertedKind(values[0]!));
    return on
      .select({ ...getColumns(this.tableRef), upsertAt: sql<number>`${UPSERT_KEYS}.at` })
      .from(this.tableRef as PgTable)
      .innerJoin(sql`(values ${sql.join(tuples, sql`, `)}) as ${UPSERT_KEYS}(${aliases})`, matches!)
      .where(and(conflict.targetWhere, kind, this.scopeAnd()));
  }

  /**
   * What an upsert sets on the row already there: `excluded.<column>` for each column its input names, so each row gets
   * its own values. Never the key, the `id`, the tenant, the kind, the `created_at` of `timestamps` or the user column of a
   * `user_tracking` entity; `updated_at` whenever there is one. An absent key (`undefined`) leaves the column alone, an explicit `null`
   * clears it. A `match:` column is derived again from the foreign key the row names, or from the row's own column.
   */
  protected conflictSet(
    input: Record<string, unknown>,
    keyColumns: readonly string[],
  ): Record<string, unknown> {
    const excluded: Record<string, unknown> = {};
    for (const name of this.takenFromInput(input, keyColumns)) {
      excluded[name] = sql`excluded.${sql.identifier(this.col(name).name)}`;
    }
    return this.setOrNoOp(this.deriveColumns(excluded, 'update'));
  }

  /**
   * The columns an upsert takes from its input: what {@link conflictSet} sets, and what {@link differs} compares. None
   * for rows that are only ever added (`insert_only`): the one that is there keeps every value, `updated_at` too.
   */
  private takenFromInput(input: Record<string, unknown>, keyColumns: readonly string[]): string[] {
    const { behaviors } = this;
    if (behaviors.insertOnly !== undefined) return [];
    const kept = new Set<string | null>([
      'id',
      behaviors.timestamps ? 'createdAt' : null,
      ...keyColumns,
      this.discriminator,
      behaviors.tenantScoped ? behaviors.tenantColumn : null,
      behaviors.userTracking ? USER_KEY : null,
    ]);
    return Object.entries(this.withTimestamps(input, 'update'))
      .filter(([name, value]) => value !== undefined && !kept.has(name))
      .map(([name]) => name);
  }

  /** A `DO UPDATE`'s set, or with nothing to set a no-op one, so RETURNING still yields the row. */
  protected setOrNoOp(set: Record<string, unknown>): Record<string, unknown> {
    const named = Object.values(set).some((value) => value !== undefined);
    return named ? set : { id: sql`${this.col('id')}` };
  }

  /**
   * The `ON CONFLICT` target for the row being written: the declared unique,
   * prefixed with the tenant column when this repository is tenant-scoped
   * (ADR-042 / TEN-1 §5.1; `tenantColumn`, #791).
   *
   * This is the write-side half of isolation, and the one `scopeAnd()` cannot
   * reach: an upsert's conflict target decides WHICH ROW gets updated before
   * any WHERE is considered. Without the prefix, tenant B's write would UPDATE
   * tenant A's row whenever the two share a key — a cross-tenant write, strictly
   * worse than a read leak. A key that carries the tenant column already
   * (`integrationConfig.conflictTarget`) is never double-prefixed.
   *
   * NULLs are distinct in a unique index over a column that can be empty, so
   * that two empty values never collide (IDENT-1). A row with no tenant would
   * then never conflict on it either, so the table has a second index for those
   * rows (`key.noTenantIndex`), and a row stamped with no tenant targets that one.
   * Its `targetWhere` belongs in {@link conflictGuard} too.
   */
  protected conflictTarget(
    key: ConflictKey,
    values: Record<string, unknown>,
  ): { target: PgColumn[]; targetWhere?: SQL } {
    const target = this.keyColumns(key).map((name) => this.col(name));
    const amongRowsWithNoTenant =
      this.behaviors.tenantScoped && key.noTenantIndex === true && values[this.tenantColumn] === null;
    return amongRowsWithNoTenant
      ? { target: target.slice(1), targetWhere: isNull(this.col(this.tenantColumn)) }
      : { target };
  }

  /**
   * The columns of a declared unique as the table has them: the tenant column first on a tenant-scoped repository. Not on
   * the tenant's own table, whose uniques hold over all tenants (TEN-2): there {@link conflictGuard} alone keeps an upsert
   * off another tenant's row.
   */
  private keyColumns({ conflictTarget }: ConflictKey): readonly string[] {
    if (!this.behaviors.tenantScoped || this.isTenantItself) return conflictTarget;
    return [this.tenantColumn, ...conflictTarget.filter((name) => name !== this.tenantColumn)];
  }

  /**
   * The rows an upsert may update (its `DO UPDATE`'s `WHERE`): those `update()` may, by the tenant, the user, a
   * part's owner (PART-2) and, on a family base, its kind's owner (FAM-2); and there, of the same kind. Without the
   * lifecycle, as a sync and `restore` are: it finds a row that is soft-deleted or hidden by a deleted owner, where an
   * `update()` or a `delete()` by id finds none (LAYER-3).
   *
   * `targetWhere` is the target's. Postgres resolves a target to every unique index that fits it, not to one: a row with
   * no tenant targets `(cols) WHERE <tenant> IS NULL`, and a global unique over the same columns (`tenant: false`) fits
   * that as well, with another tenant's row under it. So the row found has to have no tenant either, also inside
   * `withAllTenants()`, where the scope asks for none.
   */
  protected conflictGuard(targetWhere: SQL | undefined): SQL | undefined {
    if (this.discriminator === null) return and(targetWhere, this.scopeAnd());
    const kind = this.col(this.discriminator);
    return and(targetWhere, eq(kind, sql`excluded.${sql.identifier(kind.name)}`), this.scopeAnd());
  }

  /**
   * A batch as statements: the rows that name the same columns, set the same ones on the same target, leave the same key
   * columns empty, and on a family base are of the same kind. A batch has one target, except inside `withAllTenants()`,
   * where each row names its tenant.
   *
   * Every batch is written in one order, so that two of the same rows, naming the same columns, can't deadlock: by how deep a row stands in
   * the batch ({@link depthsInBatch}), so that a parent is written before its child, then by the text of its shape, then
   * by the text of its key. Postgres locks in the order it is given the rows, so any order both batches follow will do,
   * whatever Postgres's own is. A statement is a run of one shape in that order. `at` keeps each row's place in the
   * caller's order.
   *
   * A statement holds no more rows than its bound values allow ({@link MOST_BOUND_VALUES}), so a batch is of any size.
   */
  private upsertStatements(inputs: ReadonlyArray<Partial<TEntity>>, key: ConflictKey, rewrite = false): UpsertStatement[] {
    const names = this.keyColumns(key);
    const rows = inputs.map((entity, at) => {
      const input = entity as Record<string, unknown>;
      const values = this.numberable(this.insertValues(input));
      this.assertCanConflict(key, values);
      const target = this.conflictTarget(key, values);
      const set = this.conflictSet(input, key.conflictTarget);
      const compared = rewrite ? null : this.comparedColumns(input, key.conflictTarget);
      const keyValues = names.map((name) => insertedValue(this.col(name), values[name]));
      const empty = names.filter((_, i) => keyValues[i] === null);
      const kind = this.insertedKind(values);
      const named = Object.keys(values).filter((name) => values[name] !== undefined);
      const shape = JSON.stringify([named.sort(), Object.keys(set).sort(), compared && [...compared].sort(), target.targetWhere !== undefined, kind, empty]);
      // The key as the driver binds it. A column left to an SQL default has no text, and its rows stay as they came.
      const order = JSON.stringify(
        names.map((name, i) => {
          const value = keyValues[i];
          return value === null || is(value, SQL) ? null : String(this.col(name).mapToDriverValue(value));
        }),
      );
      return { at, values, shape, order, statement: { conflict: { ...target, set }, compared, empty } };
    });
    const depths = this.depthsInBatch(rows.map(({ values }) => values));
    rows.sort((a, b) => depths[a.at]! - depths[b.at]! || byText(a.shape, b.shape) || byText(a.order, b.order));
    // Asked of Drizzle: a column left out is the word `default` and binds nothing, a `match:` column binds some. The
    // rows of one shape bind the same number. The read after the write binds each row's key, so that is counted too.
    const mostOfShape = new Map<string, number>();
    const mostRows = ({ shape, statement, values }: (typeof rows)[number]) => {
      let most = mostOfShape.get(shape);
      if (most === undefined) {
        const bound = this.upsertOf(this.runner(undefined), { ...statement, values: [values] }).toSQL().params.length;
        // A numbered column is filled after this is asked, and binds one more.
        const numbered = this.behaviors.numbered === undefined ? 0 : 1;
        mostOfShape.set(shape, (most = Math.floor(MOST_BOUND_VALUES / (bound + names.length + numbered))));
      }
      return most;
    };
    const statements: UpsertStatement[] = [];
    let last: string | undefined;
    for (const row of rows) {
      const statement = statements.at(-1);
      // The number is asked only for a second row: one row is one statement whatever it binds.
      if (statement !== undefined && row.shape === last && statement.values.length < mostRows(row)) {
        statement.at.push(row.at);
        statement.values.push(row.values);
      } else {
        statements.push({ ...row.statement, at: [row.at], values: [row.values] });
        last = row.shape;
      }
    }
    return statements;
  }

  /**
   * How deep each row of a batch stands in it, by this table's foreign keys onto itself: 0 for a row that names no other
   * row of the batch, else one more than the deepest it names. Rows that name each other in a ring are as deep as one
   * another, so the ring is written as it would be with no order of its own. A value the database works out (a `match:`
   * column) isn't compared, and an empty one names no row.
   */
  private depthsInBatch(rows: ReadonlyArray<Record<string, unknown>>): number[] {
    const flat = () => rows.map(() => 0);
    if (rows.length < 2) return flat();
    const properties = Object.entries(getColumns(this.tableRef) as Record<string, PgColumn>);
    const property = (name: string) => properties.find(([, col]) => col.name === name)![0];
    const selves = getTableConfig(this.tableRef as PgTable)
      .foreignKeys.map((fk) => fk.reference())
      .filter((reference) => reference.foreignTable === this.tableRef);
    if (selves.length === 0) return flat();
    const above: number[][] = rows.map(() => []);
    for (const { columns, foreignColumns } of selves) {
      const pairs = columns.map((col, i) => ({ from: property(col.name), to: property(foreignColumns[i]!.name), col: foreignColumns[i] as PgColumn }));
      const text = (row: Record<string, unknown>, named: typeof pairs, side: 'from' | 'to') => {
        const values = named.map((pair) => ({ col: pair.col, value: insertedValue(pair.col, row[pair[side]]) }));
        if (values.some(({ value }) => value === null || is(value, SQL))) return undefined;
        return JSON.stringify(values.map(({ col, value }) => String(keyOf(col, value))));
      };
      // The rows by the values of one set of referenced columns, built when a row first names them.
      const indexes = new Map<string, Map<string, number>>();
      rows.forEach((row, i) => {
        const named = pairs.filter((pair) => !is(row[pair.from], SQL));
        const wanted = named.length === 0 ? undefined : text(row, named, 'from');
        if (wanted === undefined) return;
        const of = named.map((pair) => pair.to).join();
        let index = indexes.get(of);
        if (index === undefined) {
          indexes.set(of, (index = new Map()));
          for (const [j, other] of rows.entries()) {
            const has = text(other, named, 'to');
            if (has !== undefined) index.set(has, j);
          }
        }
        const parent = index.get(wanted);
        if (parent !== undefined && parent !== i) above[i]!.push(parent);
      });
    }
    return depthsOf(above);
  }

  /** The `INSERT … ON CONFLICT DO UPDATE` of one statement, as {@link writeUpsert} runs it. */
  private upsertOf(on: DrizzleClient, { values, conflict, compared }: Pick<UpsertStatement, 'values' | 'conflict' | 'compared'>) {
    return on
      .insert(this.tableRef)
      .values(values as Record<string, unknown>[])
      .onConflictDoUpdate({ ...conflict, setWhere: and(this.conflictGuard(conflict.targetWhere), compared === null ? undefined : this.differs(compared)) })
      .returning({ ...getColumns(this.tableRef), upsertCreated: sql<boolean>`(xmax = 0)` });
  }

  /**
   * Refuse a row that nothing could ever conflict with: an empty value in its key, or its empty tenant where the rows
   * with no tenant have no index of their own. A column that is NOT NULL is left to Postgres, which names it.
   */
  private assertCanConflict(key: ConflictKey, values: Record<string, unknown>): void {
    if (key.emptyValuesEqual === true) return;
    for (const name of this.keyColumns(key)) {
      const col = this.col(name);
      if (col.notNull || insertedValue(col, values[name]) !== null) continue;
      if (key.noTenantIndex === true && name === this.tenantColumn) continue;
      throw new EmptyKeyError(this.entityName, col.name);
    }
  }

  /**
   * Why the guard left a row of this statement alone: one under its key is of another kind, or out of scope. On a table
   * with no kinds it is the scope, and nothing is read. `ids` are the rows this batch has written: one of those, of
   * another kind, is the batch's own key named twice. A row the caller can't read is out of scope whatever its kind, or
   * the answer would tell what kind it is.
   */
  protected async upsertRefusal(
    on: DrizzleClient,
    values: ReadonlyArray<Record<string, unknown>>,
    key: ConflictKey,
    ids: ReadonlySet<unknown> = new Set(),
  ): Promise<Error> {
    if (this.discriminator !== null) {
      // One kind to a statement (`upsertStatements`).
      const kind = this.insertedKind(values[0]!);
      const underItsKey = (row: Record<string, unknown>) =>
        and(...this.keyColumns(key).map((name) => holdsInserted(this.col(name), row[name])));
      const theirs = this.scopeAnd(undefined);
      // One parameter for them all: a batch is of any size, and a statement binds no more than 65,535 values.
      const id = this.col('id');
      const known = theirs === undefined || ids.size === 0 ? theirs : or(theirs, sql`${id} = any(cast(${sql.param([...ids])} as ${sql.raw(id.getSQLType())}[]))`);
      const others = await on
        .select({ id: this.col('id') })
        .from(this.tableRef)
        .where(and(ne(this.col(this.discriminator), kind), or(...values.map(underItsKey)), known))
        .limit(1);
      if (others.some(({ id }) => ids.has(id))) return new RepeatedKeyError(this.entityName, this.keyColumns(key));
      if (others.length > 0) return new KindMismatchError(this.entityName, String(kind));
    }
    return new OutOfScopeWriteError(this.entityName);
  }

  /** The kind an insert of these values writes: the column's default when they name none. `null` on a table with no kinds. */
  protected insertedKind(values: object): unknown {
    if (this.discriminator === null) return null;
    return insertedValue(this.col(this.discriminator), (values as Record<string, unknown>)[this.discriminator]);
  }

  /**
   * {@link assertFollowedReadable} for a batch: one read for each key, however many rows name it. Returns the keys that
   * name a row of the batch itself, which isn't there yet: the caller asks those after it has written.
   */
  private async assertBatchFollowsReadable(
    rows: ReadonlyArray<Record<string, unknown>>,
    key: ConflictKey,
    on: DrizzleClient,
  ): Promise<Array<{ named: NamedRow; value: unknown }>> {
    this.assertHasTenantToName('a write');
    const later: Array<{ named: NamedRow; value: unknown }> = [];
    for (const named of this.followed()) {
      const own = this.isSelfReference(named) ? this.idsOf(rows) : undefined;
      const naming: Array<{ row: Record<string, unknown>; value: unknown }> = [];
      for (const row of rows) {
        const value = row[named.key];
        if (value === undefined || value === null) continue;
        if (own?.has(this.idKey(value))) later.push({ named, value });
        else naming.push({ row, value });
      }
      if (naming.length === 0) continue;
      const found = await this.readableAmong(named, naming.map(({ value }) => value), on, false);
      for (const { row, value } of naming) {
        if (found(value)) continue;
        if (named.of === this.tableRef && (await this.rowsHave(named.key, value, this.matchedByUpsert(key, row), on))) continue;
        throw this.missingReference(named, value);
      }
    }
    return later;
  }

  /** Whether a row of a batch names a row of the batch, itself included, by a key onto this table. */
  private namesItsOwnRows(rows: ReadonlyArray<Partial<TEntity>>): boolean {
    const self = this.followed().filter((named) => this.isSelfReference(named));
    if (self.length === 0) return false;
    const inputs = rows as ReadonlyArray<Record<string, unknown>>;
    const ids = this.idsOf(inputs);
    return inputs.some((row) => self.some(({ key }) => row[key] !== undefined && row[key] !== null && ids.has(this.idKey(row[key]))));
  }

  /** A reference onto this table's own `id`. */
  private isSelfReference(named: NamedRow): boolean {
    return named.reference === true && named.table === this.tableRef && (named.column ?? 'id') === 'id';
  }

  private idsOf(rows: ReadonlyArray<Record<string, unknown>>): Set<unknown> {
    return new Set(rows.flatMap((row) => (row['id'] === undefined || row['id'] === null ? [] : [this.idKey(row['id'])])));
  }

  /** The row an upsert of `values` would update, as far as it may: what "a key the row already has" is asked of. */
  protected matchedByUpsert(key: ConflictKey, values: Record<string, unknown>): SQL | undefined {
    const kind = this.discriminator === null ? undefined : eq(this.col(this.discriminator), this.insertedKind(values));
    return and(
      ...this.keyColumns(key).map((name) => holdsInserted(this.col(name), values[name])),
      this.conflictTarget(key, values).targetWhere,
      kind,
      this.scopeAnd(),
    );
  }

  /**
   * The tenant `row` belongs to: what its events are recorded under (LAYER-3). `undefined` on an entity that has none, and
   * only there: a scoped entity's row without its tenant column (a hand-written partial read) throws, because taking it
   * for a row of no tenant would publish it to nobody's (ACCESS-2b-1).
   */
  tenantOf(row: TEntity): string | null | undefined {
    if (!this.behaviors.tenantScoped) return undefined;
    const tenantId = (row as Record<string, unknown>)[this.tenantColumn] as string | null | undefined;
    if (tenantId === undefined) throw new MissingTenantIdError(this.constructor.name);
    return tenantId;
  }

  /** Whether this repository's rows are the tenants themselves (TEN-2). Its service asks: a new row is in no requester's tenant. */
  get isTenantItself(): boolean {
    return isTenantItself(this.behaviors);
  }

  /**
   * Whether `row` is soft-deleted, by its own `soft_delete` or a family child's base's: no read finds it, and an
   * `update()` can't reach it. An upsert can.
   */
  isDeleted(row: TEntity): boolean {
    const { softDelete, baseScope } = this.behaviors;
    return (softDelete || baseScope?.scope.softDelete === true) && ((row as { deletedAt?: unknown }).deletedAt ?? null) !== null;
  }

  /** Whether `key` of a row is an encrypted column, a family child's base's too: what its events leave out (LAYER-3). */
  isEncrypted(key: string): boolean {
    return isEncryptedKey(this.tableRef, key);
  }

  // ============================================================================
  // Protected Helpers
  // ============================================================================

  /**
   * Refuse an update that names a row the caller can't read ({@link assertFollowedReadable}), unless the row has that
   * key already: those keys are returned, as the update writes them. `null` when
   * the row to update isn't there itself: that is not found, whatever the update names, with events (whose locked read
   * finds it out) and without (LAYER-3).
   */
  protected async ownersReadable(id: string, input: Record<string, unknown>, tx?: DrizzleTx): Promise<KeptKeys | null> {
    try {
      return await this.assertFollowedReadable(input, tx, { current: this.liveRow(id), row: id });
    } catch (err) {
      if (err instanceof MissingReferenceError && !(await this.isLive(id, tx))) return null;
      throw err;
    }
  }

  /** Whether a by-id write would match a row, asked on its own connection. */
  private async isLive(id: string, tx?: DrizzleTx): Promise<boolean> {
    const rows = await this.runner(tx).select({ id: this.col('id') }).from(this.tableRef).where(this.liveRow(id)).limit(1);
    return rows.length > 0;
  }

  /** The row a by-id write matches: the live one a read would return, in the caller's scope. */
  protected liveRow(id: string): SQL | undefined {
    return this.scopeAnd(eq(this.col('id'), id), { softDelete: true });
  }

  /** `where` over the soft-deleted rows in the caller's scope: what `restore` matches. */
  private deletedAnd(where: SQL): SQL | undefined {
    return this.scopeAnd(and(where, isNotNull(this.col('deletedAt'))));
  }

  /**
   * The live rows of a family child, for a read that joins its base (`from base inner join child`): this table's own
   * guards, and the base's on the joined base row itself. Everywhere else the base's half is an `EXISTS`
   * ({@link scopeFilter}); a read that waits for a row's lock needs it here, because Postgres checks the joined rows
   * again after the wait and not a subquery.
   */
  protected scopeWithBase(extra: SQL): SQL | undefined {
    const { baseScope, ...own } = this.scopeConfigFor({ softDelete: true });
    const owner = this.constructor.name;
    return and(
      scopeFilter(this.tableRef, own as ScopeConfig, owner),
      baseScope && scopeFilter(baseScope.table, baseScope.scope, owner),
      extra,
    );
  }

  /**
   * The row lock an update of `input` will take, so a read before it can take the same one. Taking the weaker lock
   * first and the stronger one later deadlocks against a transaction that inserted a row referencing this one and then
   * updates it. `tables`: every table the update writes (a family child's two). The columns this repository derives from
   * what `input` names (`match:`) are written too; an input that names one itself is refused by the update, not here.
   */
  protected lockFor(input: object, ...tables: PgTable[]): 'update' | 'no key update' {
    let columns = input as Record<string, unknown>;
    try {
      columns = this.deriveColumns(columns, 'update');
    } catch (err) {
      if (!(err instanceof MatchColumnImmutableError)) throw err;
    }
    const written = Object.entries(columns).filter(([, value]) => value !== undefined);
    return written.some(([key]) => tables.some((table) => keyColumns(table).has(key))) ? 'update' : 'no key update';
  }

  /** A row as an INSERT writes it: the timestamps, the scope stamp, then the columns derived from a parent row. */
  protected insertValues(input: Record<string, unknown>): Record<string, unknown> {
    return this.deriveColumns(this.stampScope(this.withTimestamps(input, 'create')), 'create');
  }

  /**
   * Refuse to change or delete a row of an entity whose rows are only ever added (`insert_only`). First in every method
   * that would, before anything is read: the answer is then the same for a row that isn't there, one the caller can't see
   * and an owner they can't read, and the same with events (whose locked read comes before the update) and without.
   */
  private refuseInsertOnly(kind: RowChange['kind']): void {
    const { insertOnly } = this.behaviors;
    if (insertOnly !== undefined && kind !== 'create') throw insertOnlyRefusal(insertOnly, `${kind}d`);
  }

  /**
   * A write that is one bare statement and doesn't go through {@link changing}: run once more when Postgres gave it up and
   * there is no `tx` (RETRY-1).
   */
  protected retried<T>(tx: DrizzleTx | undefined, run: () => Promise<T>): Promise<T> {
    return onceMore(tx, run);
  }

  /**
   * With no `tx`, `write` runs again when Postgres gave it up (`onceMore`, RETRY-1): it holds statements only.
   *
   * Every write of this repository goes through here: `change` says what it is about to do (a batch says it for each
   * row), `write` does it, on the handle it is given. For an entity under no version (`behaviors.version` absent) the write runs at once, on the
   * caller's handle, as if this were not here. Under one, it runs in a transaction — the caller's, or one opened here —
   * that has read the version, refused the write if that is frozen, and holds it still until the write commits
   * (`assertChangeable`, VERSION-1).
   *
   * A change by id whose row isn't there answers `null`, and `write` is not run: nothing holds the version then, and a
   * row that came back meanwhile could be under a frozen one. What isn't asked about (no version, or a version's `label`
   * alone) is left to the write's own `WHERE`.
   *
   * On an entity whose rows are only ever added an update or a delete is refused ({@link refuseInsertOnly}).
   *
   * A family base, a mixin or a hand-written method that issues its own INSERT / UPDATE / DELETE on this table, or locks a
   * row of it, calls this too: a row locked before its version deadlocks against whoever has the version.
   * `no-unguarded-write.test.ts` fails on one that doesn't.
   */
  protected changing<T>(change: NewRow | readonly NewRow[], tx: DrizzleTx | undefined, write: (tx: DrizzleTx | undefined) => Promise<T>): Promise<T>;
  protected changing<T>(change: ChangeById, tx: DrizzleTx | undefined, write: (tx: DrizzleTx | undefined) => Promise<T>): Promise<T | null>;
  protected changing<T>(
    change: RowChange | readonly NewRow[],
    tx: DrizzleTx | undefined,
    write: (tx: DrizzleTx | undefined) => Promise<T>,
  ): Promise<T | null> {
    const { version: tree } = this.behaviors;
    const asked: readonly RowChange[] = [change].flat();
    // Under no version too, and for a write by hand: the methods here have asked it before their first read.
    for (const { kind } of asked) this.refuseInsertOnly(kind);
    const numbering = this.numbering(asked);
    if (numbering !== null) {
      const then = write;
      write = async (handle) => {
        await numbering(handle!);
        return then(handle);
      };
    }
    // A number is read and written in one transaction.
    const run = () => (numbering === null ? onceMore(tx, () => write(tx)) : inTransactionAgain(this.db, tx, write));
    // Under either rule the write is this transaction's or one statement's: without a `tx` it runs again when Postgres gave
    // it up (RETRY-1).
    if (tree === undefined) return run();
    const changes = asked.filter((one) => changeNeedsVersion(tree, this.tableRef, one));
    if (changes.length === 0) return run();
    return inTransactionAgain(this.db, tx, async (handle) => {
      for (const one of askedOnce(tree, this.tableRef, changes)) {
        const there = await assertChangeable(handle, tree, this.tableRef, one, {
          // The row the write matches, and as strongly as it locks it. A deleted row under a frozen version is not there,
          // rather than frozen.
          row: (where) => (one.kind === 'restore' ? this.deletedAnd(where) : this.scopeAnd(where, { softDelete: true })),
          lock: one.kind === 'update' ? this.lockFor(one.input, this.tableRef) : 'update',
          tenant: (table) => this.tenantAxisAbove(table, this.constructor.name),
        });
        if (!there) return null;
      }
      return write(handle);
    });
  }

  /** `values` as an object this repository may write a number into, which is not the caller's. */
  private numberable(values: Record<string, unknown>): Record<string, unknown> {
    return this.behaviors.numbered === undefined ? values : { ...values };
  }

  /** The rows {@link numbering} has filled, so that a write run again numbers them again. */
  private readonly numberedHere = new WeakSet<object>();

  /**
   * What fills the numbered column of the new rows among `changes` that leave it out, or `null` when none does. It takes
   * two statements: the owners are locked first, and only then are their highest numbers read, because a statement that
   * waits for a lock still reads what was there when it began. So two creates for one owner go one after the other.
   * The lock is the weakest that does that: a row that only points at the owner does not wait.
   *
   * The rows are numbered in the order the caller gave them, a number it gave counted as it comes. An upsert numbers each
   * row that names none, and a row that is there keeps its own.
   */
  private numbering(changes: ReadonlyArray<RowChange | NewRow>): ((tx: DrizzleTx) => Promise<void>) | null {
    const { numbered } = this.behaviors;
    if (numbered === undefined) return null;
    const { key, within, owner } = numbered;
    const news = changes.filter((one): one is NewRow => one.kind === 'create').sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    const rows = news.map(({ input }) => input as Record<string, unknown>);
    const ours = new Set(rows.filter((row) => row[key] === undefined || this.numberedHere.has(row)));
    if (ours.size === 0) return null;
    return async (tx) => {
      const group = this.col(within);
      const ownerOf = (row: Record<string, unknown>) => String(keyOf(group, row[within]));
      const id = column(owner, 'id', this.constructor.name);
      const named = [...new Set(rows.flatMap((row) => (row[within] == null ? [] : [ownerOf(row)])))];
      // Under the tenant too: nobody locks another tenant's row, which the insert then refuses.
      const locked = await tx
        .select({ id })
        .from(owner)
        .where(and(sql`${id} = any(cast(${sql.param(named)} as ${sql.raw(id.getSQLType())}[]))`, this.tenantAxisAbove(owner, this.constructor.name)))
        .orderBy(id)
        .for('no key update');
      const ids = locked.map((row) => row.id as string);
      const found = await tx
        .select({ of: group, highest: sql<number>`max(${this.col(key)})` })
        .from(this.tableRef)
        .where(sql`${group} = any(cast(${sql.param(ids)} as ${sql.raw(group.getSQLType())}[]))`)
        .groupBy(group);
      const highest = new Map<string, number>(found.map((one) => [String(keyOf(group, one.of)), Number(one.highest)]));
      for (const row of rows) {
        const of = ownerOf(row);
        const last = highest.get(of);
        if (ours.has(row)) {
          row[key] = Math.min((last ?? 0) + 1, LAST_NUMBER);
          this.numberedHere.add(row);
        }
        highest.set(of, Math.max(last ?? (row[key] as number), row[key] as number));
      }
    };
  }

  /** The operations on this version entity's rows (VERSION-1), for the methods a generated repository offers. */
  protected versionOperations(operation: string): VersionOperations<TEntity> {
    const tree = this.behaviors.version;
    if (tree === undefined || tree.table !== this.tableRef) {
      throw new Error(`${this.constructor.name}.${operation}: this entity is not a version of anything.`);
    }
    this.assertTenantWritable(operation);
    return new VersionOperations(this.db, tree, (where) => this.scopeAnd(where, { softDelete: true }));
  }

  /**
   * Base SELECT query that automatically applies the ambient guards —
   * soft-delete exclusion (when `softDelete`), the user-axis scope (when
   * `userTracking`) and the tenant-axis scope (when `tenantScoped`) —
   * combined with an optional caller `extra` predicate into a SINGLE `WHERE`.
   *
   * Pass the leaf predicate as `extra` rather than chaining a second
   * `.where(...)`: Drizzle's `.where()` OVERRIDES (does not AND) a prior
   * `.where()` on a `$dynamic()` query — `pg-core/query-builders/select.js`
   * is literally `this.config.where = where` — so a chained call silently
   * drops the soft-delete and scope guards. `baseQuery(extra)` is the ONLY
   * safe form.
   *
   * This is not advice: `this.baseQuery().where(...)` is a defect, 17 of them
   * shipped (SCOPE-0, #616), and `src/__tests__/templates/no-basequery-where.test.ts`
   * now fails the build on the shape anywhere under `templates/` or `runtime/`.
   */
  protected baseQuery(extra?: SQL, tx?: DrizzleTx) {
    const query = this.runner(tx).select().from(this.tableRef).$dynamic();
    const where = this.scopeAnd(extra, { softDelete: true });
    const scoped = where ? query.where(where) : query;
    // The builder was fed the WIDENED table (`tableRef`), so Drizzle types its
    // rows as an index signature; what it actually selects is this table's
    // select model. `RowsOf` restores that — which is also what keeps a
    // generated `rows as <Entity>[]` an identity assertion, since the emitted
    // entity type IS `InferSelectModel<typeof <table>>`.
    return scoped as RowsOf<typeof query, InferSelectModel<TTable>>;
  }

  /**
   * This repository's declared scope posture, as ONE value — the same shape the
   * emitted relations manifest carries for each hop (REL-2 §3). Both come from
   * the entity's YAML declaration, which is what keeps the root and the hops from
   * drifting apart (charter I1/I3).
   *
   * `softDelete` is per-CALL: a read and a by-id write pass `true` (apply the lifecycle guards). What must still match a
   * soft-deleted row passes nothing: `restore`, and the integration writes by external id. Everything else is a
   * property of the entity.
   */
  protected scopeConfigFor(opts?: { softDelete?: boolean }): ScopeConfig {
    // `opts.softDelete` means "apply the lifecycle guards". What it applies is decided by the declaration — this
    // entity's own `soft_delete`, a joined-table child's base's (`baseScope`), a part's owner's (`ownerScope`,
    // PART-2), a link's ends' (`ends`, LINK-1) and a base's children's owners' (`children`, FAM-2) — so the flag has one
    // meaning, and `withoutLifecycle` is the one place it is turned off.
    // The keys are listed one by one: one of `ScopeConfig`'s that is missing here is a repository that reads every row.
    const { baseScope, ownerScope, ends, children, seenThrough } = this.behaviors;
    const rest = {
      softDelete: this.behaviors.softDelete,
      userTracking: this.behaviors.userTracking,
      ...(baseScope === undefined ? {} : { baseScope }),
      ...(ownerScope === undefined ? {} : { ownerScope }),
      ...(ends === undefined ? {} : { ends }),
      ...(children === undefined ? {} : { children }),
      ...(seenThrough === undefined ? {} : { seenThrough }),
    };
    const cfg: ScopeConfig = this.behaviors.tenantScoped
      ? { tenantScoped: true, tenantColumn: this.tenantColumn, ...rest }
      : { tenantScoped: false, ...rest };
    return opts?.softDelete === true ? cfg : withoutLifecycle(cfg);
  }

  /**
   * The ambient USER-axis predicate for this repo's table.
   *
   * `undefined` (no filter) when `behaviors.userTracking` is false (the repo is
   * not user-owned) or the requester is a superuser. Otherwise `user_id` is one
   * of the users in scope: the requester in `'user'` scope, `ctx.orgUserIds` in
   * `'org'` (an empty list matches nothing — fail-closed). With no requester, or
   * one with no `userId` in `'user'` scope, it throws. See `tenant-context.ts`
   * for the boundary-install contract.
   *
   * One line, because REL-2 (#587) lifted the axis into `scope-filters.ts`: the
   * same function scopes every HOP of an include tree, and a second copy here is
   * exactly the drift that makes a nested read leak (charter I1/I3).
   */
  protected scopePredicate(): SQL | undefined {
    if (!this.behaviors.userTracking) return undefined;
    return userScopePredicateFor(this.tableRef, this.constructor.name);
  }

  /**
   * The ambient TENANT predicate for this repo's table (ADR-042).
   *
   * Returns `undefined` (no tenant filter) when:
   *   - `behaviors.tenantScoped` is false, or
   *   - `withAllTenants(...)` is in effect (deliberate cross-tenant read).
   *
   * There is no third case: `getTenantId` throws when no tenant is established,
   * so this either filters or raises. It never quietly reads across tenants.
   * Same lift as `scopePredicate` above.
   */
  protected tenantPredicate(): SQL | undefined {
    return tenantAxisPredicate(
      this.tableRef,
      this.scopeConfigFor(),
      this.constructor.name,
    );
  }

  /**
   * The ROOT filter of every generated read (READ-1 §3.2) — the caller's
   * {@link RowFilter} AND this repository's scope, as one `RAW` callback for the
   * relational query builder:
   *
   *   `where: { RAW: this.rootFilter((t) => inArray(t.id, ids)) }` — a keyed read
   *   `where: { RAW: this.rootFilter(query?.where) }`             — `list()`
   *
   * It is the read's WHOLE root `where`: one predicate, rendered on the alias.
   *
   * **Both halves render against the table RQBv2 hands the callback, never
   * `this.tableRef`.** The relational builder ALIASES the root
   * (`from "regions" as "d0"`), so a predicate built against this repository's
   * own handle — or a caller's pre-rendered SQL — renders
   * `"regions"."deleted_at"`: an invalid reference to a FROM-clause entry, and
   * the read fails (REL-2 §10 Found #9; #840 for the caller's `where`).
   *
   * The assembly is `scopeAndOn(table, …)` — the SAME one `scopeAnd()` uses on the
   * core builder — and its scope half is the predicate the manifest's
   * `hopScope` applies at every hop, so the root and the hops cannot disagree
   * (charter I3). Renders `true` when nothing applies, because a `RAW` slot
   * takes a `SQL`.
   *
   * Generic in its OWN table parameter, not the class's `TTable`: `T` is
   * inferred from the RQBv2 `RAW` slot the result is handed to (the concrete
   * aliased table), so `(t) => eq(t.id, id)` is typed even inside a capability
   * mixin, whose base sees `TTable` only as `PgTable` — and a class-typed
   * `(table: TTable) => SQL` return would put `TTable` in a contravariant
   * position and stop a concrete repository fitting `RepositoryCtor`.
   */
  protected rootFilter<T extends PgTable>(where?: RowFilter<T>): (table: T) => SQL {
    return (table: T) =>
      this.scopeAndOn(table, where?.(table), { softDelete: true }) ?? sql`true`;
  }

  /**
   * The row filter and the `offset` of a generated `list` that can ask for `extras` or `with`. The `list` hands the
   * filter to {@link rootFilter}, as it does its caller's.
   *
   * Postgres works a statement's output out for every row an OFFSET then drops, so a far page would pay for the custom
   * fields and the joined rows of every page before it. With an offset above 0 and either asked for, the page's ids are
   * picked first, by a subquery that selects nothing but `id` under the same filter, scope, order, `limit` and `offset`,
   * and the outer read is filtered to those ids, with no offset of its own. It is still one statement, so a page is one
   * moment's rows. The outer read keeps the caller's filter and the scope: an id alone never reads a row. Any other read
   * is as it was.
   *
   * The caller keeps its `orderBy`: `in (…)` gives no order.
   */
  protected pageByIds<T extends PgTable>(
    query: (ListOptions<T> & { with?: unknown; extras?: unknown }) | undefined,
    tx?: DrizzleTx,
  ): { where: RowFilter<T> | undefined; offset: number | undefined } {
    const where = query?.where;
    const offset = query?.offset;
    if (offset === undefined || offset <= 0 || (query?.extras === undefined && query?.with === undefined)) {
      return { where, offset };
    }
    // Its own name for the table: `where` and `sort` may correlate a subquery of theirs to the row they are handed.
    const inner = aliasedTable(this.tableRef, 'page_ids') as unknown as T;
    let ids = this.runner(tx)
      .select({ id: column(inner, 'id', this.constructor.name) })
      .from(inner as PgTable)
      .where(this.rootFilter<T>(where)(inner))
      .$dynamic();
    const sorted = this.orderByOn(inner, query?.sort);
    if (sorted) ids = ids.orderBy(...sorted);
    if (query?.limit !== undefined) ids = ids.limit(query.limit);
    ids = ids.offset(offset);
    return {
      where: (table) => and(where?.(table), inArray(column(table, 'id', this.constructor.name), ids)),
      offset: undefined,
    };
  }

  /**
   * Refuse an EMPTY column mask (READ-1 §2.4). It selects no columns at runtime
   * and types as an empty row — never what a caller meant. `NonEmptyMask`
   * rejects the literal `{}` at compile time; this catches a mask built at
   * runtime.
   *
   * "Empty" is judged AFTER dropping `undefined`-valued keys: Drizzle ignores
   * them, so `{ name: undefined }` selects exactly what `{}` does — nothing at
   * the root, and with a `with` a row of relations only. Those keys are dropped
   * from the mask that is sent, and a mask left with no key throws.
   *
   * Returns the mask typed as plain `C` — WITHOUT the `NonEmptyMask` brand — so
   * the query config Drizzle infers its result from carries `columns: C`, the
   * same `C` the generated `<Entity>Result<W, C>` names. With the brand still on
   * it the two results are distinct deferred types, and since 1.0.0-rc.5 the
   * generated `rows as <Entity>Result<W, C>` is a TS2352 (measured).
   */
  protected checkColumns<C>(columns: (C & NonEmptyMask<C>) | undefined): C | undefined {
    if (columns === undefined || columns === null || typeof columns !== 'object') {
      return columns as C | undefined;
    }
    const defined = Object.entries(columns as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );
    if (defined.length === 0) {
      throw new Error(
        `${this.constructor.name}: an empty \`columns\` mask selects nothing — ` +
          'name at least one column (a key set to `undefined` names none), or omit `columns` for the whole row.',
      );
    }
    return Object.fromEntries(defined) as C;
  }

  /** The key an id is compared by, the database's spelling ({@link keyOf}). */
  protected idKey(id: unknown): unknown {
    return id === null || id === undefined ? id : keyOf(this.col('id'), id);
  }

  /**
   * De-duplicate an id list by {@link idKey}, keeping first-occurrence order —
   * so `'A0EE…'` and `'a0ee…'` are one id, read once.
   */
  protected uniqueIds(ids: readonly string[]): string[] {
    const seen = new Set<unknown>();
    const unique: string[] = [];
    for (const id of ids) {
      const key = this.idKey(id);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(id);
    }
    return unique;
  }

  /**
   * The column mask a by-ids read sends: the caller's, with `id` guaranteed
   * selected so the rows can be put back in input order. `stripId` says whether
   * the caller's mask omitted `id`, in which case `inInputOrder` removes it again
   * and the result is exactly what the caller's mask types it as.
   *
   *   - no mask, or a mask that already selects `id` → unchanged;
   *   - an INCLUSION mask (any `true`) without `id` → `id: true` added;
   *   - an EXCLUSION mask (only `false`s) that excludes `id` → that key dropped
   *     (adding `id: true` would turn it into a one-column inclusion mask) — and
   *     if `id` was the ONLY exclusion, no mask at all: an empty `{}` selects no
   *     root column, so Drizzle throws without a `with` and, with one, returns
   *     rows with no `id` to order by (READ-1 review #1).
   */
  protected byIdsColumns<C>(columns: C): { columns: C | undefined; stripId: boolean } {
    if (columns === undefined || columns === null || typeof columns !== 'object') {
      return { columns, stripId: false };
    }
    const mask = columns as Record<string, boolean | undefined>;
    if (mask['id'] === true) return { columns, stripId: false };
    const inclusion = Object.values(mask).some((v) => v === true);
    if (inclusion) {
      return { columns: { ...mask, id: true } as C, stripId: true };
    }
    if (mask['id'] === false) {
      const { id: _excluded, ...rest } = mask;
      return { columns: Object.keys(rest).length === 0 ? undefined : (rest as C), stripId: true };
    }
    return { columns, stripId: false };
  }

  /**
   * Put by-id rows back in the caller's order (first occurrence), dropping
   * nothing and inventing nothing: an id with no row is absent. With `stripId`,
   * removes the `id` key a mask that omitted it was given by `byIdsColumns`.
   *
   * A row WITHOUT an `id`, or one no input id claims, is a defect in the read,
   * not a missing row, so it THROWS rather than being silently dropped.
   */
  protected inInputOrder<TRow extends object>(
    rows: readonly TRow[],
    ids: readonly string[],
    stripId: boolean,
  ): TRow[] {
    const byId = new Map<unknown, TRow>();
    for (const row of rows) {
      const id = (row as Record<string, unknown>)['id'];
      if (id === undefined || id === null) {
        throw new Error(
          `${this.constructor.name}.findByIds: a row came back without an \`id\` — ` +
            'the statement must select it to order by it. This is a bug in the read, not a missing row.',
        );
      }
      byId.set(this.idKey(id), row);
    }
    const ordered: TRow[] = [];
    for (const id of ids) {
      const key = this.idKey(id);
      const row = byId.get(key);
      if (row === undefined) continue;
      byId.delete(key);
      if (stripId) delete (row as Record<string, unknown>)['id'];
      ordered.push(row);
    }
    // A row the database returned for this `in (…)` that no input id claims means
    // `idKey` spells this key differently from Postgres — the row was matched in
    // SQL and would be silently dropped here. Loud, not lossy.
    if (byId.size > 0) {
      throw new Error(
        `${this.constructor.name}.findByIds: ${byId.size} row(s) matched in SQL but no input id ` +
          `claims them (key type '${this.col('id').getSQLType()}') — idKey does not canonicalise ` +
          'this key the way Postgres does. This is a bug in the read, not a missing row.',
      );
    }
    return ordered;
  }

  /**
   * Render a {@link ListOptions.sort} against a SPECIFIC table handle.
   *
   * The handle matters: the relational query builder aliases the root table and
   * hands the alias to an `orderBy` callback, so an expression built against this
   * repository's own table would reference a name that is not in scope there.
   * Passing the table in is what lets one sort description serve both paths
   * (REL-2 §2.4).
   */
  protected orderByOn(
    table: PgTable,
    sort?: readonly SortTerm[],
  ): SQL[] | undefined {
    if (!sort || sort.length === 0) return undefined;
    return sort.map((term) => {
      if ('value' in term) return sql`${(term.direction === 'asc' ? asc : desc)(term.value(table))} nulls last`;
      const col = column(table, term.column, this.constructor.name);
      return (term.direction === 'asc' ? asc : desc)(col);
    });
  }

  /**
   * The tenant column's property key — `behaviors.tenantColumn` (#791). Every
   * tenant read and write in this class and the family bases goes through here,
   * never through a literal. Only meaningful when `behaviors.tenantScoped`;
   * asking an unscoped repository for it is a bug, so it throws.
   */
  protected get tenantColumn(): string {
    const b = this.behaviors;
    if (!b.tenantScoped) {
      throw new Error(
        `${this.constructor.name}: no tenant column — behaviors.tenantScoped is false.`,
      );
    }
    return b.tenantColumn;
  }

  /**
   * The tenant column resolved on this repository's table. Throws, naming the
   * repository, when the table has no such column — so a wrong `tenantColumn`
   * fails a WRITE as loudly as a read (Drizzle would otherwise drop an unknown
   * insert key and the row would land in the null-tenant partition).
   */
  protected tenantColumnRef(owner: string): PgColumn {
    return column(this.tableRef, this.tenantColumn, owner);
  }

  /**
   * What an insert writes into the scope columns: the tenant ({@link stampTenant}),
   * then the user the row belongs to ({@link ownerOfNew}, USER-1). Every insert
   * goes through here, so no statement can put a row in another tenant or in
   * another user's name.
   */
  protected stampScope(input: Record<string, unknown>): Record<string, unknown> {
    const data = this.stampTenant(input);
    if (!this.behaviors.userTracking) return data;
    // Resolved on the table first: Drizzle drops an insert key the table does not have.
    this.col(USER_KEY);
    return { ...data, [USER_KEY]: ownerOfNew(data[USER_KEY] as string | null | undefined, this.constructor.name) };
  }

  /** Refuse an UPDATE payload that names another tenant, or a user out of the requester's scope. */
  protected guardScopeOnUpdate(input: Record<string, unknown>): Record<string, unknown> {
    const data = this.guardTenantOnUpdate(input);
    if (this.behaviors.userTracking && data[USER_KEY] !== undefined) {
      assertUserInScope(data[USER_KEY] as string | null, this.constructor.name);
    }
    return data;
  }

  /**
   * Refuse a write that names a row the caller can't read: a part's owner (PART-2), a link's ends (LINK-1), a checked
   * reference (REF-2). The answer is the one an id that names no row gets, so it never says that the row exists. One
   * read for each such key the write names, none for any other.
   *
   * `lifecycle: false` leaves soft deletes out, for the upserts: a sync or a natural-key upsert finds a row whatever
   * became of the one it follows, and may write it back whole.
   *
   * `current` is the rows the write matches, as its own `WHERE` says them. A key every one of them already has passes: a
   * form that sends the whole row back must not fail on another column. It is asked only after a refusal, and in the
   * database, which reads `A0EE…` as `a0ee…`. Such keys are returned, and an update sets them over its input: each is the
   * column itself, so a key somebody clears between this and the write isn't put back by a caller who can't name it.
   *
   * `row` is the id or external id of the row written, for the error about a person ({@link personNotMember}).
   */
  protected async assertFollowedReadable(
    input: Record<string, unknown>,
    tx?: DrizzleTx,
    opts: { lifecycle?: boolean; current?: SQL; row?: string } = {},
  ): Promise<KeptKeys> {
    this.assertHasTenantToName('a write');
    const { refused, kept } = await this.askFollowed(input, this.runner(tx), opts);
    if (refused !== null) throw this.missingReference(refused.named, refused.value, opts.row);
    return kept;
  }

  /**
   * What {@link assertFollowedReadable} finds: the first key of `input` it refuses, `null` when the write may name them all,
   * and the keys that passed only because the rows have them.
   */
  protected async askFollowed(
    input: Record<string, unknown>,
    on: DrizzleClient,
    opts: { lifecycle?: boolean; current?: SQL } = {},
  ): Promise<{ refused: { named: NamedRow; value: unknown } | null; kept: KeptKeys }> {
    const kept: Record<string, SQL> = {};
    for (const named of this.followed()) {
      const value = input[named.key];
      if (value === undefined || value === null) continue;
      if ((await this.readableAmong(named, [value], on, opts.lifecycle !== false))(value)) continue;
      if (opts.current !== undefined && named.of === this.tableRef && (await this.rowsHave(named.key, value, opts.current, on))) {
        kept[named.key] = sql`${this.col(named.key)}`;
        continue;
      }
      return { refused: { named, value }, kept };
    }
    return { refused: null, kept };
  }

  /** Which of `values` name a row the caller can read, in one statement. */
  private async readableAmong(
    named: NamedRow,
    values: readonly unknown[],
    on: DrizzleClient,
    lifecycle: boolean,
  ): Promise<(value: unknown) => boolean> {
    const { table } = named;
    const owner = `${this.constructor.name}.${named.key}`;
    const scope = lifecycle ? named.scope : withoutLifecycle(named.scope);
    const where = and(
      scopeFilter(table, scope, owner),
      // A reference's scope says whose row it may be, a tenant of its own or none (`cross_tenant: true`).
      named.reference || scope.tenantScoped ? undefined : this.tenantAxisAbove(table, owner),
    );
    return rowsNamed(on, table, column(table, named.column ?? 'id', owner), values, where);
  }

  /** Whether every row of this table that `current` matches holds `value` under `key`. `false` when it matches none. */
  private async rowsHave(key: string, value: unknown, current: SQL | undefined, on: DrizzleClient): Promise<boolean> {
    const held = this.col(key);
    // `coalesce`: an empty key is not this one, and `bool_and` would leave it out.
    const same = sql<boolean | null>`bool_and(coalesce(${eq(held, value)}, false))`;
    const [found] = await on.select({ same }).from(this.tableRef).where(current);
    return found?.same === true;
  }

  private missingReference(named: NamedRow, value: unknown, row?: string): MissingReferenceError {
    const owner = `${this.constructor.name}.${named.key}`;
    const key = column(named.of, named.key, owner).name;
    // A person nobody here may see. One sentence for somebody who left, a stranger and an id of nobody: which one it is, isn't said.
    const seen = named.scope.seenThrough ?? named.scope.baseScope?.scope.seenThrough;
    const why = seen && `${key} names ${String(value)}, who isn't among the people this write may name: they left, never had a row in "${getTableName(seen.table)}" here, or the id is nobody's.`;
    return new MissingReferenceError(key, String(value), getTableName(named.table), why ? { why, row: row ?? null } : undefined);
  }

  /**
   * The keys of a row that name a row this write asks about: a part's owner, a link's ends, for a family child its
   * base's owner (a child's flat input can name that one, and a write of the child's own half never does), and the
   * checked references.
   */
  protected followed(): NamedRow[] {
    const { ownerScope, ends = [], baseScope, references = [] } = this.behaviors;
    const own = [...(ownerScope ? [ownerScope] : []), ...ends].map((row) => ({ ...row, of: this.tableRef }));
    const checked = references.map((row) => ({ ...row, of: this.tableRef, reference: true as const }));
    const ofBase = baseScope?.scope.ownerScope;
    return [...own, ...(baseScope && ofBase ? [{ ...ofBase, of: baseScope.table }] : []), ...checked];
  }

  /**
   * The tenant axis on a row above this one, on `table`: a part's owner, the version it is under, or that one's owner.
   * An owner's scope has its axis off, because the key pins it. It is asked here on the part's own tenant column, which
   * the owner has too (P5). The tenant's own table has no such column and keeps its axis in the scope, on `id`, so there
   * that one is asked (TEN-2). What the tenant itself is a part of has no tenant, and is asked for none.
   */
  private tenantAxisAbove(table: PgTable, owner: string): SQL | undefined {
    for (let above = this.behaviors.ownerScope; above !== undefined; above = above.scope.ownerScope) {
      if (above.table === table && above.scope.tenantScoped) return tenantAxisPredicate(table, above.scope, owner);
    }
    return this.isTenantItself ? undefined : tenantAxisPredicate(table, this.scopeConfigFor(), owner);
  }

  /**
   * Stamp the tenant column onto an insert from the ambient tenant. No-op
   * unless `behaviors.tenantScoped`, and on the tenant's own table: a new row
   * there is a new tenant, so it is in nobody's and asks for none (TEN-2).
   *
   * An explicitly-supplied tenant value does NOT win. The point of an ambient
   * scope is that ordinary request-scope code cannot name a tenant, and a
   * payload carrying its own tenant value is exactly code naming one — a DTO
   * field that slipped through, a spread of an untrusted body. `scopeAnd()`
   * guards which rows a statement can SEE; nothing but this guards what an
   * insert WRITES. So an explicit value is honoured only when it AGREES with
   * the ambient tenant, and otherwise throws `CrossTenantWriteError`.
   *
   * The two deliberate ways across the boundary both stay open:
   *   - `withTenantScope(tenantId, fn)` moves the ambient tenant, so the write
   *     agrees with it and is auditable at the call site;
   *   - `withAllTenants(fn)` drops the tenant entirely, and there an explicit
   *     tenant value is MANDATORY and may name any tenant — nothing else can
   *     supply one. Omitting it throws `MissingTenantIdError`.
   *
   * Named `stampTenant`, not `withTenant`, to leave `withTenantScope` (the ALS
   * hatch) unambiguous.
   */
  protected stampTenant(input: Record<string, unknown>): Record<string, unknown> {
    if (!this.behaviors.tenantScoped || this.isTenantItself) return input;
    const owner = this.constructor.name;
    const key = this.tenantColumn;
    const dbColumn = this.tenantColumnRef(owner).name;
    const explicit = input[key];
    // Every way out of this method passes here: a table whose rows all belong to a tenant refuses "none" by name,
    // whoever said it (the context or the payload).
    const stamped = (tenant: unknown): Record<string, unknown> => {
      if (tenant === null && !this.behaviors.tenantNullable) throw new TenantRequiredError(owner, dbColumn);
      return tenant === explicit ? input : { ...input, [key]: tenant };
    };

    // Cross-tenant tooling: no ambient tenant to agree with, so the caller must
    // name the owner — and may name any of them.
    if (tryGetRequester()?.tenantScope === 'all') {
      if (explicit === undefined) throw new MissingTenantIdError(owner);
      return stamped(explicit);
    }

    // Resolved BEFORE the explicit check, so a boundary is still demanded when
    // the payload carries a tenant.
    const tenantId = getTenantId(owner);

    if (explicit !== undefined) {
      if (explicit !== tenantId) {
        throw new CrossTenantWriteError(
          owner,
          `create() was given ${dbColumn} ${describeTenant(explicit)} while ` +
            `acting within ${describeTenant(tenantId)}`,
        );
      }
      return stamped(explicit);
    }

    return stamped(tenantId);
  }

  /**
   * Reject a tenant-column value in an UPDATE payload that disagrees with the ambient
   * tenant. No-op unless `behaviors.tenantScoped`.
   *
   * `scopeAnd()` guards WHICH row an update touches; it says nothing about what
   * is written into it. Without this, a caller could re-parent their own row
   * into another tenant — `update(myRowId, { <tenantColumn>: other })` — which is a
   * cross-tenant write dressed as an ordinary edit, and one that leaves no
   * trace in the WHERE clause to notice.
   *
   * An agreeing value is allowed so that round-tripping a row keeps working.
   */
  protected guardTenantOnUpdate(
    input: Record<string, unknown>,
  ): Record<string, unknown> {
    if (!this.behaviors.tenantScoped) return input;
    const owner = this.constructor.name;
    const key = this.tenantColumn;
    const dbColumn = this.tenantColumnRef(owner).name;
    const explicit = input[key];
    if (explicit === undefined) return input;

    const tenantId = getTenantId(owner);
    if (explicit !== tenantId) {
      throw new CrossTenantWriteError(
        owner,
        `update() was given ${dbColumn} ${describeTenant(explicit)} while ` +
          `acting within ${describeTenant(tenantId)}`,
      );
    }
    return input;
  }

  /**
   * Refuse a by-id write while the tenant filter is deliberately dropped.
   *
   * Inside `withAllTenants(...)` the tenant predicate is gone, so
   * `scopeAnd(eq(id, …))` matches whichever tenant owns that id — the
   * statement's blast radius is every tenant at once. Reading across tenants is
   * a choice a caller can reasonably make; updating or deleting a row without
   * naming whose it is never is. `withTenantScope(tenantId, fn)` is the way to
   * do it deliberately, and it keeps working.
   *
   * Inserts are handled separately, by `stampTenant()` — there the caller CAN
   * name the owner, and must.
   */
  protected assertTenantWritable(operation: string): void {
    this.assertHasTenantToName(operation);
    if (!this.behaviors.tenantScoped) return;
    if (tryGetRequester()?.tenantScope !== 'all') return;
    throw new CrossTenantWriteError(
      this.constructor.name,
      `${operation} by id is not available inside withAllTenants() — with the ` +
        'tenant filter dropped it would match whichever tenant owns that id',
    );
  }

  /**
   * No write of a part of the tenant that has no tenant column runs inside `withAllTenants()`, an insert included (TEN-2).
   * Its key names a row above it, so nothing in the write says whose row it is, or whose its event is. A link has the same
   * rule ({@link JunctionIntegrationRepository}).
   */
  private assertHasTenantToName(operation: string): void {
    if (tryGetRequester()?.tenantScope !== 'all' || !isUnderTheTenant(this.scopeConfigFor())) return;
    throw new CrossTenantWriteError(
      this.constructor.name,
      `${operation} is not available inside withAllTenants(), because the row has no tenant column to name its tenant in`,
    );
  }

  /**
   * Combine every ambient guard — soft-delete, the user-axis scope, the
   * tenant-axis scope — with a caller `extra` predicate into one `SQL`, rendered
   * against `table`. Returns `undefined` when nothing applies.
   *
   * This is the ONLY place a guard is added. Its two callers differ only in the
   * handle: {@link scopeAnd} passes this repository's own table (the core
   * builder — `baseQuery()`, `count()`, `update()`, `delete()`), and
   * {@link rootFilter} passes the aliased root RQBv2 hands its `RAW` callback
   * (every generated read).
   *
   * On the scoped client (SCOPE-1) a guard the client is adding to the same
   * statement is `true` here, so the SQL holds it once (`repositoryScope`).
   */
  protected scopeAndOn(
    table: PgTable,
    extra: SQL | undefined,
    opts?: { softDelete?: boolean },
  ): SQL | undefined {
    const scope = repositoryScope(table, this.scopeConfigFor(opts), this.constructor.name);
    if (!scope) return extra;
    if (!extra) return scope;
    return and(scope, extra);
  }

  /** {@link scopeAndOn} on this repository's own table — the core builder's form. */
  protected scopeAnd(
    extra?: SQL,
    opts?: { softDelete?: boolean },
  ): SQL | undefined {
    return this.scopeAndOn(this.tableRef, extra, opts);
  }

  /**
   * Run the scope's boundary checks without building a statement: a missing
   * requester / tenant throws here exactly as it would on a read. For a read that short-circuits before issuing one (`findByIds([])`), so
   * a forgotten boundary fails the same way whatever the input.
   */
  protected assertReadScope(): void {
    this.scopeAnd(undefined, { softDelete: true });
  }

  /**
   * Fill the columns the database DERIVES from a parent row, in the same
   * statement as the write (RFC-0006 §2.4): a `match:` column is a copy of one
   * of the parent's columns, never client input. The identity here; a generated
   * repository whose entity has such a column overrides it and returns the data
   * with each derived column set to a scalar subquery on the parent's primary key.
   *
   * Runs after the scope stamp / timestamps (create) or the scope guard
   * (update), so it sees the final payload. `mode` is 'update' for an `update()`:
   * the override re-derives a column only when the payload changes a foreign key
   * it is derived from, and refuses a payload that names the column itself.
   */
  protected deriveColumns(
    data: Record<string, unknown>,
    _mode: 'create' | 'update',
  ): Record<string, unknown> {
    return data;
  }

  /**
   * Merge timestamp fields into an input object.
   * - mode='create': adds createdAt and updatedAt
   * - mode='update': adds updatedAt only
   *
   * No-op when timestamps behavior is disabled.
   */
  protected withTimestamps(
    input: Record<string, unknown> & { readonly [WRITES_FIELDS]?: true },
    mode: 'create' | 'update',
  ): Record<string, unknown> {
    if (!this.behaviors.timestamps) return input;
    const now = new Date();
    if (mode === 'create') {
      return { ...input, createdAt: now, updatedAt: now };
    }
    return { ...input, updatedAt: input[WRITES_FIELDS] ? laterThanStored(this.col('updatedAt'), now) : now };
  }

  /**
   * A {@link RowFilter}: "this row's parent (by a `belongs_to` FK) is not
   * soft-deleted".
   *
   * Use this in custom repository methods when you need "rows reachable
   * from an active parent". The default findAll / findById behavior is
   * NOT changed by this helper — opt in explicitly where needed.
   *
   * ADR-021 — Soft-delete cascade: Option A (filter at query time).
   * `on_delete` FK rules do not fire for soft-deletes; use this helper
   * instead of expecting cascade semantics on the DB level.
   *
   * The `EXISTS` correlates on the FK of the handle it is GIVEN — the aliased
   * root on a generated read — never on this repository's own table, which the
   * relational builder aliased away (READ-1 §4; the FROM-clause class of #840).
   *
   * Example:
   *   async listActiveMessages(): Promise<Message[]> {
   *     return this.list({ where: this.activeParentFilter(conversations, 'conversationId') });
   *   }
   *
   * @param parentTable  The Drizzle table object for the parent entity.
   * @param fkKey  camelCase key of the FK column on this (child) table that references parent.id.
   */
  protected activeParentFilter(
    parentTable: PgTable,
    fkKey: string,
  ): (table: PgTable) => SQL {
    const owner = this.constructor.name;
    return (table: PgTable) => sql`EXISTS (
      SELECT 1 FROM ${parentTable} p
      WHERE p.id = ${column(table, fkKey, owner)}
        AND p.deleted_at IS NULL
    )`;
  }
}
