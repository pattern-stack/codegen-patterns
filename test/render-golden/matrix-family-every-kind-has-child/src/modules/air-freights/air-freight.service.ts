
import { BadRequestException, Injectable, Inject, NotFoundException, Optional } from '@nestjs/common';
import { WithAnalytics } from '@shared/base-classes/with-analytics';
import { EVENT_BUS } from '@shared/constants/tokens';
import { BaseService } from '@shared/base-classes/base-service';
import { AirFreightRepository } from './air-freight.repository';
import type {
  AirFreightColumns,
  AirFreightCreate,
  AirFreightFlat,
  AirFreightUpdate,
  AirFreightInclude,
  AirFreightNoInclude,
  AirFreightResult,
} from './air-freight.repository';
import { AIR_FREIGHT_BASE_KEYS } from './air-freight.repository';
import type { DrizzleTx } from '@shared/types/drizzle';
import { hasColumn, type ListOptions, type ReadOptions, type RowFilter as RuntimeRowFilter, type SortTerm as RuntimeSortTerm } from '@shared/base-classes/base-repository';
import { buildPage, resolveListQuery, type ListQuery as RuntimeListQuery, type Page as RuntimePage } from '@shared/http/page';
import { air_freights, type AirFreight } from './air-freight.entity';
import { shipments } from '../shipments/shipment.entity';
import { flattenBase } from '@shared/base-classes/inheritance';

@Injectable()
export class AirFreightService extends WithAnalytics(
  BaseService<AirFreightRepository, AirFreight>,
) {
  protected override readonly entityName = 'air_freight';

  // RFC-0006 §5, A11 — a child write is announced under the base's name too, with the base's slice of the row.
  protected override readonly baseEntityName = 'shipment';
  protected override readonly baseSliceKeys = AIR_FREIGHT_BASE_KEYS;

  /** Injected by NestJS when EventsModule is registered. */
  @Optional() @Inject(EVENT_BUS)
  protected override eventBus: any = undefined;

  constructor(
    protected override readonly repository: AirFreightRepository,
  ) {
    super(repository);
    // findById / findByIds / list are forwarded below and the API reads are defined
    // there — a method of that name (or `count`) on a pattern's service base would
    // never run, so construction throws, naming it.
    this.claimGeneratedReads(AirFreightService, ['get', 'page']);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The read surface (READ-1 §7) — pass-through, not composition
  //
  // DELEGATION ONLY: the repository's signatures, forwarded so a use case or the
  // HTTP layer can carry a column mask and an allowlisted include to the
  // one place that executes and scopes it. No join logic, no sibling-repository
  // calls, no navigator — the navigator is REL-3's (#588).
  // ═══════════════════════════════════════════════════════════════════════

  override findById<W extends AirFreightInclude = AirFreightNoInclude, C extends AirFreightColumns | undefined = undefined>(
    id: string,
    opts?: ReadOptions<W, C>,
  ): Promise<AirFreightResult<W, C> | null> {
    return this.repository.findById<W, C>(id, opts);
  }

  override findByIds<W extends AirFreightInclude = AirFreightNoInclude, C extends AirFreightColumns | undefined = undefined>(
    ids: readonly string[],
    opts?: ReadOptions<W, C>,
  ): Promise<Array<AirFreightResult<W, C>>> {
    return this.repository.findByIds<W, C>(ids, opts);
  }

  override list<W extends AirFreightInclude = AirFreightNoInclude, C extends AirFreightColumns | undefined = undefined>(
    listOptions?: ListOptions<typeof air_freights> & ReadOptions<W, C>,
  ): Promise<Array<AirFreightResult<W, C>>> {
    return this.repository.list<W, C>(listOptions);
  }

  // RFC-0006 §3.2 — the base row, flat: the repository's `findWithBase` / `findManyWithBase`, forwarded.
  findWithBase<W extends AirFreightInclude & { shipment?: never } = AirFreightNoInclude, C extends AirFreightColumns | undefined = undefined>(
    id: string,
    opts?: ReadOptions<W, C>,
  ): Promise<AirFreightFlat<W, C> | null> {
    return this.repository.findWithBase<W, C>(id, opts);
  }

  findManyWithBase<W extends AirFreightInclude & { shipment?: never } = AirFreightNoInclude, C extends AirFreightColumns | undefined = undefined>(
    ids: readonly string[],
    opts?: ReadOptions<W, C>,
  ): Promise<Array<AirFreightFlat<W, C>>> {
    return this.repository.findManyWithBase<W, C>(ids, opts);
  }

  /** This kind's rows, flat, filtered and sorted on the base's columns — the base's `listKind` (RFC-0006 §3.3). What the HTTP list reads. */
  listFlat<W extends AirFreightInclude = AirFreightNoInclude>(
    query?: ListOptions<typeof shipments>,
    opts?: { with?: W },
  ): Promise<Array<AirFreightFlat<W>>> {
    return this.repository.listFlat<W>(query, opts);
  }

  /** How many rows `listFlat` ranges over, on the same scope. */
  countFlat(where?: RuntimeRowFilter<typeof shipments>): Promise<number> {
    return this.repository.countFlat(where);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The pair write (RFC-0006 §4.1) — the repository's, wrapped in BaseService's events
  //
  // The repository's `create` / `update` take the FLAT input (the base's columns and this table's) and return the
  // FLAT row; `BaseService`'s are typed on the table row alone, so these narrow them to what actually flows.
  // ═══════════════════════════════════════════════════════════════════════

  override create(input: AirFreightCreate, tx?: DrizzleTx): Promise<AirFreightFlat> {
    return super.create(input as globalThis.Partial<AirFreight>, tx) as Promise<AirFreightFlat>;
  }

  /** Not a air_freight in scope: nothing is written (the repository's update is a no-op) and nothing is emitted — `BaseService` would snapshot `undefined`. */
  override async update(id: string, patch: AirFreightUpdate, tx?: DrizzleTx): Promise<AirFreightFlat> {
    if ((await this.repository.findWithBase(id)) === null) return undefined as unknown as AirFreightFlat;
    return super.update(id, patch as globalThis.Partial<AirFreight>, tx) as Promise<AirFreightFlat>;
  }

  /** The pre-update read is the FLAT row: against the table's own columns every base field would look changed. */
  protected override readBeforeUpdate(id: string): Promise<AirFreight | null> {
    return this.repository.findWithBase(id);
  }

  /**
   * The repository's delete is a no-op for an id that is not a air_freight (a row of another kind is never deleted
   * through this service), so `BaseService`'s events fire only when there was a row of this kind to delete — a
   * `shipment.deleted` for a row that still exists would drop it from every subscriber.
   */
  override async delete(id: string, tx?: unknown): Promise<void> {
    if ((await this.repository.findWithBase(id)) === null) return;
    return super.delete(id, tx);
  }


  // Lifecycle events (created/updated/deleted + per-field changes) are emitted
  // automatically by BaseService when the events subsystem is installed.
  //
  // Inherited from BaseService:
  //   findById, findByIds, list, count, exists, create, update, delete

  // ═══════════════════════════════════════════════════════════════════════
  // The entity's API reads (LAYER-2, ADR-049)
  //
  // What the read routes and commands call: the default shape and the
  // not-found live here, not in a use case. The plain forwarders above stay
  // plain (no options → the plain row, a missing one → null, READ-1 §2.3).
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * RFC-0006 §3.2, §5: a air_freight is read FLAT — `findWithBase`, one statement, the base's columns
   * hoisted to the root — so the base relation is never an include. `include` is a typed include TREE, not a client
   * string: the controller already resolved `?include=` against the route's allowlist (REL-2 §5). A missing row throws.
   */
  async get<TWith extends AirFreightInclude & { shipment?: never } = AirFreightNoInclude>(
    id: string,
    include?: TWith,
  ): Promise<AirFreightFlat<TWith>> {
    const entity = await this.repository.findWithBase<TWith>(
      id,
      include === undefined ? undefined : { with: include },
    );
    if (entity === null || entity === undefined) {
      throw new NotFoundException(`AirFreight not found: ${id}`);
    }
    return entity;
  }

  /**
   * Paginated list of air_freights (pagination-by-default).
   *
   * Composes the flat list read (`listFlat`, or `list` + `flattenBase` when it is child-rooted) + its
   * count into a `Page<AirFreightFlat>` envelope. Defaults: page 1,
   * pageSize 50 (max 200), sort `id desc` — shipments declares no
   * `timestamps` behavior, so there is no `created_at` to sort by; the uuid
   * primary key is already a total order, which is what the tie-break is for.
   * `total`/`pageCount`
   * reflect the (optionally filtered) set, so pagination composes with where
   * filters orthogonally — it works fully unfiltered too. `listOptions.where` is the
   * filter seam — a ROW FILTER, `(t) => eq(t.name, x)`, handed whichever table
   * handle the executing path holds (READ-1 §4); the same value reaches the list and
   * the count, so the page and its total describe one set: the entity's search, when its YAML declares one, ANDs
   * its predicates and pages through here, so search and list share one
   * envelope (#744).
   *
   * v1 ENGINE = OFFSET, and `nextCursor` is always null here: the cursor encodes
   * `(created_at, id)`, which this entity has no `created_at` for. Add the
   * `timestamps` behavior to the YAML if you want cursor paging.
   *
   * RFC-0006 §3.2, §3.3, §5: a air_freight list is FLAT. `include` is the typed include tree the controller
   * resolved against the allowlist (REL-2 §5); the base relation is never one (it is in the body).
   *
   * Two roots, both ONE statement (charter I4):
   *  - BASE-rooted (default): `listFlat` is the base's `listKind('air')`, so the default
   *    sort and a sort on a base column work. The include rides the same statement.
   *  - CHILD-rooted: a sort on a column of this table, or any `where` (a row filter on `air_freights`; a
   *    search names only this table's columns, R7). It reads `list` with the base joined in and hoists the
   *    base's columns (`flattenBase`). A base column cannot order this root (RFC-0006 §8), so a `sort_by` that names
   *    one together with a `where` is a 400 (`sort_not_combinable`); with no `sort_by` the order is `id desc`.
   *
   * The roots treat a base row with no child row differently, on purpose: the base-rooted read throws
   * `OrphanBaseError` (a whole page fails loudly, as the corruption it is), while the child-rooted read starts at
   * this table and never sees the row.
   */
  async page<TWith extends AirFreightInclude & { shipment?: never } = AirFreightNoInclude>(
    listQuery?: RuntimeListQuery,
    listOptions: { include?: TWith; where?: RuntimeRowFilter<typeof air_freights> } = {},
  ): Promise<RuntimePage<AirFreightFlat<TWith>>> {
    const { include: includeTree, where: whereClause } = listOptions;
    const resolvedQuery = resolveListQuery(listQuery);

    // Default sort: `id desc`. This entity has no `timestamps` behavior, so
    // there is no `created_at` column to sort by — and none is needed: the uuid
    // primary key is already a total order, which is the property the tie-break
    // exists for. `resolveListQuery` still defaults `sort_by` to `created_at`,
    // which simply does not resolve to a column here and falls through to this
    // branch. A caller `sort_by` that names a real column is honored in the
    // requested direction with the id tie-break appended.
    //
    // Expressed as COLUMN KEYS, not a rendered SQL fragment: the repository
    // renders it against whichever table handle the executing path holds, and the
    // relational query builder (the `with`-include path) aliases the root table
    // (REL-2 §2.4). A pre-rendered fragment would name `shipments`,
    // which is not in scope there.
    const sortColumn = resolvedQuery.sortBy.replace(
      /_([a-z])/g,
      (_m: string, c: string) => c.toUpperCase(),
    );
    // `hasColumn` — the repository's own column test (an own-key check, so `?sort_by=to_string` is unknown).
    // A column BOTH tables carry (`id`, `kind`, the tenant column) orders this table's own read when a filter makes
    // the read child-rooted, and the base's otherwise — it is only a base column to refuse when this table lacks it.
    const inBase = hasColumn(shipments, sortColumn);
    const inChild = hasColumn(air_freights, sortColumn);
    const isChildColumn = inChild && (whereClause !== undefined || !inBase);
    const isBaseColumn = inBase && !isChildColumn;
    const childRooted = whereClause !== undefined || isChildColumn;
    // RFC-0006 §8: no single read filters on this table's columns and sorts on the base's. A caller who NAMES a base
    // column with a filter is refused, not answered in another order. (A request that names no `sort_by` is not
    // refused: it gets the child-rooted default, `id desc`.)
    if (whereClause !== undefined && isBaseColumn && listQuery?.sort_by !== undefined) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'sort_not_combinable',
        message: `sort_by '${resolvedQuery.sortBy}' is a column of shipment and cannot be combined with this filter in v1: sort on a air_freight column, or drop the filter.`,
      });
    }
    const sortTerms: RuntimeSortTerm[] = childRooted
      ? isChildColumn
        ? [
            { column: sortColumn, direction: resolvedQuery.sortOrder },
            { column: 'id', direction: 'desc' },
          ]
        : [{ column: 'id', direction: 'desc' }]
      : isBaseColumn
        ? [
            { column: sortColumn, direction: resolvedQuery.sortOrder },
            { column: 'id', direction: 'desc' },
          ]
        : [{ column: 'id', direction: 'desc' }];

    // The ListQuery owns only pagination + sort; filtering is the caller's
    // `where` (undefined = unfiltered). The same `where` goes to both the list
    // and the count, so `total`/`pageCount` describe the filtered set.

    // No KEYSET SEAM here: the cursor codec encodes `(created_at, id)` and this
    // entity has no `created_at`, so `computeNextCursor` yields null and there
    // is nothing to seek from. Offset paging is the whole story until the YAML
    // adds the `timestamps` behavior.
    if (childRooted) {
      const [childRows, childTotal] = await Promise.all([
        this.repository.list({
          where: whereClause,
          limit: resolvedQuery.pageSize,
          offset: resolvedQuery.offset,
          sort: sortTerms,
          // The one cast: the typed `with` of a child read cannot name the base relation (it is not an include).
          with: { ...includeTree, shipment: true as const } as never,
        }),
        this.repository.count(whereClause),
      ]);
      const flatChildRows = (childRows as unknown as globalThis.Array<globalThis.Record<string, unknown>>).map(
        (row) => flattenBase(row as never, 'shipment'),
      ) as unknown as Array<AirFreightFlat<TWith>>;
      return buildPage(flatChildRows, childTotal, resolvedQuery);
    }
    const [pageRows, rowTotal] = await Promise.all([
      this.repository.listFlat<TWith>(
        { limit: resolvedQuery.pageSize, offset: resolvedQuery.offset, sort: sortTerms },
        includeTree === undefined ? undefined : { with: includeTree },
      ),
      this.repository.countFlat(),
    ]);

    return buildPage(pageRows, rowTotal, resolvedQuery);
  }

}
