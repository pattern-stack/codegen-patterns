
import { Injectable, Inject, Optional } from '@nestjs/common';
import type { Access as RuntimeAccess } from '@shared/access/index';
import { WithAnalytics } from '@shared/base-classes/with-analytics';
import { EVENT_BUS } from '@shared/constants/tokens';
import { BaseService } from '@shared/base-classes/base-service';
import type { Permission as AppPermission } from '../../generated/permissions';
import { TicketRepository } from './ticket.repository';
import type {
  TicketColumns,
  TicketInclude,
  TicketNoInclude,
  TicketResult,
} from './ticket.repository';
import type { CreateTicketDto } from './dto/create-ticket.dto';
import type { DrizzleTx } from '@shared/types/drizzle';
import { hasColumn, type ListOptions, type ReadOptions, type RowFilter as RuntimeRowFilter, type SortTerm as RuntimeSortTerm } from '@shared/base-classes/base-repository';
import { buildPage, resolveListQuery, unknownSortColumn, type ListQuery as RuntimeListQuery, type Page as RuntimePage } from '@shared/http/page';
import { tickets, type Ticket } from './ticket.entity';
import { TicketShapes, type TicketReadOptions, type TicketResultOfRead } from './ticket.shapes';

@Injectable()
export class TicketService extends WithAnalytics(
  BaseService<TicketRepository, Ticket>,
) {
  protected override readonly entityName = 'ticket';
  protected override readonly entityLabel = 'Ticket';
  /** Over this app's own permissions: one it doesn't have is a compile error. */
  declare protected readonly access: RuntimeAccess<AppPermission>;

  /** Injected by NestJS when EventsModule is registered. */
  @Optional() @Inject(EVENT_BUS)
  protected override eventBus: any = undefined;

  constructor(
    protected override readonly repository: TicketRepository,
  ) {
    super(repository);
    // findById / findByIds / list are forwarded below and the API reads are defined
    // there — a method of that name (or `count`) on a pattern's service base would
    // never run, so construction throws, naming it.
    this.claimGeneratedReads(TicketService, ['get', 'page'], 'ticket.read');
  }

  /** What every read of a ticket asks for, those inherited from BaseService among them. */
  protected override requireRead(): void {
    this.access.require('ticket.read');
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The read surface (READ-1 §7) — pass-through, not composition
  //
  // DELEGATION ONLY: the repository's signatures, forwarded so a use case or the
  // HTTP layer can carry a column mask and an allowlisted include to the
  // one place that executes and scopes it. No join logic, no sibling-repository
  // calls, no navigator — the navigator is REL-3's (#588).
  // ═══════════════════════════════════════════════════════════════════════

  override async findById<W extends TicketInclude = TicketNoInclude, C extends TicketColumns | undefined = undefined>(
    id: string,
    opts?: ReadOptions<W, C>,
  ): Promise<TicketResult<W, C> | null> {
    this.access.require('ticket.read');
    return this.repository.findById<W, C>(id, opts);
  }

  override async findByIds<W extends TicketInclude = TicketNoInclude, C extends TicketColumns | undefined = undefined>(
    ids: readonly string[],
    opts?: ReadOptions<W, C>,
  ): Promise<Array<TicketResult<W, C>>> {
    this.access.require('ticket.read');
    return this.repository.findByIds<W, C>(ids, opts);
  }

  override async list<W extends TicketInclude = TicketNoInclude, C extends TicketColumns | undefined = undefined>(
    listOptions?: ListOptions<typeof tickets> & ReadOptions<W, C>,
  ): Promise<Array<TicketResult<W, C>>> {
    this.access.require('ticket.read');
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
  async create(input: CreateTicketDto & globalThis.Partial<Ticket>, tx?: DrizzleTx): Promise<Ticket> {
    this.access.require('ticket.create');
    return this.createRow(input, tx);
  }

  async update(id: string, patch: globalThis.Partial<Ticket>, tx?: DrizzleTx): Promise<Ticket> {
    this.access.require('ticket.update');
    return this.updateRow(id, patch, tx);
  }

  async delete(id: string, tx?: DrizzleTx): Promise<void> {
    this.access.require('ticket.delete');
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
   * SHAPES-1 (ADR-048 §3): with no `read`, a ticket comes back `detailed` — every column, each entity it
   * refers to as its reference, its parts in full — in one statement. A caller passing its own read options (the
   * controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets exactly those, and
   * the exact nested result type, because `R` is inferred at the call site. A missing row throws.
   */
  async get<R extends TicketReadOptions = typeof TicketShapes.detailed>(
    id: string,
    read?: R,
  ): Promise<TicketResultOfRead<R>> {
    this.access.require('ticket.read');
    // The repository's result type is `ResultOf` over the same options; its generic parameters cannot be inferred
    // through `R`, so the row is typed by the read that produced it.
    const entity = (await this.repository.findById(id, (read ?? TicketShapes.detailed) as never)) as unknown as
      | TicketResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) throw this.notFound(id);
    return entity;
  }

  /**
   * Paginated list of tickets (pagination-by-default).
   *
   * Composes `list({ where, limit, offset, sort })` + `count(where)`
   * into a `Page<Ticket>` envelope. Defaults: page 1,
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
  async page<R extends TicketReadOptions = typeof TicketShapes.summary>(
    listQuery?: RuntimeListQuery,
    listOptions: { read?: R; where?: RuntimeRowFilter<typeof tickets> } = {},
  ): Promise<RuntimePage<TicketResultOfRead<R>>> {
    this.access.require('ticket.read');
    const { read: readShape = TicketShapes.summary, where: whereClause } = listOptions;
    const resolvedQuery = resolveListQuery(listQuery);

    // Default sort: `created_at desc, id desc` (id is the stable keyset
    // tie-break). A caller `sort_by` that names a real column is honored in the
    // requested direction with the id tie-break appended; one that names no
    // column is refused (HTTP-1).
    //
    // Expressed as COLUMN KEYS, not a rendered SQL fragment: the repository
    // renders it against whichever table handle the executing path holds, and the
    // relational query builder (the `with`-include path) aliases the root table
    // (REL-2 §2.4). A pre-rendered fragment would name `tickets`,
    // which is not in scope there.
    const sortColumn = resolvedQuery.sortBy.replace(
      /_([a-z])/g,
      (_m: string, c: string) => c.toUpperCase(),
    );
    // `hasColumn` — the repository's own column test (an own-key check, so
    // `?sort_by=to_string` is unknown, not `Object.prototype.toString`).
    const isKnownColumn = hasColumn(tickets, sortColumn);
    if (listQuery?.sort_by && !isKnownColumn) throw unknownSortColumn(listQuery.sort_by, 'ticket');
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
      } as never) as unknown as Promise<Array<TicketResultOfRead<R>>>,
      this.repository.count(whereClause),
    ]);

    return buildPage(pageRows, rowTotal, resolvedQuery);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Declarative queries (from queries: block in entity YAML)
  // Pass-through to repository — keeps use-cases on the service layer so
  // cross-cutting concerns (analytics, events) stay uniform.
  // ═══════════════════════════════════════════════════════════════════════

  async findByAccountId<W extends TicketInclude = TicketNoInclude, C extends TicketColumns | undefined = undefined>(
    accountId: string,
    opts?: ReadOptions<W, C>,
  ): Promise<Array<TicketResult<W, C>>> {
    this.access.require('ticket.read');
    return this.repository.findByAccountId<W, C>(accountId, opts);
  }

  async findByAssigneeId<W extends TicketInclude = TicketNoInclude, C extends TicketColumns | undefined = undefined>(
    assigneeId: string,
    opts?: ReadOptions<W, C>,
  ): Promise<TicketResult<W, C> | null> {
    this.access.require('ticket.read');
    return this.repository.findByAssigneeId<W, C>(assigneeId, opts);
  }

  async findByTitle<W extends TicketInclude = TicketNoInclude, C extends TicketColumns | undefined = undefined>(
    title: string,
    opts?: ReadOptions<W, C>,
  ): Promise<Array<TicketResult<W, C>>> {
    this.access.require('ticket.read');
    return this.repository.findByTitle<W, C>(title, opts);
  }

  async findTitlesByAccountId(accountId: string): Promise<string[]> {
    this.access.require('ticket.read');
    return this.repository.findTitlesByAccountId(accountId);
  }

}
