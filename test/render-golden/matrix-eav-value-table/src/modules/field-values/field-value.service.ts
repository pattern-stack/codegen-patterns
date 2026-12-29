
import { Injectable, Inject, Optional } from '@nestjs/common';
import type { Access as RuntimeAccess } from '@shared/access/index';
import { WithAnalytics } from '@shared/base-classes/with-analytics';
import { EVENT_BUS } from '@shared/constants/tokens';
import { MetadataEntityService } from '@shared/base-classes/metadata-entity-service';
import type { Permission as AppPermission } from '../../generated/permissions';
import { FieldValueRepository } from './field-value.repository';
import type {
  FieldValueColumns,
  FieldValueNoInclude,
  FieldValueResult,
} from './field-value.repository';
import type { CreateFieldValueDto } from './dto/create-field-value.dto';
import { hasColumn, type ListOptions, type ReadOptions, type RowFilter as RuntimeRowFilter, type SortTerm as RuntimeSortTerm } from '@shared/base-classes/base-repository';
import { buildPage, resolveListQuery, unknownSortColumn, type ListQuery as RuntimeListQuery, type Page as RuntimePage } from '@shared/http/page';
import { field_values, type FieldValue } from './field-value.entity';
import { FieldValueShapes, type FieldValueReadOptions, type FieldValueResultOfRead } from './field-value.shapes';
import { toEavRows, mergeEavRows } from '@shared/eav-helpers';
import type { DrizzleTx } from '@shared/types/drizzle';
import { FieldDefinitionRepository } from '../field-definitions/field-definition.repository';

@Injectable()
export class FieldValueService extends WithAnalytics(
  MetadataEntityService<FieldValueRepository, FieldValue>,
) {
  protected override readonly entityName = 'field_value';
  protected override readonly entityLabel = 'FieldValue';
  /** Over this app's own permissions: one it doesn't have is a compile error. */
  declare protected readonly access: RuntimeAccess<AppPermission>;

  /** Injected by NestJS when EventsModule is registered. */
  @Optional() @Inject(EVENT_BUS)
  protected override eventBus: any = undefined;

  constructor(
    protected override readonly repository: FieldValueRepository,
    private readonly definitionRepo: FieldDefinitionRepository,
  ) {
    super(repository);
    // findById / findByIds / list are forwarded below and the API reads are defined
    // there — a method of that name (or `count`) on a pattern's service base would
    // never run, so construction throws, naming it.
    this.claimGeneratedReads(FieldValueService, ['get', 'page'], 'field_value.read');
  }

  /** What every read of a field_value asks for, those inherited from MetadataEntityService among them. */
  protected override requireRead(): void {
    this.access.require('field_value.read');
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The read surface (READ-1 §7) — pass-through, not composition
  //
  // DELEGATION ONLY: the repository's signatures, forwarded so a use case or the
  // HTTP layer can carry a column mask to the
  // one place that executes and scopes it. No join logic, no sibling-repository
  // calls, no navigator — the navigator is REL-3's (#588).
  // ═══════════════════════════════════════════════════════════════════════

  override async findById<C extends FieldValueColumns | undefined = undefined>(
    id: string,
    opts?: ReadOptions<never, C>,
  ): Promise<FieldValueResult<FieldValueNoInclude, C> | null> {
    this.access.require('field_value.read');
    return this.repository.findById<C>(id, opts);
  }

  override async findByIds<C extends FieldValueColumns | undefined = undefined>(
    ids: readonly string[],
    opts?: ReadOptions<never, C>,
  ): Promise<Array<FieldValueResult<FieldValueNoInclude, C>>> {
    this.access.require('field_value.read');
    return this.repository.findByIds<C>(ids, opts);
  }

  override async list<C extends FieldValueColumns | undefined = undefined>(
    listOptions?: ListOptions<typeof field_values> & ReadOptions<never, C>,
  ): Promise<Array<FieldValueResult<FieldValueNoInclude, C>>> {
    this.access.require('field_value.read');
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
  async create(input: CreateFieldValueDto & globalThis.Partial<FieldValue>, tx?: DrizzleTx): Promise<FieldValue> {
    this.access.require('field_value.create');
    return this.createRow(input, tx);
  }

  async update(id: string, patch: globalThis.Partial<FieldValue>, tx?: DrizzleTx): Promise<FieldValue> {
    this.access.require('field_value.update');
    return this.updateRow(id, patch, tx);
  }

  async delete(id: string, tx?: DrizzleTx): Promise<void> {
    this.access.require('field_value.delete');
    return this.deleteRow(id, tx);
  }

  // BaseService records each write's lifecycle events (created/updated/deleted +
  // per-field changes) in the write's transaction, when the events subsystem is
  // installed.
  //
  // Inherited from MetadataEntityService:
  //   findById, findByIds, list, count, exists
  //   findByEntityIdAndType, listByEntity, listHistory

  // ═══════════════════════════════════════════════════════════════════════
  // The entity's API reads (LAYER-2, ADR-049)
  //
  // What the read routes and commands call: the default shape and the
  // not-found live here, not in a use case. The plain forwarders above stay
  // plain (no options → the plain row, a missing one → null, READ-1 §2.3).
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * HTTP-1: with no `read`, a field_value comes back `http.detailed` — the columns an answer may hold, each
   * entity it refers to as its reference, its parts in full — in one statement. A caller passing its own read options
   * (`FieldValueShapes.detailed` for every column) gets exactly those, and the exact nested result type,
   * because `R` is inferred at the call site. A missing row throws.
   */
  async get<R extends FieldValueReadOptions = typeof FieldValueShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<FieldValueResultOfRead<R>> {
    this.access.require('field_value.read');
    // The repository's result type is `ResultOf` over the same options; its generic parameters cannot be inferred
    // through `R`, so the row is typed by the read that produced it.
    const entity = (await this.repository.findById(id, (read ?? FieldValueShapes.http.detailed) as never)) as unknown as
      | FieldValueResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) throw this.notFound(id);
    return entity;
  }

  /**
   * Paginated list of field_values (pagination-by-default).
   *
   * Composes `list({ where, limit, offset, sort })` + `count(where)`
   * into a `Page<FieldValue>` envelope. Defaults: page 1,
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
   * HTTP-1: with no `read`, each row is the `http.summary`, the columns an answer may hold: all of them, with each entity it refers to as its reference. A caller passing its own read
   * options (the controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets
   * exactly those. Every hop is scoped by the relations manifest, so pagination composes with a nested read without
   * widening what the reader can see.
   */
  async page<R extends FieldValueReadOptions = typeof FieldValueShapes.http.summary>(
    listQuery?: RuntimeListQuery,
    listOptions: { read?: R; where?: RuntimeRowFilter<typeof field_values> } = {},
  ): Promise<RuntimePage<FieldValueResultOfRead<R>>> {
    this.access.require('field_value.read');
    const { read: readShape = FieldValueShapes.http.summary, where: whereClause } = listOptions;
    const resolvedQuery = resolveListQuery(listQuery);

    // Default sort: `created_at desc, id desc` (id is the stable keyset
    // tie-break). A caller `sort_by` that names a real column is honored in the
    // requested direction with the id tie-break appended; one that names no
    // column is refused (HTTP-1).
    //
    // Expressed as COLUMN KEYS, not a rendered SQL fragment: the repository
    // renders it against whichever table handle the executing path holds, and the
    // relational query builder (the `with`-include path) aliases the root table
    // (REL-2 §2.4). A pre-rendered fragment would name `field_values`,
    // which is not in scope there.
    const sortColumn = resolvedQuery.sortBy.replace(
      /_([a-z])/g,
      (_m: string, c: string) => c.toUpperCase(),
    );
    // `hasColumn` — the repository's own column test (an own-key check, so
    // `?sort_by=to_string` is unknown, not `Object.prototype.toString`).
    const isKnownColumn = hasColumn(field_values, sortColumn);
    if (listQuery?.sort_by && !isKnownColumn) throw unknownSortColumn(listQuery.sort_by, 'field_value');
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
      } as never) as unknown as Promise<Array<FieldValueResultOfRead<R>>>,
      this.repository.count(whereClause),
    ]);

    return buildPage(pageRows, rowTotal, resolvedQuery);
  }


  /**
   * EAV compound write (task #23) — upserts a bag of dynamic fields onto
   * an owning entity in a single transaction. Resolves field keys to
   * definition ids internally (by reading FieldDefinitionRepository),
   * so use-cases inject only this service. Unknown keys are skipped; the
   * caller is expected to have created the definitions first (auto-create
   * is a later step).
   */
  async upsertFieldsTransactional(
    entityType: string,
    entityId: string,
    userId: string,
    fields: globalThis.Record<string, unknown>,
    tx?: DrizzleTx,
  ): Promise<void> {
    this.access.require('field_value.create');
    this.access.require('field_value.update');
    if (!fields || globalThis.Object.keys(fields).length === 0) return;
    // On the caller's transaction: a second connection while it holds one can stop a small pool.
    const allDefs = await this.definitionRepo.list(undefined, tx);
    const defs = allDefs.filter((d) => (d as any).entityType === entityType);
    const defIdByKey = new globalThis.Map(defs.map((d) => [d.key, d.id]));
    const rows = toEavRows(entityId, entityType, userId, fields, defIdByKey);
    if (rows.length === 0) return;
    await this.repository.upsertCurrentValues(rows as Array<globalThis.Partial<FieldValue>>, tx);
  }

  /**
   * Asks for what `upsertFieldsTransactional` asks, and writes nothing. For a caller that saves
   * something else first: a refusal after that would leave its event out, on a bus that isn't part of the transaction.
   */
  requireFieldsWrite(): void {
    this.access.require('field_value.create');
    this.access.require('field_value.update');
  }

  /**
   * EAV paired read (task #23) — returns the current merged `{ key: value }`
   * bag for one owning entity. Resolves definition ids to keys internally.
   */
  async findMergedByEntity(
    entityType: string,
    entityId: string,
  ): Promise<globalThis.Record<string, unknown>> {
    this.access.require('field_value.read');
    const [rows, allDefs] = await Promise.all([
      this.repository.findByEntityIdAndType(entityId, entityType),
      this.definitionRepo.list(),
    ]);
    const defs = allDefs.filter((d) => (d as any).entityType === entityType);
    const defsById = new globalThis.Map(defs.map((d) => [d.id, { key: d.key }]));
    return mergeEavRows(rows as any, defsById);
  }
}
