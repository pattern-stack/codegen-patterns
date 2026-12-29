
import { Injectable, Inject } from '@nestjs/common';

import { eq, inArray } from 'drizzle-orm';
import { DRIZZLE } from '@shared/constants/tokens';
import type { DrizzleClient, DrizzleTx } from '@shared/types/drizzle';
// REL-2 (#587): the generated relation graph. `Relations` binds the repository's
// third type parameter; `IncludeOf`/`ResultOf` are what make a `with` include
// typed. Generated code reaching a generated manifest — the runtime package never
// sees it (REL-1 §4).
import type { ColumnsOf, IncludeOf, Relations, ResultOf } from '../../generated/relations';
import { BaseRepository } from '@shared/base-classes/base-repository';
import type { BehaviorConfig, ListOptions, ReadOptions, RowFilter } from '@shared/base-classes/base-repository';
import { atMostOne } from '@shared/base-classes/inheritance';
import { tickets, type Ticket } from './ticket.entity';
// SHAPES-1: type-only, for the HTTP result types below (the shapes file imports this one's types back, types only).
import type { TicketShapes, TicketResultOfRead } from './ticket.shapes';

/**
 * The root column mask a ticket read may take — `{ id?: boolean; … }`
 * (READ-1 §2.2). Inclusion (`true`s) or exclusion (`false`s); never empty.
 */
export type TicketColumns = ColumnsOf<'tickets'>;

/**
 * The relation keys a ticket read may include — the `with` surface of
 * `tickets` in this project's graph.
 *
 * `TWith` / `TColumns` are inferred AT THE CALL SITE. Annotating an include or a
 * mask literal with these types widens it and loses the exact result shape, so
 * hoist one into a `const` WITHOUT a type annotation (or with `as const`).
 */
export type TicketInclude = IncludeOf<'tickets'>;

/** The default `TWith` — no include. */
export type TicketNoInclude = globalThis.Record<string, never>;

/**
 * The row a ticket read resolves to: each included relation nested
 * exactly as asked, the root narrowed by `TColumns` (`undefined` ⇒ every column).
 * `TicketResult` alone is the plain row; `TicketResult<TWith>` is the row
 * with that include. The mask is SECOND so a one-argument `TicketResult<…>`
 * is always an include, never a mask (READ-1 §2.2).
 */
export type TicketResult<
  TWith extends TicketInclude = TicketNoInclude,
  TColumns extends TicketColumns | undefined = undefined,
> = ResultOf<'tickets', TWith, TColumns>;

/**
 * The shape an HTTP read returns: the row, plus any allowlisted relation.
 *
 * The controller merges allowlisted fragments at REQUEST time, so which relations
 * are present is not statically known — one of finitely many literals, but not a
 * single one. So the handler's result type is the widened form: every relation
 * OPTIONAL, the row's own columns required. `TicketResult<TicketInclude>`
 * (the fully-included shape) would be wrong here — it claims every relation is
 * always present, which no single request produces.
 *
 * Internal callers keep the exact inferred type, because `TWith` is inferred at
 * the call site (REL-2 §2.3/§5.2).
 */
/*
 * SHAPES-1: the body is the route's default shape (`TicketShapes.http.detailed` / `.http.summary`), exact, plus
 * any RELATION an allowlisted `?include=` adds, optional. Only relation keys are added: a column the shape leaves out
 * stays out of the type. A relation the shape already reads keeps the shape's type (an include that widens a
 * reference to the full row returns more than it types, never less).
 */
type TicketApiShape<TShape> = TShape &
  globalThis.Partial<
    globalThis.Omit<
      globalThis.Pick<TicketResult<TicketInclude>, keyof TicketInclude & keyof TicketResult<TicketInclude>>,
      keyof TShape
    >
  >;
export type TicketApiResult = TicketApiShape<
  TicketResultOfRead<typeof TicketShapes.http.detailed>
>;
/** A row of the list route's page: the HTTP summary's columns and references, plus any allowlisted relation. */
export type TicketApiSummary = TicketApiShape<
  TicketResultOfRead<typeof TicketShapes.http.summary>
>;

@Injectable()
export class TicketRepository extends BaseRepository<Ticket, typeof tickets, Relations> {
  readonly table = tickets;

  // Behaviors declared in YAML -> generated as config object
  protected override readonly behaviors: BehaviorConfig = {
    timestamps: true,
    softDelete: false,
    userTracking: false,
    tenantScoped: false,
  };

  constructor(@Inject(DRIZZLE) db: DrizzleClient<Relations>) {
    super(db);
    // Every read runs on db.query.tickets — fail HERE, naming the cause,
    // if the injected client was built without the relations manifest.
    this.requireRelationalQuery('tickets');
    // findById / findByIds / list are defined below, so a pattern base class or
    // capability mixin overriding one of them would never run — throw, naming it.
    this.claimGeneratedReads(TicketRepository);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The read surface (READ-1, docs/specs/READ-1.md; REL-2 #587)
  //
  // Every read takes the same shape knobs — a root `columns` mask and a
  // typed `with` include — inferred at the call site. The signatures live HERE,
  // not on the base: with `TRelations` and the table key as naked type
  // parameters, `DBQueryConfig<…>['with']` is a TS2536 (REL-2 §2.1).
  //
  // ONE execution path for the read surface below — `findById`, `findByIds`,
  // `list` and every plain `queries:` / `belongs_to` finder run on RQBv2
  // (`db.query.tickets`), with or without options. (`count`, and a
  // `via:` / `select:` finder, keep the core builder's `scopeAnd`.) The root
  // predicate is ONE call — `this.rootFilter(where)`, the caller's row filter AND
  // this repository's scope, both rendered against the table RQBv2 hands the
  // callback. RQBv2 ALIASES the root (`"tickets" as "d0"`), so
  // anything rendered against the real table name would not be in scope there
  // (REL-2 §10 Found #9, #840). Every HOP is scoped by the relations manifest.
  //
  // Depth is uncapped here: charter I4 asks for ONE statement, not a shallow
  // one. The depth cap is an HTTP concern (`api.includes.max_depth`).
  // ═══════════════════════════════════════════════════════════════════════

  override async findById<W extends TicketInclude = TicketNoInclude, C extends TicketColumns | undefined = undefined>(
    id: string,
    opts?: ReadOptions<W, C>,
  ): Promise<TicketResult<W, C> | null> {
    const row = await this.db.query.tickets.findFirst({
      where: { RAW: this.rootFilter((t) => eq(t.id, id)) },
      columns: this.checkColumns<C>(opts?.columns),
      with: opts?.with,
    });
    return (row as TicketResult<W, C> | undefined) ?? null;
  }

  /**
   * One statement for many ids (READ-1 §2.4): `[]` issues none (after the scope's
   * boundary check), duplicates are
   * read once, rows come back in INPUT order, and a missing / soft-deleted /
   * out-of-scope id is simply absent. A mask that omits `id` still orders — `id`
   * is selected and stripped again. Not chunked: Postgres caps a statement at
   * 65 535 parameters.
   */
  override async findByIds<W extends TicketInclude = TicketNoInclude, C extends TicketColumns | undefined = undefined>(
    ids: readonly string[],
    opts?: ReadOptions<W, C>,
  ): Promise<Array<TicketResult<W, C>>> {
    const unique = this.uniqueIds(ids);
    if (unique.length === 0) {
      // No statement — but the same boundary check one would make (strict throws).
      this.assertReadScope();
      return [];
    }
    const mask = this.byIdsColumns(this.checkColumns<C>(opts?.columns));
    const rows = await this.db.query.tickets.findMany({
      where: { RAW: this.rootFilter((t) => inArray(t.id, unique)) },
      columns: mask.columns,
      with: opts?.with,
    });
    return this.inInputOrder(rows, unique, mask.stripId) as Array<TicketResult<W, C>>;
  }

  /**
   * `where` is a ROW FILTER — `(t) => eq(t.name, x)` — never a pre-rendered SQL:
   * it is handed the aliased root. `sort` is column keys, rendered the same way.
   */
  override async list<W extends TicketInclude = TicketNoInclude, C extends TicketColumns | undefined = undefined>(
    query?: ListOptions<typeof tickets> & ReadOptions<W, C>,
    tx?: DrizzleTx,
  ): Promise<Array<TicketResult<W, C>>> {
    const sort = query?.sort;
    const page = this.pageByIds(query, tx);
    // A caller's transaction was opened by this client, so it carries the same relations.
    const rows = await (this.runner(tx) as typeof this.db).query.tickets.findMany({
      where: { RAW: this.rootFilter(page.where) },
      columns: this.checkColumns<C>(query?.columns),
      with: query?.with,
      orderBy: sort === undefined || sort.length === 0 ? undefined : (t) => this.orderByOn(t, sort) ?? [],
      limit: query?.limit,
      offset: page.offset,
    });
    return rows as Array<TicketResult<W, C>>;
  }

  /**
   * `where` is a ROW FILTER over THIS table. Overridden only to type it: inside a
   * capability mixin the base's `count` is typed over `PgTable`, which would let
   * another table's filter through — and, where column names coincide, count on
   * the wrong predicate (READ-1 review R-1).
   */
  override async count(where?: RowFilter<typeof tickets>): Promise<number> {
    return super.count(where);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Declarative queries (from queries: block in entity YAML)
  // ═══════════════════════════════════════════════════════════════════════

  async findByAssigneeId<W extends TicketInclude = TicketNoInclude, C extends TicketColumns | undefined = undefined>(
    assigneeId: string,
    opts?: ReadOptions<W, C>,
  ): Promise<TicketResult<W, C> | null> {
    const rows = await this.db.query.tickets.findMany({
      where: { RAW: this.rootFilter((t) => eq(t.assigneeId, assigneeId)) },
      columns: this.checkColumns<C>(opts?.columns),
      with: opts?.with,
      limit: 2,
    });
    return atMostOne(rows as Array<TicketResult<W, C>>, 'TicketRepository', 'findByAssigneeId');
  }

  async findByTitle<W extends TicketInclude = TicketNoInclude, C extends TicketColumns | undefined = undefined>(
    title: string,
    opts?: ReadOptions<W, C>,
  ): Promise<Array<TicketResult<W, C>>> {
    const rows = await this.db.query.tickets.findMany({
      where: { RAW: this.rootFilter((t) => eq(t.title, title)) },
      columns: this.checkColumns<C>(opts?.columns),
      with: opts?.with,
      orderBy: { title: 'asc' },
    });
    return rows as Array<TicketResult<W, C>>;
  }

  async findTitlesByAccountId(accountId: string): Promise<string[]> {
    const rows = await this.baseQuery(eq(this.table['accountId'], accountId));
    return rows as Ticket[];
  }

  // ═══════════════════════════════════════════════════════════════════════
  // FK traversal methods (one per relationship that holds a key)
  // The rows that hold a given parent's id.
  // A FK method whose name collides with a unique/via/select declarative query
  // is skipped — that declarative query is the more specific intent and wins.
  // ═══════════════════════════════════════════════════════════════════════

  async findByAccountId<W extends TicketInclude = TicketNoInclude, C extends TicketColumns | undefined = undefined>(
    id: string,
    opts?: { limit?: number } & ReadOptions<W, C>,
  ): Promise<Array<TicketResult<W, C>>> {
    const rows = await this.db.query.tickets.findMany({
      where: { RAW: this.rootFilter((t) => eq(t.accountId, id)) },
      columns: this.checkColumns<C>(opts?.columns),
      with: opts?.with,
      // The order `queries:` declares; `id` settles ties, so a `limit` takes the same rows each time.
      orderBy: { createdAt: 'desc', id: 'asc' },
      limit: opts?.limit,
    });
    return rows as Array<TicketResult<W, C>>;
  }

  // Inherited from BaseRepository:
  //   findById, findByIds, list, count, exists, create, update, delete
}
