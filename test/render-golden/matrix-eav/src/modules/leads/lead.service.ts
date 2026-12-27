
import { Injectable, Inject, Optional } from '@nestjs/common';
import type { Access as RuntimeAccess } from '@shared/access/index';
import { WithAnalytics } from '@shared/base-classes/with-analytics';
import { EVENT_BUS } from '@shared/constants/tokens';
import { IntegratedEntityService } from '@shared/base-classes/integrated-entity-service';
import type { Permission as AppPermission } from '../../generated/permissions';
import { LeadRepository } from './lead.repository';
import type {
  LeadColumns,
  LeadNoInclude,
  LeadResult,
} from './lead.repository';
import type { CreateLeadDto } from './dto/create-lead.dto';
import type { DrizzleTx } from '@shared/types/drizzle';
import { hasColumn, type ListOptions, type ReadOptions, type RowFilter as RuntimeRowFilter, type SortTerm as RuntimeSortTerm } from '@shared/base-classes/base-repository';
import { buildPage, resolveListQuery, unknownSortColumn, type ListQuery as RuntimeListQuery, type Page as RuntimePage } from '@shared/http/page';
import { leads, type Lead } from './lead.entity';
import { LeadShapes, type LeadReadOptions, type LeadResultOfRead } from './lead.shapes';
import { FieldValueService } from '../field-values/field-value.service';

@Injectable()
export class LeadService extends WithAnalytics(
  IntegratedEntityService<LeadRepository, Lead>,
) {
  protected override readonly entityName = 'lead';
  protected override readonly entityLabel = 'Lead';
  /** Over this app's own permissions: one it doesn't have is a compile error. */
  declare protected readonly access: RuntimeAccess<AppPermission>;

  /** Injected by NestJS when EventsModule is registered. */
  @Optional() @Inject(EVENT_BUS)
  protected override eventBus: any = undefined;

  constructor(
    protected override readonly repository: LeadRepository,
    private readonly fieldValues: FieldValueService,
  ) {
    super(repository);
    // findById / findByIds / list are forwarded below and the API reads are defined
    // there — a method of that name (or `count`) on a pattern's service base would
    // never run, so construction throws, naming it.
    this.claimGeneratedReads(LeadService, ['get', 'page'], 'lead.read');
  }

  /** What every read of a lead asks for, those inherited from IntegratedEntityService among them. */
  protected override requireRead(): void {
    this.access.require('lead.read');
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The read surface (READ-1 §7) — pass-through, not composition
  //
  // DELEGATION ONLY: the repository's signatures, forwarded so a use case or the
  // HTTP layer can carry a column mask to the
  // one place that executes and scopes it. No join logic, no sibling-repository
  // calls, no navigator — the navigator is REL-3's (#588).
  // ═══════════════════════════════════════════════════════════════════════

  override async findById<C extends LeadColumns | undefined = undefined>(
    id: string,
    opts?: ReadOptions<never, C>,
  ): Promise<LeadResult<LeadNoInclude, C> | null> {
    this.access.require('lead.read');
    return this.repository.findById<C>(id, opts);
  }

  override async findByIds<C extends LeadColumns | undefined = undefined>(
    ids: readonly string[],
    opts?: ReadOptions<never, C>,
  ): Promise<Array<LeadResult<LeadNoInclude, C>>> {
    this.access.require('lead.read');
    return this.repository.findByIds<C>(ids, opts);
  }

  override async list<C extends LeadColumns | undefined = undefined>(
    listOptions?: ListOptions<typeof leads> & ReadOptions<never, C>,
  ): Promise<Array<LeadResult<LeadNoInclude, C>>> {
    this.access.require('lead.read');
    return this.repository.list<C>(listOptions);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The entity's writes (LAYER-3b)
  //
  // Each records its events in the write's own transaction (`createRow`,
  // `updateRow`, `deleteRow`, in BaseService). With `generate: { writes: false }`
  // this service has none of them.
  // ═══════════════════════════════════════════════════════════════════════

  /** Takes every field a create request must have, and any other column of the row. */
  async create(input: CreateLeadDto & globalThis.Partial<Lead>, tx?: DrizzleTx): Promise<Lead> {
    this.access.require('lead.create');
    return this.createRow(input, tx);
  }

  /** `savedBeside`: custom fields are saved with it, so it is an update even when `patch` names no column. */
  async update(id: string, patch: globalThis.Partial<Lead>, tx?: DrizzleTx, options?: { savedBeside?: boolean }): Promise<Lead> {
    this.access.require('lead.update');
    return this.updateRow(id, patch, tx, options);
  }

  async delete(id: string, tx?: DrizzleTx): Promise<void> {
    this.access.require('lead.delete');
    return this.deleteRow(id, tx);
  }

  // BaseService records each write's lifecycle events (created/updated/deleted +
  // per-field changes) in the write's transaction, when the events subsystem is
  // installed.
  //
  // Inherited from IntegratedEntityService:
  //   findById, findByIds, list, count, exists
  //   findByExternalId, findManyByExternalIds

  // ═══════════════════════════════════════════════════════════════════════
  // The entity's API reads (LAYER-2, ADR-049)
  //
  // What the read routes and commands call: the default shape and the
  // not-found live here, not in a use case. The plain forwarders above stay
  // plain (no options → the plain row, a missing one → null, READ-1 §2.3).
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * SHAPES-1 (ADR-048 §3): with no `read`, a lead comes back `detailed` — every column, each entity it
   * refers to as its reference, its parts in full — in one statement. A caller passing its own read options (the
   * controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets exactly those, and
   * the exact nested result type, because `R` is inferred at the call site. A missing row throws.
   */
  async get<R extends LeadReadOptions = typeof LeadShapes.detailed>(
    id: string,
    read?: R,
  ): Promise<LeadResultOfRead<R>> {
    this.access.require('lead.read');
    // The repository's result type is `ResultOf` over the same options; its generic parameters cannot be inferred
    // through `R`, so the row is typed by the read that produced it.
    const entity = (await this.repository.findById(id, (read ?? LeadShapes.detailed) as never)) as unknown as
      | LeadResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) throw this.notFound(id);
    return entity;
  }

  /**
   * Paginated list of leads (pagination-by-default).
   *
   * Composes `list({ where, limit, offset, sort })` + `count(where)`
   * into a `Page<Lead>` envelope. Defaults: page 1,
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
  async page<R extends LeadReadOptions = typeof LeadShapes.summary>(
    listQuery?: RuntimeListQuery,
    listOptions: { read?: R; where?: RuntimeRowFilter<typeof leads> } = {},
  ): Promise<RuntimePage<LeadResultOfRead<R>>> {
    this.access.require('lead.read');
    const { read: readShape = LeadShapes.summary, where: whereClause } = listOptions;
    const resolvedQuery = resolveListQuery(listQuery);

    // Default sort: `created_at desc, id desc` (id is the stable keyset
    // tie-break). A caller `sort_by` that names a real column is honored in the
    // requested direction with the id tie-break appended; one that names no
    // column is refused (HTTP-1).
    //
    // Expressed as COLUMN KEYS, not a rendered SQL fragment: the repository
    // renders it against whichever table handle the executing path holds, and the
    // relational query builder (the `with`-include path) aliases the root table
    // (REL-2 §2.4). A pre-rendered fragment would name `leads`,
    // which is not in scope there.
    const sortColumn = resolvedQuery.sortBy.replace(
      /_([a-z])/g,
      (_m: string, c: string) => c.toUpperCase(),
    );
    // `hasColumn` — the repository's own column test (an own-key check, so
    // `?sort_by=to_string` is unknown, not `Object.prototype.toString`).
    const isKnownColumn = hasColumn(leads, sortColumn) && !['provider', 'providerMetadata'].includes(sortColumn);
    if (listQuery?.sort_by && !isKnownColumn) throw unknownSortColumn(listQuery.sort_by, 'lead');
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
      } as never) as unknown as Promise<Array<LeadResultOfRead<R>>>,
      this.repository.count(whereClause),
    ]);

    return buildPage(pageRows, rowTotal, resolvedQuery);
  }


  /**
   * EAV paired read (ADR-13): fetch the entity and merge dynamic `field_values`
   * into a single `fields` bag. FieldValueService owns the FieldDefinition
   * lookup internally. Use this for frontend detail views, LLM context,
   * exports. An API read (LAYER-2): a missing row throws.
   */
  async findByIdWithFields(
    id: string,
  ): Promise<Lead & { fields: globalThis.Record<string, unknown> }> {
    this.access.require('lead.read');
    const entity = await this.repository.findById(id);
    if (!entity) throw this.notFound(id);
    const fields = await this.fieldValues.findMergedByEntity('lead', id);
    return { ...entity, fields };
  }

  /**
   * EAV paired read (ADR-13): list variant. Fetches all entities then merges
   * each one's EAV fields via FieldValueService. Acceptable for modest result
   * sets; page externally for large collections.
   */
  async listWithFields(): Promise<Array<Lead & { fields: globalThis.Record<string, unknown> }>> {
    this.access.require('lead.read');
    const entities = await this.repository.list();
    if (entities.length === 0) return [];
    return Promise.all(
      entities.map(async (entity) => {
        const fields = await this.fieldValues.findMergedByEntity('lead', entity.id);
        return { ...entity, fields };
      }),
    );
  }
}
