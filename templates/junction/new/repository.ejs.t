---
to: "<%= outputPaths.repository %>"
force: true
---
<%- typeof generatedBanner !== 'undefined' ? generatedBanner : '' %>
<% if (!patternStackWiring) { -%>
import { Injectable, Inject } from '@nestjs/common';
<% } -%>
import { and, eq } from 'drizzle-orm';
<% if (!patternStackWiring) { -%>
import { DRIZZLE } from '<%= drizzleTokenImport %>';
<% } -%>
import type { DrizzleClient, DrizzleTx } from '<%= drizzleTypeImport %>';
import { JunctionIntegrationRepository } from '<%= junctionIntegrationRepositoryImport %>';
import type { JunctionIntegrationConfig } from '<%= junctionIntegrationRepositoryImport %>';
// The generated relation graph: `Relations` binds the repository's third type
// parameter (REL-2, #587), and `SCOPES` carries the scope of both its ends (LINK-1).
import { SCOPES, type Relations } from '<%= relationsImport %>';
<%_ if (references) { _%>
// The keys of the payload a write may name only for a row its writer can read (REF-2).
import { <%= references %> } from '<%= relationsImport %>';
<%_ } _%>
<%_ integrationParentImports.forEach((imp) => { _%>
import { <%= imp.table %> } from '<%= imp.importPath %>';
<%_ }); _%>
import { <%= tableVarName %>, type <%= classNames.entity %> } from './<%= entityFileStem %>.entity';

/**
 * Canonical fields a integrated <%= name %> junction write carries (#374). BOTH
 * parent FKs are named by their vendor external ids and resolved STRICTLY in
 * the tx (a missing parent throws → the orchestrator records a failed item and
 * continues). `userId` is run context (no column on the junction).
 */
export interface <%= classNames.entity %>IntegrationWrite {
<%_ integrationWriteFields.forEach((f) => { _%>
  readonly <%= f.name %>: <%- f.tsType %>;
<%_ }); _%>
}

/**
 * Canonical-projected view of a <%= name %> junction row, keyed for the integration
 * differ (#374). `id` is the COMPOSITE externalId (the junction has no
 * surrogate id); the FKs are the LOCAL resolved uuids.
 */
export interface <%= classNames.entity %>IntegrationProjection {
<%_ integrationProjectionFields.forEach((f) => { _%>
  readonly <%= f.name %>: <%- f.tsType %>;
<%_ }); _%>
}

<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.repository %> extends JunctionIntegrationRepository<
  <%= classNames.entity %>,
  typeof <%= tableVarName %>,
  Relations,
  <%= classNames.entity %>IntegrationWrite,
  <%= classNames.entity %>IntegrationProjection
> {
  readonly table = <%= tableVarName %>;

  // Junctions track temporal validity via started_at / ended_at, NOT via
  // deleted_at. is_primary flips replace soft-delete semantics (Q5 resolution).
  protected override readonly behaviors = {
    timestamps: <%= timestamps %>,
    softDelete: false,
    userTracking: false,
    // A junction table has no tenant column: a link is in scope exactly when both
    // the rows it joins are, and `ends` is how (LINK-1).
    tenantScoped: false as const,
    ends: SCOPES.<%= tableVarName %>.ends,
<%_ if (references) { _%>
    references: <%= references %>,
<%_ } _%>
  };

  // Inbound-integration write surface (#374). Both endpoints resolve strictly against
  // the live parent tables; role-bearing junctions conflict on (left,right,role).
  protected readonly integrationConfig: JunctionIntegrationConfig = {
    left: { column: '<%= junctionIntegrationConfig.leftColumn %>', refTable: <%= junctionIntegrationConfig.leftRefTable %> },
    right: { column: '<%= junctionIntegrationConfig.rightColumn %>', refTable: <%= junctionIntegrationConfig.rightRefTable %> },
    roleColumn: <%- junctionIntegrationConfig.roleColumn ? `'${junctionIntegrationConfig.roleColumn}'` : 'null' %>,
  };

  constructor(<% if (!patternStackWiring) { %>@Inject(DRIZZLE) <% } %>db: DrizzleClient<Relations>) {
    super(db);
<%_ if (hasFeed) { _%>
    // This link is a live feed, which reads the manifest's scope alone: an override of `scopeAndOn` throws.
    this.claimFeedScope();
<%_ } _%>
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Pairing-aware finders — hardcoded in v1 (Q2 resolution: no declarative
  // queries block on junctions; every junction needs exactly these two methods).
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Fetch all junction rows where <%= leftColumn %> matches.
   *
   * Pagination shape: { cursor?, limit? } — canonical per cgp-62 r4.
   * FIXME: align with codegen-patterns#358 pagination shape if it diverges.
   */
  async findBy<%= leftEntityPascal %>Id(
    <%= leftColumnCamel %>: string,
    opts?: { cursor?: string; limit?: number },
  ): Promise<<%= classNames.entity %>[]> {
    const rows = await this.baseQuery(eq(this.table.<%= leftColumnCamel %>, <%= leftColumnCamel %>))
      .limit(opts?.limit ?? 100);
    return rows as <%= classNames.entity %>[];
  }

  /**
   * Fetch all junction rows where <%= rightColumn %> matches.
   *
   * Pagination shape: { cursor?, limit? } — canonical per cgp-62 r4.
   * FIXME: align with codegen-patterns#358 pagination shape if it diverges.
   */
  async findBy<%= rightEntityPascal %>Id(
    <%= rightColumnCamel %>: string,
    opts?: { cursor?: string; limit?: number },
  ): Promise<<%= classNames.entity %>[]> {
    const rows = await this.baseQuery(eq(this.table.<%= rightColumnCamel %>, <%= rightColumnCamel %>))
      .limit(opts?.limit ?? 100);
    return rows as <%= classNames.entity %>[];
  }

  /**
   * Delete every row linking this <%= leftColumn %> and <%= rightColumn %> (every role, when the junction has one).
   * A junction's key is the pair, not an `id`, so `delete(id)` can't address its rows. Returns the rows it deleted; none when the pair isn't linked.
   */
  async deleteLink(<%= leftColumnCamel %>: string, <%= rightColumnCamel %>: string, tx?: DrizzleTx): Promise<<%= classNames.entity %>[]> {
    this.assertTenantWritable('delete');
    const rows = await this.retried(tx, () =>
      this.runner(tx)
        .delete(this.table)
        .where(this.scopeAnd(and(eq(this.table.<%= leftColumnCamel %>, <%= leftColumnCamel %>), eq(this.table.<%= rightColumnCamel %>, <%= rightColumnCamel %>))!))
        .returning(),
    );
    return rows as <%= classNames.entity %>[];
  }

  /**
   * Update every row linking this <%= leftColumn %> and <%= rightColumn %>, with the same timestamps `update` stamps.
   * Returns the updated rows; none when the pair isn't linked. Moving the link to a row the caller can't read is refused.
   */
  async updateLink(
    <%= leftColumnCamel %>: string,
    <%= rightColumnCamel %>: string,
    input: globalThis.Partial<<%= classNames.entity %>>,
    tx?: DrizzleTx,
  ): Promise<<%= classNames.entity %>[]> {
    this.assertTenantWritable('update');
    // An end or a key passes when every row this update matches has it, and is then left as each has it.
    const matched = this.scopeAnd(and(eq(this.table.<%= leftColumnCamel %>, <%= leftColumnCamel %>), eq(this.table.<%= rightColumnCamel %>, <%= rightColumnCamel %>))!);
    const kept = await this.assertFollowedReadable(input as globalThis.Record<string, unknown>, tx, { current: matched });
    const data = this.deriveColumns(
      { ...this.guardScopeOnUpdate(this.withTimestamps(input as globalThis.Record<string, unknown>, 'update')), ...kept },
      'update',
    );
    const rows = await this.retried(tx, () =>
      this.runner(tx)
        .update(this.table)
        .set(data)
        .where(matched)
        .returning(),
    );
    return rows as <%= classNames.entity %>[];
  }

  // Inherited from JunctionIntegrationRepository (+ BaseRepository):
  //   findById, findByIds, list, count, exists, create, update, delete
  //   integrationUpsertOne, findByExternalIdProjected, softDeleteByExternalId
}
