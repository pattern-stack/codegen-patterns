
import { Injectable, Inject, Optional } from '@nestjs/common';
import type { Access as RuntimeAccess } from '@shared/access/index';
import { WithAnalytics } from '@shared/base-classes/with-analytics';
import { EVENT_BUS } from '@shared/constants/tokens';
import { BaseService } from '@shared/base-classes/base-service';
import type { Permission as AppPermission } from '../../generated/permissions';
import { ShipmentRepository } from './shipment.repository';
import type {
  ShipmentColumns,
  ShipmentFlatByKind,
  ShipmentKind,
  ShipmentOfKind,
  ShipmentInclude,
  ShipmentNoInclude,
  ShipmentResult,
} from './shipment.repository';
import type { DrizzleTx } from '@shared/types/drizzle';
import { hasColumn, type ListOptions, type ReadOptions, type RowFilter as RuntimeRowFilter, type SortTerm as RuntimeSortTerm } from '@shared/base-classes/base-repository';
import { buildPage, resolveListQuery, unknownSortColumn, type ListQuery as RuntimeListQuery, type Page as RuntimePage } from '@shared/http/page';
import { shipments, type Shipment } from './shipment.entity';
import { ShipmentShapes, type ShipmentReadOptions, type ShipmentResultOfRead } from './shipment.shapes';

@Injectable()
export class ShipmentService extends WithAnalytics(
  BaseService<ShipmentRepository, Shipment>,
) {
  protected override readonly entityName = 'shipment';
  protected override readonly entityLabel = 'Shipment';
  /** Over this app's own permissions: one it doesn't have is a compile error. */
  declare protected readonly access: RuntimeAccess<AppPermission>;

  /** Injected by NestJS when EventsModule is registered. */
  @Optional() @Inject(EVENT_BUS)
  protected override eventBus: any = undefined;

  constructor(
    protected override readonly repository: ShipmentRepository,
  ) {
    super(repository);
    // findById / findByIds / list are forwarded below and the API reads are defined
    // there — a method of that name (or `count`) on a pattern's service base would
    // never run, so construction throws, naming it.
    this.claimGeneratedReads(ShipmentService, ['get', 'page'], 'shipment.read');
  }

  /** What every read of a shipment asks for, those inherited from BaseService among them. */
  protected override requireRead(): void {
    this.access.require('shipment.read');
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The read surface (READ-1 §7) — pass-through, not composition
  //
  // DELEGATION ONLY: the repository's signatures, forwarded so a use case or the
  // HTTP layer can carry a column mask and an allowlisted include to the
  // one place that executes and scopes it. No join logic, no sibling-repository
  // calls, no navigator — the navigator is REL-3's (#588).
  // ═══════════════════════════════════════════════════════════════════════

  override async findById<W extends ShipmentInclude = ShipmentNoInclude, C extends ShipmentColumns | undefined = undefined>(
    id: string,
    opts?: ReadOptions<W, C>,
  ): Promise<ShipmentResult<W, C> | null> {
    this.access.require('shipment.read');
    return this.repository.findById<W, C>(id, opts);
  }

  override async findByIds<W extends ShipmentInclude = ShipmentNoInclude, C extends ShipmentColumns | undefined = undefined>(
    ids: readonly string[],
    opts?: ReadOptions<W, C>,
  ): Promise<Array<ShipmentResult<W, C>>> {
    this.access.require('shipment.read');
    return this.repository.findByIds<W, C>(ids, opts);
  }

  override async list<W extends ShipmentInclude = ShipmentNoInclude, C extends ShipmentColumns | undefined = undefined>(
    listOptions?: ListOptions<typeof shipments> & ReadOptions<W, C>,
  ): Promise<Array<ShipmentResult<W, C>>> {
    this.access.require('shipment.read');
    return this.repository.list<W, C>(listOptions);
  }

  // RFC-0006 §3.3 — reading across kinds: the repository's, forwarded.
  async findAllKinds(
    query?: ListOptions<typeof shipments> & { kinds?: readonly ShipmentKind[] },
  ): Promise<ShipmentOfKind[]> {
    this.access.require('shipment.read');
    return this.repository.findAllKinds(query);
  }

  async findKindById(id: string): Promise<ShipmentOfKind | null> {
    this.access.require('shipment.read');
    return this.repository.findKindById(id);
  }

  async listKind<K extends keyof ShipmentFlatByKind>(
    kind: K,
    query?: ListOptions<typeof shipments>,
  ): Promise<Array<ShipmentFlatByKind[K]>> {
    this.access.require('shipment.read');
    return this.repository.listKind<K>(kind, query);
  }

  async countKind(kind: ShipmentKind, where?: RuntimeRowFilter<typeof shipments>): Promise<number> {
    this.access.require('shipment.read');
    return this.repository.countKind(kind, where);
  }

  async findOrphans(opts?: { limit?: number }): Promise<Shipment[]> {
    this.access.require('shipment.read');
    return this.repository.findOrphans(opts);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The entity's writes (LAYER-3b)
  //
  // Each records its events in the write's own transaction (`updateRow`,
  // `deleteRow`, in BaseService). There is no create: every kind has a child
  // table, so a row is created through its child. With
  // `generate: { writes: false }` this service has none of them.
  // ═══════════════════════════════════════════════════════════════════════

  async update(id: string, patch: globalThis.Partial<Shipment>, tx?: DrizzleTx): Promise<Shipment> {
    this.access.require('shipment.update');
    return this.updateRow(id, patch, tx);
  }

  async delete(id: string, tx?: DrizzleTx): Promise<void> {
    this.access.require('shipment.delete');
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
   * SHAPES-1 (ADR-048 §3): with no `read`, a shipment comes back `detailed` — every column, each entity it
   * refers to as its reference, its parts in full — in one statement. A caller passing its own read options (the
   * controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets exactly those, and
   * the exact nested result type, because `R` is inferred at the call site. A missing row throws.
   */
  async get<R extends ShipmentReadOptions = typeof ShipmentShapes.detailed>(
    id: string,
    read?: R,
  ): Promise<ShipmentResultOfRead<R>> {
    this.access.require('shipment.read');
    // The repository's result type is `ResultOf` over the same options; its generic parameters cannot be inferred
    // through `R`, so the row is typed by the read that produced it.
    const entity = (await this.repository.findById(id, (read ?? ShipmentShapes.detailed) as never)) as unknown as
      | ShipmentResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) throw this.notFound(id);
    return entity;
  }

  /**
   * Paginated list of shipments (pagination-by-default).
   *
   * Composes `list({ where, limit, offset, sort })` + `count(where)`
   * into a `Page<Shipment>` envelope. Defaults: page 1,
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
   * SHAPES-1 (ADR-048 §3): with no `read`, each row is the `summary` — every column, with each entity it refers to as its reference. A caller passing its own read
   * options (the controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets
   * exactly those. Every hop is scoped by the relations manifest, so pagination composes with a nested read without
   * widening what the reader can see.
   */
  async page<R extends ShipmentReadOptions = typeof ShipmentShapes.summary>(
    listQuery?: RuntimeListQuery,
    listOptions: { read?: R; where?: RuntimeRowFilter<typeof shipments> } = {},
  ): Promise<RuntimePage<ShipmentResultOfRead<R>>> {
    this.access.require('shipment.read');
    const { read: readShape = ShipmentShapes.summary, where: whereClause } = listOptions;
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
    // `hasColumn` — the repository's own column test (an own-key check, so
    // `?sort_by=to_string` is unknown, not `Object.prototype.toString`).
    const isKnownColumn = !!listQuery?.sort_by && hasColumn(shipments, sortColumn);
    if (listQuery?.sort_by && !isKnownColumn) throw unknownSortColumn(listQuery.sort_by, 'shipment');
    const sortTerms: RuntimeSortTerm[] = isKnownColumn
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
    const [pageRows, rowTotal] = await Promise.all([
      // As in `get`: the rows are typed by the read options that produced them.
      this.repository.list({
        where: whereClause,
        limit: resolvedQuery.pageSize,
        offset: resolvedQuery.offset,
        sort: sortTerms,
        ...readShape,
      } as never) as unknown as Promise<Array<ShipmentResultOfRead<R>>>,
      this.repository.count(whereClause),
    ]);

    return buildPage(pageRows, rowTotal, resolvedQuery);
  }

}
