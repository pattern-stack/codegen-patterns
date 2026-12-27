
import { Injectable, Inject, Optional, forwardRef } from '@nestjs/common';
import type { Access as RuntimeAccess } from '@shared/access/index';
import { WithAnalytics } from '@shared/base-classes/with-analytics';
import { EVENT_BUS } from '@shared/constants/tokens';
import { BaseService } from '@shared/base-classes/base-service';
import type { Permission as AppPermission } from '../../generated/permissions';
import { SkillRepository } from './skill.repository';
import type {
  SkillColumns,
  SkillNoInclude,
  SkillResult,
} from './skill.repository';
import type { CreateSkillDto } from './dto/create-skill.dto';
import type { DrizzleTx } from '@shared/types/drizzle';
import { hasColumn, type ListOptions, type ReadOptions, type RowFilter as RuntimeRowFilter, type SortTerm as RuntimeSortTerm } from '@shared/base-classes/base-repository';
import { buildPage, resolveListQuery, unknownSortColumn, type ListQuery as RuntimeListQuery, type Page as RuntimePage } from '@shared/http/page';
import { skills, type Skill } from './skill.entity';
import { SkillShapes, type SkillReadOptions, type SkillResultOfRead } from './skill.shapes';
import { MemberSkillService, MemberSkillLinkInput } from '../member-skills/member-skill.service';
import type { MemberSkill } from '../member-skills/member-skill.entity';
import type { Member } from '../members/member.entity';

@Injectable()
export class SkillService extends WithAnalytics(
  BaseService<SkillRepository, Skill>,
) {
  protected override readonly entityName = 'skill';
  protected override readonly entityLabel = 'Skill';
  /** Over this app's own permissions: one it doesn't have is a compile error. */
  declare protected readonly access: RuntimeAccess<AppPermission>;

  /** Injected by NestJS when EventsModule is registered. */
  @Optional() @Inject(EVENT_BUS)
  protected override eventBus: any = undefined;

  constructor(
    protected override readonly repository: SkillRepository,
  ) {
    super(repository);
    // findById / findByIds / list are forwarded below and the API reads are defined
    // there — a method of that name (or `count`) on a pattern's service base would
    // never run, so construction throws, naming it.
    this.claimGeneratedReads(SkillService, ['get', 'page'], 'skill.read');
  }

  /** What every read of a skill asks for, those inherited from BaseService among them. */
  protected override requireRead(): void {
    this.access.require('skill.read');
  }

  // ═══════════════════════════════════════════════════════════════════════
  // The read surface (READ-1 §7) — pass-through, not composition
  //
  // DELEGATION ONLY: the repository's signatures, forwarded so a use case or the
  // HTTP layer can carry a column mask to the
  // one place that executes and scopes it. No join logic, no sibling-repository
  // calls, no navigator — the navigator is REL-3's (#588).
  // ═══════════════════════════════════════════════════════════════════════

  override async findById<C extends SkillColumns | undefined = undefined>(
    id: string,
    opts?: ReadOptions<never, C>,
  ): Promise<SkillResult<SkillNoInclude, C> | null> {
    this.access.require('skill.read');
    return this.repository.findById<C>(id, opts);
  }

  override async findByIds<C extends SkillColumns | undefined = undefined>(
    ids: readonly string[],
    opts?: ReadOptions<never, C>,
  ): Promise<Array<SkillResult<SkillNoInclude, C>>> {
    this.access.require('skill.read');
    return this.repository.findByIds<C>(ids, opts);
  }

  override async list<C extends SkillColumns | undefined = undefined>(
    listOptions?: ListOptions<typeof skills> & ReadOptions<never, C>,
  ): Promise<Array<SkillResult<SkillNoInclude, C>>> {
    this.access.require('skill.read');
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
  async create(input: CreateSkillDto & globalThis.Partial<Skill>, tx?: DrizzleTx): Promise<Skill> {
    this.access.require('skill.create');
    return this.createRow(input, tx);
  }

  async update(id: string, patch: globalThis.Partial<Skill>, tx?: DrizzleTx): Promise<Skill> {
    this.access.require('skill.update');
    return this.updateRow(id, patch, tx);
  }

  async delete(id: string, tx?: DrizzleTx): Promise<void> {
    this.access.require('skill.delete');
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
   * SHAPES-1 (ADR-048 §3): with no `read`, a skill comes back `detailed` — every column, each entity it
   * refers to as its reference, its parts in full — in one statement. A caller passing its own read options (the
   * controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets exactly those, and
   * the exact nested result type, because `R` is inferred at the call site. A missing row throws.
   */
  async get<R extends SkillReadOptions = typeof SkillShapes.detailed>(
    id: string,
    read?: R,
  ): Promise<SkillResultOfRead<R>> {
    this.access.require('skill.read');
    // The repository's result type is `ResultOf` over the same options; its generic parameters cannot be inferred
    // through `R`, so the row is typed by the read that produced it.
    const entity = (await this.repository.findById(id, (read ?? SkillShapes.detailed) as never)) as unknown as
      | SkillResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) throw this.notFound(id);
    return entity;
  }

  /**
   * Paginated list of skills (pagination-by-default).
   *
   * Composes `list({ where, limit, offset, sort })` + `count(where)`
   * into a `Page<Skill>` envelope. Defaults: page 1,
   * pageSize 50 (max 200), sort `id desc` — skills declares no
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
  async page<R extends SkillReadOptions = typeof SkillShapes.summary>(
    listQuery?: RuntimeListQuery,
    listOptions: { read?: R; where?: RuntimeRowFilter<typeof skills> } = {},
  ): Promise<RuntimePage<SkillResultOfRead<R>>> {
    this.access.require('skill.read');
    const { read: readShape = SkillShapes.summary, where: whereClause } = listOptions;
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
    // (REL-2 §2.4). A pre-rendered fragment would name `skills`,
    // which is not in scope there.
    const sortColumn = resolvedQuery.sortBy.replace(
      /_([a-z])/g,
      (_m: string, c: string) => c.toUpperCase(),
    );
    // `hasColumn` — the repository's own column test (an own-key check, so
    // `?sort_by=to_string` is unknown, not `Object.prototype.toString`).
    const isKnownColumn = !!listQuery?.sort_by && hasColumn(skills, sortColumn);
    if (listQuery?.sort_by && !isKnownColumn) throw unknownSortColumn(listQuery.sort_by, 'skill');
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
      } as never) as unknown as Promise<Array<SkillResultOfRead<R>>>,
      this.repository.count(whereClause),
    ]);

    return buildPage(pageRows, rowTotal, resolvedQuery);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Junction fan-out (CGP-60)
  // Delegates to each junction's service; the same association is mirrored
  // on the other parent.
  // ═══════════════════════════════════════════════════════════════════════

  // member_skill — right side, fan-out to Member
  @Inject(forwardRef(() => MemberSkillService))
  private readonly memberSkillService!: MemberSkillService;

  async addToMember(
    skillId: string,
    memberId: string,
    link?: MemberSkillLinkInput,
    tx?: DrizzleTx,
  ): Promise<MemberSkill> {
    this.access.require('skill.update');
    return this.memberSkillService.attach(memberId, skillId, link, tx);
  }

  async removeFromMember(
    skillId: string,
    memberId: string,
    tx?: DrizzleTx,
  ): Promise<void> {
    this.access.require('skill.update');
    return this.memberSkillService.detach(memberId, skillId, tx);
  }

  async membersList(
    skillId: string,
    opts?: { cursor?: string; limit?: number },
  ): Promise<Array<{ entity: Member; link: MemberSkill }>> {
    this.access.require('skill.read');
    return this.memberSkillService.listAssoc('right', skillId, opts) as Promise<
      Array<{ entity: Member; link: MemberSkill }>
    >;
  }

  async membersSetPrimary(
    skillId: string,
    memberId: string,
    tx?: DrizzleTx,
  ): Promise<void> {
    this.access.require('skill.update');
    return this.memberSkillService.setPrimary(memberId, skillId, tx);
  }
}
