
import { Injectable, Inject, Optional } from '@nestjs/common';
import type { Access as RuntimeAccess } from '@shared/access/index';
import { WithAnalytics } from '@shared/base-classes/with-analytics';
import { EVENT_BUS } from '@shared/constants/tokens';
import { BaseService } from '@shared/base-classes/base-service';
import type { Permission as AppPermission } from '../../generated/permissions';
import { TaskRepository } from './task.repository';
import type {
  TaskColumns,
  TaskInclude,
  TaskNoInclude,
  TaskResult,
} from './task.repository';
import { hasColumn, type ListOptions, type ReadOptions, type RowFilter as RuntimeRowFilter, type SortTerm as RuntimeSortTerm } from '@shared/base-classes/base-repository';
import { buildPage, resolveListQuery, unknownSortColumn, type ListQuery as RuntimeListQuery, type Page as RuntimePage } from '@shared/http/page';
import { tasks, type Task } from './task.entity';
import { TaskShapes, type TaskReadOptions, type TaskResultOfRead } from './task.shapes';
import { and, eq, ilike, type SQL } from 'drizzle-orm';

/** The list query (paging + sort) plus the filters declared in task.yaml's `queries: - name: search`. */
export interface SearchTasksInput extends RuntimeListQuery {
  projectId?: string;
  search?: string;
}

@Injectable()
export class TaskService extends WithAnalytics(
  BaseService<TaskRepository, Task>,
) {
  protected override readonly entityName = 'task';
  protected override readonly entityLabel = 'Task';
  /** Over this app's own permissions: one it doesn't have is a compile error. */
  declare protected readonly access: RuntimeAccess<AppPermission>;

  /** Injected by NestJS when EventsModule is registered. */
  @Optional() @Inject(EVENT_BUS)
  protected override eventBus: any = undefined;

  constructor(
    protected override readonly repository: TaskRepository,
  ) {
    super(repository);
    // findById / findByIds / list are forwarded below and the API reads are defined
    // there — a method of that name (or `count`) on a pattern's service base would
    // never run, so construction throws, naming it.
    this.claimGeneratedReads(TaskService, ['get', 'page', 'search'], 'task.read');
  }

  /** What every read of a task asks for, those inherited from BaseService among them. */
  protected override requireRead(): void {
    this.access.require('task.read');
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The read surface (READ-1 §7) — pass-through, not composition
  //
  // DELEGATION ONLY: the repository's signatures, forwarded so a use case or the
  // HTTP layer can carry a column mask and an allowlisted include to the
  // one place that executes and scopes it. No join logic, no sibling-repository
  // calls, no navigator — the navigator is REL-3's (#588).
  // ═══════════════════════════════════════════════════════════════════════

  override async findById<W extends TaskInclude = TaskNoInclude, C extends TaskColumns | undefined = undefined>(
    id: string,
    opts?: ReadOptions<W, C>,
  ): Promise<TaskResult<W, C> | null> {
    this.access.require('task.read');
    return this.repository.findById<W, C>(id, opts);
  }

  override async findByIds<W extends TaskInclude = TaskNoInclude, C extends TaskColumns | undefined = undefined>(
    ids: readonly string[],
    opts?: ReadOptions<W, C>,
  ): Promise<Array<TaskResult<W, C>>> {
    this.access.require('task.read');
    return this.repository.findByIds<W, C>(ids, opts);
  }

  override async list<W extends TaskInclude = TaskNoInclude, C extends TaskColumns | undefined = undefined>(
    listOptions?: ListOptions<typeof tasks> & ReadOptions<W, C>,
  ): Promise<Array<TaskResult<W, C>>> {
    this.access.require('task.read');
    return this.repository.list<W, C>(listOptions);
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
   * HTTP-1: with no `read`, a task comes back `http.detailed` — the columns an answer may hold, each
   * entity it refers to as its reference, its parts in full — in one statement. A caller passing its own read options
   * (`TaskShapes.detailed` for every column) gets exactly those, and the exact nested result type,
   * because `R` is inferred at the call site. A missing row throws.
   */
  async get<R extends TaskReadOptions = typeof TaskShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<TaskResultOfRead<R>> {
    this.access.require('task.read');
    // The repository's result type is `ResultOf` over the same options; its generic parameters cannot be inferred
    // through `R`, so the row is typed by the read that produced it.
    const entity = (await this.repository.findById(id, (read ?? TaskShapes.http.detailed) as never)) as unknown as
      | TaskResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) throw this.notFound(id);
    return entity;
  }

  /**
   * Paginated list of tasks (pagination-by-default).
   *
   * Composes `list({ where, limit, offset, sort })` + `count(where)`
   * into a `Page<Task>` envelope. Defaults: page 1,
   * pageSize 50 (max 200), sort `id desc` — tasks declares no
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
   * HTTP-1: with no `read`, each row is the `http.summary`, the columns an answer may hold: all of them, with each entity it refers to as its reference. A caller passing its own read
   * options (the controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets
   * exactly those. Every hop is scoped by the relations manifest, so pagination composes with a nested read without
   * widening what the reader can see.
   */
  async page<R extends TaskReadOptions = typeof TaskShapes.http.summary>(
    listQuery?: RuntimeListQuery,
    listOptions: { read?: R; where?: RuntimeRowFilter<typeof tasks> } = {},
  ): Promise<RuntimePage<TaskResultOfRead<R>>> {
    this.access.require('task.read');
    const { read: readShape = TaskShapes.http.summary, where: whereClause } = listOptions;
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
    // (REL-2 §2.4). A pre-rendered fragment would name `tasks`,
    // which is not in scope there.
    const sortColumn = resolvedQuery.sortBy.replace(
      /_([a-z])/g,
      (_m: string, c: string) => c.toUpperCase(),
    );
    // `hasColumn` — the repository's own column test (an own-key check, so
    // `?sort_by=to_string` is unknown, not `Object.prototype.toString`).
    const isKnownColumn = !!listQuery?.sort_by && hasColumn(tasks, sortColumn);
    if (listQuery?.sort_by && !isKnownColumn) throw unknownSortColumn(listQuery.sort_by, 'task');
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
      } as never) as unknown as Promise<Array<TaskResultOfRead<R>>>,
      this.repository.count(whereClause),
    ]);

    return buildPage(pageRows, rowTotal, resolvedQuery);
  }

  /**
   * Filtered search — generated from the `queries: - name: search` block.
   *
   * A search is the list with a `where`: it ANDs the declared filters
   * (and an ilike on `title`) and pages through `page`,
   * so paging, sort and the `Page<T>` envelope are the list endpoint's own (#744).
   * With no `read`, each row is the `http.summary`, as `page`'s is.
   */
  async search<R extends TaskReadOptions = typeof TaskShapes.http.summary>(
    searchInput: SearchTasksInput,
    searchOptions: { read?: R } = {},
  ): Promise<RuntimePage<TaskResultOfRead<R>>> {
    this.access.require('task.read');
    // A ROW FILTER, not a rendered SQL: the list renders it against the table
    // handle its executing path holds — the aliased root on the relational path
    // (READ-1 §4). Built from `t`, never from the imported table.
    const rowFilter = (t: typeof tasks): SQL | undefined => {
      // Every filter that is given is applied, 0 and empty text included: only `undefined` means there is none.
      const whereTerms: SQL[] = [];
      if (searchInput.projectId !== undefined) whereTerms.push(eq(t.projectId, searchInput.projectId));
      if (searchInput.search) whereTerms.push(ilike(t.title, `%${searchInput.search}%`));

      return and(...whereTerms);
    };

    // No declared filter set = no `where`. A row filter that happens to render to nothing is still a defined
    // closure, and a child's list routes on whether a `where` is present (RFC-0006 §8): an empty search must read
    // as the plain list, with its default order, not as a filtered one.
    const hasFilter = [
      searchInput.projectId !== undefined,
      globalThis.Boolean(searchInput.search),
    ].some(globalThis.Boolean);

    return this.page(searchInput, { ...searchOptions, ...(hasFilter ? { where: rowFilter } : {}) });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Declarative queries (from queries: block in entity YAML)
  // Pass-through to repository — keeps use-cases on the service layer so
  // cross-cutting concerns (analytics, events) stay uniform.
  // ═══════════════════════════════════════════════════════════════════════

  async findByTitle<W extends TaskInclude = TaskNoInclude, C extends TaskColumns | undefined = undefined>(
    title: string,
    opts?: ReadOptions<W, C>,
  ): Promise<Array<TaskResult<W, C>>> {
    this.access.require('task.read');
    return this.repository.findByTitle<W, C>(title, opts);
  }

}
