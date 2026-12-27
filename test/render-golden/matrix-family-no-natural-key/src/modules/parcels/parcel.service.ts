
import { Injectable, Inject, Optional } from '@nestjs/common';
import type { Access as RuntimeAccess } from '@shared/access/index';
import { WithAnalytics } from '@shared/base-classes/with-analytics';
import { EVENT_BUS } from '@shared/constants/tokens';
import { BaseService } from '@shared/base-classes/base-service';
import type { Permission as AppPermission } from '../../generated/permissions';
import { ParcelRepository } from './parcel.repository';
import type {
  ParcelColumns,
  ParcelFlatByKind,
  ParcelKind,
  ParcelOfKind,
  ParcelInclude,
  ParcelNoInclude,
  ParcelResult,
} from './parcel.repository';
import type { CreateParcelDto } from './dto/create-parcel.dto';
import type { DrizzleTx } from '@shared/types/drizzle';
import { hasColumn, type ListOptions, type ReadOptions, type RowFilter as RuntimeRowFilter, type SortTerm as RuntimeSortTerm } from '@shared/base-classes/base-repository';
import { buildPage, resolveListQuery, unknownSortColumn, type ListQuery as RuntimeListQuery, type Page as RuntimePage } from '@shared/http/page';
import { parcels, type Parcel } from './parcel.entity';
import { ParcelShapes, type ParcelReadOptions, type ParcelResultOfRead } from './parcel.shapes';

@Injectable()
export class ParcelService extends WithAnalytics(
  BaseService<ParcelRepository, Parcel>,
) {
  protected override readonly entityName = 'parcel';
  protected override readonly entityLabel = 'Parcel';
  /** Over this app's own permissions: one it doesn't have is a compile error. */
  declare protected readonly access: RuntimeAccess<AppPermission>;

  /** Injected by NestJS when EventsModule is registered. */
  @Optional() @Inject(EVENT_BUS)
  protected override eventBus: any = undefined;

  constructor(
    protected override readonly repository: ParcelRepository,
  ) {
    super(repository);
    // findById / findByIds / list are forwarded below and the API reads are defined
    // there — a method of that name (or `count`) on a pattern's service base would
    // never run, so construction throws, naming it.
    this.claimGeneratedReads(ParcelService, ['get', 'page'], 'parcel.read');
  }

  /** What every read of a parcel asks for, those inherited from BaseService among them. */
  protected override requireRead(): void {
    this.access.require('parcel.read');
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The read surface (READ-1 §7) — pass-through, not composition
  //
  // DELEGATION ONLY: the repository's signatures, forwarded so a use case or the
  // HTTP layer can carry a column mask and an allowlisted include to the
  // one place that executes and scopes it. No join logic, no sibling-repository
  // calls, no navigator — the navigator is REL-3's (#588).
  // ═══════════════════════════════════════════════════════════════════════

  override async findById<W extends ParcelInclude = ParcelNoInclude, C extends ParcelColumns | undefined = undefined>(
    id: string,
    opts?: ReadOptions<W, C>,
  ): Promise<ParcelResult<W, C> | null> {
    this.access.require('parcel.read');
    return this.repository.findById<W, C>(id, opts);
  }

  override async findByIds<W extends ParcelInclude = ParcelNoInclude, C extends ParcelColumns | undefined = undefined>(
    ids: readonly string[],
    opts?: ReadOptions<W, C>,
  ): Promise<Array<ParcelResult<W, C>>> {
    this.access.require('parcel.read');
    return this.repository.findByIds<W, C>(ids, opts);
  }

  override async list<W extends ParcelInclude = ParcelNoInclude, C extends ParcelColumns | undefined = undefined>(
    listOptions?: ListOptions<typeof parcels> & ReadOptions<W, C>,
  ): Promise<Array<ParcelResult<W, C>>> {
    this.access.require('parcel.read');
    return this.repository.list<W, C>(listOptions);
  }

  // RFC-0006 §3.3 — reading across kinds: the repository's, forwarded.
  async findAllKinds(
    query?: ListOptions<typeof parcels> & { kinds?: readonly ParcelKind[] },
  ): Promise<ParcelOfKind[]> {
    this.access.require('parcel.read');
    return this.repository.findAllKinds(query);
  }

  async findKindById(id: string): Promise<ParcelOfKind | null> {
    this.access.require('parcel.read');
    return this.repository.findKindById(id);
  }

  async listKind<K extends keyof ParcelFlatByKind>(
    kind: K,
    query?: ListOptions<typeof parcels>,
  ): Promise<Array<ParcelFlatByKind[K]>> {
    this.access.require('parcel.read');
    return this.repository.listKind<K>(kind, query);
  }

  async countKind(kind: ParcelKind, where?: RuntimeRowFilter<typeof parcels>): Promise<number> {
    this.access.require('parcel.read');
    return this.repository.countKind(kind, where);
  }

  async findOrphans(opts?: { limit?: number }): Promise<Parcel[]> {
    this.access.require('parcel.read');
    return this.repository.findOrphans(opts);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The entity's writes (LAYER-3b)
  //
  // Each records its events in the write's own transaction (`createRow`,
  // `updateRow`, `deleteRow`, in BaseService). With `generate: { writes: false }`
  // this service has none of them.
  // ═══════════════════════════════════════════════════════════════════════

  /** Takes every field a create request must have, and any other column of the row. */
  async create(input: CreateParcelDto & globalThis.Partial<Parcel>, tx?: DrizzleTx): Promise<Parcel> {
    this.access.require('parcel.create');
    return this.createRow(input, tx);
  }

  async update(id: string, patch: globalThis.Partial<Parcel>, tx?: DrizzleTx): Promise<Parcel> {
    this.access.require('parcel.update');
    return this.updateRow(id, patch, tx);
  }

  async delete(id: string, tx?: DrizzleTx): Promise<void> {
    this.access.require('parcel.delete');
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
   * SHAPES-1 (ADR-048 §3): with no `read`, a parcel comes back `detailed` — every column, each entity it
   * refers to as its reference, its parts in full — in one statement. A caller passing its own read options (the
   * controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets exactly those, and
   * the exact nested result type, because `R` is inferred at the call site. A missing row throws.
   */
  async get<R extends ParcelReadOptions = typeof ParcelShapes.detailed>(
    id: string,
    read?: R,
  ): Promise<ParcelResultOfRead<R>> {
    this.access.require('parcel.read');
    // The repository's result type is `ResultOf` over the same options; its generic parameters cannot be inferred
    // through `R`, so the row is typed by the read that produced it.
    const entity = (await this.repository.findById(id, (read ?? ParcelShapes.detailed) as never)) as unknown as
      | ParcelResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) throw this.notFound(id);
    return entity;
  }

  /**
   * Paginated list of parcels (pagination-by-default).
   *
   * Composes `list({ where, limit, offset, sort })` + `count(where)`
   * into a `Page<Parcel>` envelope. Defaults: page 1,
   * pageSize 50 (max 200), sort `id desc` — parcels declares no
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
  async page<R extends ParcelReadOptions = typeof ParcelShapes.summary>(
    listQuery?: RuntimeListQuery,
    listOptions: { read?: R; where?: RuntimeRowFilter<typeof parcels> } = {},
  ): Promise<RuntimePage<ParcelResultOfRead<R>>> {
    this.access.require('parcel.read');
    const { read: readShape = ParcelShapes.summary, where: whereClause } = listOptions;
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
    // (REL-2 §2.4). A pre-rendered fragment would name `parcels`,
    // which is not in scope there.
    const sortColumn = resolvedQuery.sortBy.replace(
      /_([a-z])/g,
      (_m: string, c: string) => c.toUpperCase(),
    );
    // `hasColumn` — the repository's own column test (an own-key check, so
    // `?sort_by=to_string` is unknown, not `Object.prototype.toString`).
    const isKnownColumn = !!listQuery?.sort_by && hasColumn(parcels, sortColumn);
    if (listQuery?.sort_by && !isKnownColumn) throw unknownSortColumn(listQuery.sort_by, 'parcel');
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
      } as never) as unknown as Promise<Array<ParcelResultOfRead<R>>>,
      this.repository.count(whereClause),
    ]);

    return buildPage(pageRows, rowTotal, resolvedQuery);
  }

}
