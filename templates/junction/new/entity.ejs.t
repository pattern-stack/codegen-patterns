---
to: "<%= outputPaths.entity %>"
force: true
---
<%- typeof generatedBanner !== 'undefined' ? generatedBanner : '' %>
import {
<%_ drizzleImports.forEach(i => { _%>
  <%= i %>,
<%_ }) _%>
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { <%- drizzleOrmImports.map(i => i + ', ').join('') %>type InferSelectModel } from 'drizzle-orm';
import { <%= leftTable %> } from '<%= leftEntityImportFromJunction %>';
<%_ if (leftEntity !== rightEntity) { _%>
import { <%= rightTable %> } from '<%= rightEntityImportFromJunction %>';
<%_ } _%>
<%_ payloadFkImports.forEach(imp => { _%>
import { <%= imp.relatedTable %> } from '<%= imp.importPath %>';
<%_ }) _%>

// ============================================================================
// Table
// ============================================================================

export const <%= tableVarName %> = pgTable(
  '<%= tableName %>',
  {
    // FK columns — composite primary key (no surrogate id: Q4 resolution)
    <%= leftColumnCamel %>: uuid('<%= leftColumn %>').notNull()<%- leftReference %>,
    <%= rightColumnCamel %>: uuid('<%= rightColumn %>').notNull()<%- rightReference %>,
<%_ if (hasRole) { _%>

    // The role (per-pairing; declared in junction YAML's fields.role.choices).
    // NOT NULL because role is part of the junction's identity (composite PK
    // below): the same pair with two different roles is two distinct rows.
    role: <%- roleChain %>.notNull(),
<%_ } _%>
<%_ if (isPrimary) { _%>

    // BaseJunctionFields — is_primary (`is_primary: false` opts out)
    isPrimary: boolean('is_primary').notNull().default(false),
<%_ } _%>
<%_ if (temporal) { _%>

    // Temporal window (temporal: true, default)
    startedAt: <%- timestampColumn('started_at', generatedTimeWithTimezone) %>,
    endedAt: <%- timestampColumn('ended_at', generatedTimeWithTimezone) %>,
<%_ } _%>
<%_ if (sourced) { _%>

    // Provenance (sourced: true, default)
    sourcedFrom: text('sourced_from'),
    confidence: numeric('confidence', { precision: 5, scale: 4 }),
    matchedAt: <%- timestampColumn('matched_at', generatedTimeWithTimezone) %>,
<%_ } _%>
<%_ if (hasCustomFields) { _%>

    // Custom fields
<%_ processedCustomFields.forEach(field => { _%>
    <%= field.camelName %>: <%- field.drizzleChain %>,
<%_ }) _%>
<%_ } _%>
<%_ if (timestamps) { _%>

    // Timestamps
    createdAt: <%- timestampColumn('created_at', generatedTimeWithTimezone) %>.notNull().defaultNow(),
    updatedAt: <%- timestampColumn('updated_at', generatedTimeWithTimezone) %>.notNull().defaultNow(),
<%_ } _%>
  },
  (<%= tableCallbackParam %>) => [
<%_ if (hasRole) { _%>
    // Composite primary key on the two FK columns PLUS role (Q4 resolution: no
    // surrogate id). Role is part of the junction's identity — the same pair
    // with two different roles is two distinct rows (e.g. a contact who is both
    // `champion` and `decision_maker` on one opportunity). This is the
    // ON CONFLICT target for integrationUpsert on role-bearing junctions.
    primaryKey({ columns: [<%= tableCallbackParam %>.<%= leftColumnCamel %>, <%= tableCallbackParam %>.<%= rightColumnCamel %>, <%= tableCallbackParam %>.role] }),
<%_ } else { _%>
    // Composite primary key on the two FK columns (Q4 resolution: no surrogate id)
    primaryKey({ columns: [<%= tableCallbackParam %>.<%= leftColumnCamel %>, <%= tableCallbackParam %>.<%= rightColumnCamel %>] }),
<%_ } _%>
<%_ payloadIndexes.forEach(ix => { _%>
    <%- ix.expr %>,
<%_ }) _%>
<%_ choiceChecks.forEach(c => { _%>
    <%- c.expr %>,
<%_ }) _%>
  ],
);

export type <%= classNames.entity %> = InferSelectModel<typeof <%= tableVarName %>>;
export type <%= classNames.entity %>Insert = typeof <%= tableVarName %>.$inferInsert;
