
import { Injectable, Inject, Optional } from '@nestjs/common';
import type { Access as RuntimeAccess } from '@shared/access/index';
import { WithAnalytics } from '@shared/base-classes/with-analytics';
import { EVENT_BUS } from '@shared/constants/tokens';
import { ActivityEntityService } from '@shared/base-classes/activity-entity-service';
import type { Permission as AppPermission } from '../../generated/permissions';
import { MeetingRepository } from './meeting.repository';
import type {
  MeetingColumns,
  MeetingInclude,
  MeetingNoInclude,
  MeetingResult,
} from './meeting.repository';
import type { CreateMeetingDto } from './dto/create-meeting.dto';
import type { DrizzleTx } from '@shared/types/drizzle';
import { hasColumn, type ListOptions, type ReadOptions, type RowFilter as RuntimeRowFilter, type SortTerm as RuntimeSortTerm } from '@shared/base-classes/base-repository';
import { buildPage, resolveListQuery, unknownSortColumn, type ListQuery as RuntimeListQuery, type Page as RuntimePage } from '@shared/http/page';
import { meetings, type Meeting } from './meeting.entity';
import { MeetingShapes, type MeetingReadOptions, type MeetingResultOfRead } from './meeting.shapes';

@Injectable()
export class MeetingService extends WithAnalytics(
  ActivityEntityService<MeetingRepository, Meeting>,
) {
  protected override readonly entityName = 'meeting';
  protected override readonly entityLabel = 'Meeting';
  /** Over this app's own permissions: one it doesn't have is a compile error. */
  declare protected readonly access: RuntimeAccess<AppPermission>;

  /** Injected by NestJS when EventsModule is registered. */
  @Optional() @Inject(EVENT_BUS)
  protected override eventBus: any = undefined;

  constructor(
    protected override readonly repository: MeetingRepository,
  ) {
    super(repository);
    // findById / findByIds / list are forwarded below and the API reads are defined
    // there — a method of that name (or `count`) on a pattern's service base would
    // never run, so construction throws, naming it.
    this.claimGeneratedReads(MeetingService, ['get', 'page'], 'meeting.read');
  }

  /** What every read of a meeting asks for, those inherited from ActivityEntityService among them. */
  protected override requireRead(): void {
    this.access.require('meeting.read');
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The read surface (READ-1 §7) — pass-through, not composition
  //
  // DELEGATION ONLY: the repository's signatures, forwarded so a use case or the
  // HTTP layer can carry a column mask and an allowlisted include to the
  // one place that executes and scopes it. No join logic, no sibling-repository
  // calls, no navigator — the navigator is REL-3's (#588).
  // ═══════════════════════════════════════════════════════════════════════

  override async findById<W extends MeetingInclude = MeetingNoInclude, C extends MeetingColumns | undefined = undefined>(
    id: string,
    opts?: ReadOptions<W, C>,
  ): Promise<MeetingResult<W, C> | null> {
    this.access.require('meeting.read');
    return this.repository.findById<W, C>(id, opts);
  }

  override async findByIds<W extends MeetingInclude = MeetingNoInclude, C extends MeetingColumns | undefined = undefined>(
    ids: readonly string[],
    opts?: ReadOptions<W, C>,
  ): Promise<Array<MeetingResult<W, C>>> {
    this.access.require('meeting.read');
    return this.repository.findByIds<W, C>(ids, opts);
  }

  override async list<W extends MeetingInclude = MeetingNoInclude, C extends MeetingColumns | undefined = undefined>(
    listOptions?: ListOptions<typeof meetings> & ReadOptions<W, C>,
  ): Promise<Array<MeetingResult<W, C>>> {
    this.access.require('meeting.read');
    return this.repository.list<W, C>(listOptions);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The entity's writes (LAYER-3b)
  //
  // Each records its events in the write's own transaction (`createRow`,
  // `updateRow`, `deleteRow`, in BaseService). With `generate: { writes: false }`
  // this service has none of them.
  // ═══════════════════════════════════════════════════════════════════════

  /** Takes every field a create request must have, and any other column of the row. */
  async create(input: CreateMeetingDto & globalThis.Partial<Meeting>, tx?: DrizzleTx): Promise<Meeting> {
    this.access.require('meeting.create');
    return this.createRow(input, tx);
  }

  async update(id: string, patch: globalThis.Partial<Meeting>, tx?: DrizzleTx): Promise<Meeting> {
    this.access.require('meeting.update');
    return this.updateRow(id, patch, tx);
  }

  async delete(id: string, tx?: DrizzleTx): Promise<void> {
    this.access.require('meeting.delete');
    return this.deleteRow(id, tx);
  }

  // BaseService records each write's lifecycle events (created/updated/deleted +
  // per-field changes) in the write's transaction, when the events subsystem is
  // installed.
  //
  // Inherited from ActivityEntityService:
  //   findById, findByIds, list, count, exists
  //   findByDateRange, findByUser, findBySubject, findRecent

  // ═══════════════════════════════════════════════════════════════════════
  // The entity's API reads (LAYER-2, ADR-049)
  //
  // What the read routes and commands call: the default shape and the
  // not-found live here, not in a use case. The plain forwarders above stay
  // plain (no options → the plain row, a missing one → null, READ-1 §2.3).
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * SHAPES-1 (ADR-048 §3): with no `read`, a meeting comes back `detailed` — every column, each entity it
   * refers to as its reference, its parts in full — in one statement. A caller passing its own read options (the
   * controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets exactly those, and
   * the exact nested result type, because `R` is inferred at the call site. A missing row throws.
   */
  async get<R extends MeetingReadOptions = typeof MeetingShapes.detailed>(
    id: string,
    read?: R,
  ): Promise<MeetingResultOfRead<R>> {
    this.access.require('meeting.read');
    // The repository's result type is `ResultOf` over the same options; its generic parameters cannot be inferred
    // through `R`, so the row is typed by the read that produced it.
    const entity = (await this.repository.findById(id, (read ?? MeetingShapes.detailed) as never)) as unknown as
      | MeetingResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) throw this.notFound(id);
    return entity;
  }

  /**
   * Paginated list of meetings (pagination-by-default).
   *
   * Composes `list({ where, limit, offset, sort })` + `count(where)`
   * into a `Page<Meeting>` envelope. Defaults: page 1,
   * pageSize 50 (max 200), sort `created_at desc, id desc`. `total`/`pageCount`
   * reflect the (optionally filtered) set, so pagination composes with where
   * filters orthogonally — it works fully unfiltered too. `listOptions.where` is the
   * filter seam — a ROW FILTER, `(t) => eq(t.name, x)`, handed whichever table
   * handle the executing path holds (READ-1 §4); the same value reaches the list and
   * the count, so the page and its total describe one set: the entity's search, when its YAML declares one, ANDs
   * its predicates and pages through here, so search and list share one
   * envelope (#744).
   *
   * v1 ENGINE = OFFSET. `nextCursor` is computed from the last row and emitted
   * (contract-stable), but cursor-REQUEST honoring (keyset seek) is DEFERRED:
   * `resolved.cursor` is accepted and ignored here. The keyset swap belongs in
   * the marked seam below — fetch by `WHERE (created_at, id) < decodeCursor(cursor)`
   * instead of `offset` — and is otherwise invisible to the controller/UI.
   *
   * SHAPES-1 (ADR-048 §3): with no `read`, each row is the `summary` — every column, with each entity it refers to as its reference. A caller passing its own read
   * options (the controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets
   * exactly those. Every hop is scoped by the relations manifest, so pagination composes with a nested read without
   * widening what the reader can see.
   */
  async page<R extends MeetingReadOptions = typeof MeetingShapes.summary>(
    listQuery?: RuntimeListQuery,
    listOptions: { read?: R; where?: RuntimeRowFilter<typeof meetings> } = {},
  ): Promise<RuntimePage<MeetingResultOfRead<R>>> {
    this.access.require('meeting.read');
    const { read: readShape = MeetingShapes.summary, where: whereClause } = listOptions;
    const resolvedQuery = resolveListQuery(listQuery);

    // Default sort: `created_at desc, id desc` (id is the stable keyset
    // tie-break). A caller `sort_by` that names a real column is honored in the
    // requested direction with the id tie-break appended; one that names no
    // column is refused (HTTP-1).
    //
    // Expressed as COLUMN KEYS, not a rendered SQL fragment: the repository
    // renders it against whichever table handle the executing path holds, and the
    // relational query builder (the `with`-include path) aliases the root table
    // (REL-2 §2.4). A pre-rendered fragment would name `meetings`,
    // which is not in scope there.
    const sortColumn = resolvedQuery.sortBy.replace(
      /_([a-z])/g,
      (_m: string, c: string) => c.toUpperCase(),
    );
    // `hasColumn` — the repository's own column test (an own-key check, so
    // `?sort_by=to_string` is unknown, not `Object.prototype.toString`).
    const isKnownColumn = hasColumn(meetings, sortColumn);
    if (listQuery?.sort_by && !isKnownColumn) throw unknownSortColumn(listQuery.sort_by, 'meeting');
    const sortTerms: RuntimeSortTerm[] = isKnownColumn
      ? [
          { column: sortColumn, direction: resolvedQuery.sortOrder },
          { column: 'id', direction: 'desc' },
        ]
      : [
          { column: 'createdAt', direction: 'desc' },
          { column: 'id', direction: 'desc' },
        ];

    // The ListQuery owns only pagination + sort; filtering is the caller's
    // `where` (undefined = unfiltered). The same `where` goes to both the list
    // and the count, so `total`/`pageCount` describe the filtered set.

    // KEYSET SEAM (deferred — v1 fetches by offset). When the keyset upgrade
    // lands, branch here on `resolvedQuery.cursor`: decode it and fetch by
    // `WHERE (created_at, id) < (cursorCreatedAt, cursorId)` LIMIT pageSize,
    // dropping the offset. The envelope + nextCursor below are unchanged.
    const [pageRows, rowTotal] = await Promise.all([
      // As in `get`: the rows are typed by the read options that produced them.
      this.repository.list({
        where: whereClause,
        limit: resolvedQuery.pageSize,
        offset: resolvedQuery.offset,
        sort: sortTerms,
        ...readShape,
      } as never) as unknown as Promise<Array<MeetingResultOfRead<R>>>,
      this.repository.count(whereClause),
    ]);

    return buildPage(pageRows, rowTotal, resolvedQuery);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Capability forwarders (ADR-041)
  // Pass-through to the repository, where the capability's mixin lives.
  // ═══════════════════════════════════════════════════════════════════════

  /** Contributed by the `Communication` capability. */
  findByRole(
    ...args: globalThis.Parameters<MeetingRepository['findByRole']>
  ): globalThis.ReturnType<MeetingRepository['findByRole']> {
    this.access.require('meeting.read');
    return this.repository.findByRole(...args);
  }

  /** Contributed by the `Communication` capability. */
  participants(
    ...args: globalThis.Parameters<MeetingRepository['participants']>
  ): globalThis.ReturnType<MeetingRepository['participants']> {
    this.access.require('meeting.read');
    return this.repository.participants(...args);
  }
}
