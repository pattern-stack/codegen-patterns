
import { Injectable, Inject, Optional } from '@nestjs/common';
import { BadRequestError } from '@shared/errors';
import type { Access as RuntimeAccess } from '@shared/access/index';
import { WithAnalytics } from '@shared/base-classes/with-analytics';
import { EVENT_BUS } from '@shared/constants/tokens';
import { BaseService } from '@shared/base-classes/base-service';
import type { Permission as AppPermission } from '../../generated/permissions';
import { SeaFreightRepository } from './sea-freight.repository';
import type {
  SeaFreightColumns,
  SeaFreightCreate,
  SeaFreightFlat,
  SeaFreightUpdate,
  SeaFreightInclude,
  SeaFreightNoInclude,
  SeaFreightResult,
} from './sea-freight.repository';
import type { CreateSeaFreightDto } from './dto/create-sea-freight.dto';
import { SEA_FREIGHT_BASE_KEYS } from './sea-freight.repository';
import type { DrizzleTx } from '@shared/types/drizzle';
import { hasColumn, type ListOptions, type ReadOptions, type RowFilter as RuntimeRowFilter, type SortTerm as RuntimeSortTerm } from '@shared/base-classes/base-repository';
import { buildPage, resolveListQuery, unknownSortColumn, type ListQuery as RuntimeListQuery, type Page as RuntimePage } from '@shared/http/page';
import { sea_freights, type SeaFreight } from './sea-freight.entity';
import { shipments } from '../shipments/shipment.entity';
import { flattenBase } from '@shared/base-classes/inheritance';

@Injectable()
export class SeaFreightService extends WithAnalytics(
  BaseService<SeaFreightRepository, SeaFreight>,
) {
  protected override readonly entityName = 'sea_freight';
  protected override readonly entityLabel = 'SeaFreight';
  /** Over this app's own permissions: one it doesn't have is a compile error. */
  declare protected readonly access: RuntimeAccess<AppPermission>;

  // RFC-0006 §5, A11 — a child write is announced under the base's name too, with the base's slice of the row.
  protected override readonly baseEntityName = 'shipment';
  protected override readonly baseSliceKeys = SEA_FREIGHT_BASE_KEYS;

  /** Injected by NestJS when EventsModule is registered. */
  @Optional() @Inject(EVENT_BUS)
  protected override eventBus: any = undefined;

  constructor(
    protected override readonly repository: SeaFreightRepository,
  ) {
    super(repository);
    // findById / findByIds / list are forwarded below and the API reads are defined
    // there — a method of that name (or `count`) on a pattern's service base would
    // never run, so construction throws, naming it.
    this.claimGeneratedReads(SeaFreightService, ['get', 'page'], 'sea_freight.read');
  }

  /** What every read of a sea_freight asks for, those inherited from BaseService among them. */
  protected override requireRead(): void {
    this.access.require('sea_freight.read');
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The read surface (READ-1 §7) — pass-through, not composition
  //
  // DELEGATION ONLY: the repository's signatures, forwarded so a use case or the
  // HTTP layer can carry a column mask and an allowlisted include to the
  // one place that executes and scopes it. No join logic, no sibling-repository
  // calls, no navigator — the navigator is REL-3's (#588).
  // ═══════════════════════════════════════════════════════════════════════

  override async findById<W extends SeaFreightInclude = SeaFreightNoInclude, C extends SeaFreightColumns | undefined = undefined>(
    id: string,
    opts?: ReadOptions<W, C>,
  ): Promise<SeaFreightResult<W, C> | null> {
    this.access.require('sea_freight.read');
    return this.repository.findById<W, C>(id, opts);
  }

  override async findByIds<W extends SeaFreightInclude = SeaFreightNoInclude, C extends SeaFreightColumns | undefined = undefined>(
    ids: readonly string[],
    opts?: ReadOptions<W, C>,
  ): Promise<Array<SeaFreightResult<W, C>>> {
    this.access.require('sea_freight.read');
    return this.repository.findByIds<W, C>(ids, opts);
  }

  override async list<W extends SeaFreightInclude = SeaFreightNoInclude, C extends SeaFreightColumns | undefined = undefined>(
    listOptions?: ListOptions<typeof sea_freights> & ReadOptions<W, C>,
  ): Promise<Array<SeaFreightResult<W, C>>> {
    this.access.require('sea_freight.read');
    return this.repository.list<W, C>(listOptions);
  }

  // RFC-0006 §3.2 — the base row, flat: the repository's `findWithBase` / `findManyWithBase`, forwarded.
  async findWithBase<W extends SeaFreightInclude & { shipment?: never } = SeaFreightNoInclude, C extends SeaFreightColumns | undefined = undefined>(
    id: string,
    opts?: ReadOptions<W, C>,
  ): Promise<SeaFreightFlat<W, C> | null> {
    this.access.require('sea_freight.read');
    return this.repository.findWithBase<W, C>(id, opts);
  }

  async findManyWithBase<W extends SeaFreightInclude & { shipment?: never } = SeaFreightNoInclude, C extends SeaFreightColumns | undefined = undefined>(
    ids: readonly string[],
    opts?: ReadOptions<W, C>,
  ): Promise<Array<SeaFreightFlat<W, C>>> {
    this.access.require('sea_freight.read');
    return this.repository.findManyWithBase<W, C>(ids, opts);
  }

  /** This kind's rows, flat, filtered and sorted on the base's columns — the base's `listKind` (RFC-0006 §3.3). What the HTTP list reads. */
  async listFlat<W extends SeaFreightInclude = SeaFreightNoInclude>(
    query?: ListOptions<typeof shipments>,
    opts?: { with?: W },
  ): Promise<Array<SeaFreightFlat<W>>> {
    this.access.require('sea_freight.read');
    return this.repository.listFlat<W>(query, opts);
  }

  /** How many rows `listFlat` ranges over, on the same scope. */
  async countFlat(where?: RuntimeRowFilter<typeof shipments>): Promise<number> {
    this.access.require('sea_freight.read');
    return this.repository.countFlat(where);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The entity's writes (LAYER-3b)
  //
  // Each records its events in the write's own transaction (`createRow`,
  // `updateRow`, `deleteRow`, in BaseService). With `generate: { writes: false }`
  // this service has none of them.
  // A sea_freight is written flat (RFC-0006 §4.1): the base's columns and this table's, both rows at once.
  // ═══════════════════════════════════════════════════════════════════════

  /** Takes every field a create request must have, and any other column of the row. */
  async create(input: CreateSeaFreightDto & SeaFreightCreate, tx?: DrizzleTx): Promise<SeaFreightFlat> {
    this.access.require('sea_freight.create');
    return this.createRow(input, tx);
  }

  async update(id: string, patch: SeaFreightUpdate, tx?: DrizzleTx): Promise<SeaFreightFlat> {
    this.access.require('sea_freight.update');
    return this.updateRow(id, patch, tx);
  }

  async delete(id: string, tx?: DrizzleTx): Promise<void> {
    this.access.require('sea_freight.delete');
    return this.deleteRow(id, tx);
  }

  // BaseService records each write's lifecycle events (created/updated/deleted +
  // per-field changes) in the write's transaction, when the events subsystem is
  // installed.
  //
  // Inherited from BaseService:
  //   findById, findByIds, list, count, exists

  // ═══════════════════════════════════════════════════════════════════════
  // The entity's API reads (LAYER-2, ADR-049)
  //
  // What the read routes and commands call: the default shape and the
  // not-found live here, not in a use case. The plain forwarders above stay
  // plain (no options → the plain row, a missing one → null, READ-1 §2.3).
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * RFC-0006 §3.2, §5: a sea_freight is read FLAT — `findWithBase`, one statement, the base's columns
   * hoisted to the root — so the base relation is never an include. `include` is a typed include TREE, not a client
   * string: the controller already resolved `?include=` against the route's allowlist (REL-2 §5). A missing row throws.
   */
  async get<TWith extends SeaFreightInclude & { shipment?: never } = SeaFreightNoInclude>(
    id: string,
    include?: TWith,
  ): Promise<SeaFreightFlat<TWith>> {
    this.access.require('sea_freight.read');
    const entity = await this.repository.findWithBase<TWith>(
      id,
      include === undefined ? undefined : { with: include },
    );
    if (entity === null || entity === undefined) throw this.notFound(id);
    return entity;
  }

  /**
   * Paginated list of sea_freights (pagination-by-default).
   *
   * Composes the flat list read (`listFlat`, or `list` + `flattenBase` when it is child-rooted) + its
   * count into a `Page<SeaFreightFlat>` envelope. Defaults: page 1,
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
   * RFC-0006 §3.2, §3.3, §5: a sea_freight list is FLAT. `include` is the typed include tree the controller
   * resolved against the allowlist (REL-2 §5); the base relation is never one (it is in the body).
   *
   * Two roots, both ONE statement (charter I4):
   *  - BASE-rooted (default): `listFlat` is the base's `listKind('sea')`, so the default
   *    sort and a sort on a base column work. The include rides the same statement.
   *  - CHILD-rooted: a sort on a column of this table, or any `where` (a row filter on `sea_freights`; a
   *    search names only this table's columns, R7). It reads `list` with the base joined in and hoists the
   *    base's columns (`flattenBase`). A base column cannot order this root (RFC-0006 §8), so a `sort_by` that names
   *    one together with a `where` is a 400 (`sort_not_combinable`); with no `sort_by` the order is `id desc`.
   *
   * The roots treat a base row with no child row differently, on purpose: the base-rooted read throws
   * `OrphanBaseError` (a whole page fails loudly, as the corruption it is), while the child-rooted read starts at
   * this table and never sees the row.
   */
  async page<TWith extends SeaFreightInclude & { shipment?: never } = SeaFreightNoInclude>(
    listQuery?: RuntimeListQuery,
    listOptions: { include?: TWith; where?: RuntimeRowFilter<typeof sea_freights> } = {},
  ): Promise<RuntimePage<SeaFreightFlat<TWith>>> {
    this.access.require('sea_freight.read');
    const { include: includeTree, where: whereClause } = listOptions;
    const resolvedQuery = resolveListQuery(listQuery);

    // Default sort: `id desc`. This entity has no `timestamps` behavior, and
    // needs no `created_at`: the uuid primary key is already a total order,
    // which is the property the tie-break exists for. `resolveListQuery` still
    // defaults `sort_by` to `created_at`, so a column is looked up only when the
    // caller names one: a real one is honored in the requested direction with
    // the id tie-break appended; one that names no column is refused (HTTP-1).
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
    const inBase = !!listQuery?.sort_by && hasColumn(shipments, sortColumn);
    const inChild = !!listQuery?.sort_by && hasColumn(sea_freights, sortColumn);
    const isChildColumn = inChild && (whereClause !== undefined || !inBase);
    const isBaseColumn = inBase && !isChildColumn;
    if (listQuery?.sort_by && !inBase && !inChild) throw unknownSortColumn(listQuery.sort_by, 'sea_freight');
    const childRooted = whereClause !== undefined || isChildColumn;
    // RFC-0006 §8: no single read filters on this table's columns and sorts on the base's. A caller who NAMES a base
    // column with a filter is refused, not answered in another order. (A request that names no `sort_by` is not
    // refused: it gets the child-rooted default, `id desc`.)
    if (whereClause !== undefined && isBaseColumn && listQuery?.sort_by) {
      throw new BadRequestError(
        `sort_by '${resolvedQuery.sortBy}' is a column of shipment and cannot be combined with this filter in v1: sort on a sea_freight column, or drop the filter.`,
        { code: 'sort_not_combinable' },
      );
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
      ) as unknown as Array<SeaFreightFlat<TWith>>;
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
