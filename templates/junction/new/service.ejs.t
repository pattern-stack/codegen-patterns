---
to: "<%= outputPaths.service %>"
force: true
---
<%- typeof generatedBanner !== 'undefined' ? generatedBanner : '' %>
<% if (!patternStackWiring) { -%>
import { Injectable, Inject, Optional } from '@nestjs/common';
<% } -%>
import type { Access as RuntimeAccess } from '<%= accessImport %>';
import { WithAnalytics } from '<%= withAnalyticsImport %>';
<% if (!patternStackWiring) { -%>
import { EVENT_BUS } from '<%= drizzleTokenImport %>';
<% } -%>
import { BaseService<% if (patternStackWiring) { %>, type ServiceEventBus<% } %> } from '<%= baseServiceImport %>';
import type { DrizzleTx } from '<%= drizzleTypeImport %>';
import type { Permission as AppPermission } from '<%= permissionsImport %>';
import { <%= classNames.repository %> } from './<%= entityFileStem %>.repository';
import type { <%= classNames.entity %> } from './<%= entityFileStem %>.entity';
import { <%= leftRepositoryClass %> } from '<%= leftRepoImportFromJunction %>';
import type { <%= leftEntityPascal %> } from '<%= leftEntityImportFromJunction %>';
import { <%= rightRepositoryClass %> } from '<%= rightRepoImportFromJunction %>';
import type { <%= rightEntityPascal %> } from '<%= rightEntityImportFromJunction %>';

/**
 * Pick of the link-side mutable fields that callers may supply when
 * attaching. Subset of `<%= classNames.entity %>` minus the two FK columns
 * (those come from the method args).
 */
export type <%= entityNamePascal %>LinkInput = globalThis.Partial<
  globalThis.Pick<<%= classNames.entity %>,
    <%- linkInputKeys %>
  >
><% if (linkInputRequiredKeys) { %> & globalThis.Pick<<%= classNames.entity %>, <%- linkInputRequiredKeys %>><% } %>;

<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.service %> extends WithAnalytics(
  BaseService<<%= classNames.repository %>, <%= classNames.entity %>>,
) {
  protected override readonly entityName = '<%= name %>';
  protected override readonly entityLabel = '<%= classNames.entity %>';
  /** Over this app's own permissions: one it doesn't have is a compile error. */
  declare protected readonly access: RuntimeAccess<AppPermission>;
<% if (!patternStackWiring) { -%>

  /** Injected by NestJS when EventsModule is registered. */
  @Optional() @Inject(EVENT_BUS)
  protected override eventBus: any = undefined;
<% } -%>

  constructor(
    protected override readonly repository: <%= classNames.repository %>,
    private readonly <%= leftEntityCamel %>Repo: <%= leftRepositoryClass %>,
    private readonly <%= rightEntityCamel %>Repo: <%= rightRepositoryClass %>,
<% if (patternStackWiring) { -%>
    protected override readonly eventBus: ServiceEventBus | null,
<% } -%>
  ) {
    super(repository);
  }

  /**
   * A link has no permission of its own. Each method here asks for what the same operation asks through a <%= leftEntity %> or
   * through a <%= rightEntity %>, either of the two: reading a link for the one's read, changing one for its update (ACCESS-2c-2).
   */
  protected override requireRead(): void {
<%- linkAccess.askRead.map((line) => `    ${line}\n`).join('') -%>
  }

  /** A link has no `id`: its events are known by the pair. */
  protected override eventEntityId(row: <%= classNames.entity %>): string {
    return `${row.<%= leftColumnCamel %>}:${row.<%= rightColumnCamel %>}`;
  }

  // Pairing-aware pass-throughs — mirror the repo's two finders so use-cases
  // and #60's fan-out methods both delegate through the service layer, keeping
  // analytics/events instrumentation uniform.

  /**
   * Fetch all junction rows for a given <%= leftColumn %>.
   */
  async findBy<%= leftEntityPascal %>Id(
    <%= leftColumnCamel %>: string,
    opts?: { cursor?: string; limit?: number },
  ): Promise<<%= classNames.entity %>[]> {
    this.requireRead();
    return this.repository.findBy<%= leftEntityPascal %>Id(<%= leftColumnCamel %>, opts);
  }

  /**
   * Fetch all junction rows for a given <%= rightColumn %>.
   */
  async findBy<%= rightEntityPascal %>Id(
    <%= rightColumnCamel %>: string,
    opts?: { cursor?: string; limit?: number },
  ): Promise<<%= classNames.entity %>[]> {
    this.requireRead();
    return this.repository.findBy<%= rightEntityPascal %>Id(<%= rightColumnCamel %>, opts);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // CGP-60 — canonical fan-out methods
  // Mirrored, paginated, composed `{ entity, link }` shape. Always emitted
  // on the junction service; parent-side `attach<Right>` / `addTo<Left>` /
  // etc. inject templates delegate here. `list` is implemented with two
  // single-table queries (no Drizzle `with:`).
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Create a junction row linking a <%= leftEntity %> and a <%= rightEntity %>.
   * Returns the persisted row.
   *
   * **Idempotency:** NOT idempotent at the service layer in v1. A duplicate
   * pair raises the DB-level composite-PK unique-constraint error from the
   * underlying repository's `create`. Callers requiring idempotency should
   * either check existence via `findBy<%= leftEntityPascal %>Id` + filter,
   * or wrap the call in try/catch on the unique-violation error. A future
   * leaf may add a transactional check-then-create here if a consumer
   * surfaces the need (track as a follow-up if so).
   */
  async attach(
    <%= leftEntityCamel %>Id: string,
    <%= rightEntityCamel %>Id: string,
    link<%= linkInputRequiredKeys ? '' : '?' %>: <%= entityNamePascal %>LinkInput,
    tx?: DrizzleTx,
  ): Promise<<%= classNames.entity %>> {
<%- linkAccess.ask('junction_attach').map((line) => `    ${line}\n`).join('') -%>
    return this.createRow(
      {
        <%= leftColumnCamel %>: <%= leftEntityCamel %>Id,
        <%= rightColumnCamel %>: <%= rightEntityCamel %>Id,
        ...(link ?? {}),
      } as unknown as globalThis.Partial<<%= classNames.entity %>>,
      tx,
    );
  }

  /**
   * Remove the link between `<%= leftEntityCamel %>Id` and `<%= rightEntityCamel %>Id`:
   * every row of the pair (every role, when the junction has one). No-op if the
   * pair isn't linked. Addressed by the pair, since a junction table has no `id`
   * column. One 'deleted' event for the pair, in the same transaction.
   */
  async detach(
    <%= leftEntityCamel %>Id: string,
    <%= rightEntityCamel %>Id: string,
    tx?: DrizzleTx,
  ): Promise<void> {
<%- linkAccess.ask('junction_detach').map((line) => `    ${line}\n`).join('') -%>
    await this.writing(tx, async (handle) => {
      const [removed] = await this.repository.deleteLink(<%= leftEntityCamel %>Id, <%= rightEntityCamel %>Id, handle);
      if (removed) await this.recordWrite('deleted', removed, undefined, handle);
    }, undefined, { again: true });
  }

  /**
   * List the targets associated with one side of the junction, composed as
   * `{ entity, link }`. Implementation: one repo call for the links, one
   * `findByIds` call for the targets — no SQL JOIN. The first returns only links
   * whose two ends the caller can read, so `limit` counts readable links; a
   * target gone by the second call takes its link with it. Cursor pagination by
   * right-entity `id` (matches CGP-358 has_many shape; time-ordered cursor
   * is deferred per spec Open Q3).
   */
  async listAssoc(
    side: 'left' | 'right',
    anchorId: string,
    opts?: { cursor?: string; limit?: number },
  ): Promise<Array<{ entity: <%= leftEntityPascal %> | <%= rightEntityPascal %>; link: <%= classNames.entity %> }>> {
    this.requireRead();
    if (side === 'left') {
      const links = await this.repository.findBy<%= leftEntityPascal %>Id(anchorId, opts);
      const targetIds = links.map((l) => l.<%= rightColumnCamel %>);
      const targets = await this.<%= rightEntityCamel %>Repo.findByIds(targetIds);
      const byId = new globalThis.Map(targets.map((t) => [(t as any).id, t]));
      return links.flatMap((link) => {
        const entity = byId.get(link.<%= rightColumnCamel %>);
        return entity ? [{ entity, link }] : [];
      });
    } else {
      const links = await this.repository.findBy<%= rightEntityPascal %>Id(anchorId, opts);
      const targetIds = links.map((l) => l.<%= leftColumnCamel %>);
      const targets = await this.<%= leftEntityCamel %>Repo.findByIds(targetIds);
      const byId = new globalThis.Map(targets.map((t) => [(t as any).id, t]));
      return links.flatMap((link) => {
        const entity = byId.get(link.<%= leftColumnCamel %>);
        return entity ? [{ entity, link }] : [];
      });
    }
  }
<%_ if (isPrimary) { _%>

  /**
   * Mark the (`<%= leftEntityCamel %>Id`, `<%= rightEntityCamel %>Id`) link
   * as `is_primary: true`: every row of the pair (every role, when the junction
   * has one), since being primary is the pair's. Demoting other rows on the same
   * side is the caller's concern in v1; future leaves may add transactional demotion.
   */
  async setPrimary(
    <%= leftEntityCamel %>Id: string,
    <%= rightEntityCamel %>Id: string,
    tx?: DrizzleTx,
  ): Promise<void> {
<%- linkAccess.ask('junction_set_primary').map((line) => `    ${line}\n`).join('') -%>
    await this.writing(tx, async (handle) => {
      const rows = await this.repository.updateLink(
        <%= leftEntityCamel %>Id,
        <%= rightEntityCamel %>Id,
        { isPrimary: true } as unknown as globalThis.Partial<<%= classNames.entity %>>,
        handle,
      );
      for (const row of rows) await this.recordWrite('updated', row, undefined, handle);
    }, undefined, { again: true });
  }
<%_ } _%>

  // Inherited from BaseService:
  //   findById, findByIds, list, count, exists
}
