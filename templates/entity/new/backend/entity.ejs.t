---
to: "<%= outputPaths.entity %>"
force: true
---
<%- generatedBanner %>
import {
<%_ drizzleImports.forEach(i => { _%>
  <%= i %>,
<%_ }) _%>
<%_ if (hasFk) { _%>
  type AnyPgColumn,
<%_ } _%>
<%_ if (hasCompositeFk) { _%>
  type PgTableExtraConfigValue,
<%_ } _%>
} from 'drizzle-orm/pg-core';
import { <%- drizzleOrmImports.map(i => i + ', ').join('') %>type InferSelectModel } from 'drizzle-orm';
<%_ belongsToTableImports.forEach(imp => { _%>
import { <%- [imp.relatedTable, ...(imp.extraNames || [])].join(', ') %> } from '<%= imp.importPath %>';
<%_ }) _%>
<%_ /* #354: field-level foreign_key target table imports */ _%>
<%_ fieldFkImports.forEach(imp => { _%>
import { <%= imp.relatedTable %> } from '<%= imp.importPath %>';
<%_ }) _%>
<%_ inheritanceImports.forEach(imp => { _%>
import { <%- imp.names.join(', ') %> } from '<%= imp.importPath %>';
<%_ }) _%>
<%_ if (enumFields.length > 0) { _%>
<%_ /* The pgEnum declarations live in a leaf module that imports only pg-core, so another entity can import an enum without an import cycle. Re-exported: the schema barrel and drizzle-kit read this file. */ _%>
import { <%- enumFields.map(ef => ef.enumName).join(', ') %> } from '<%= enumsImportSpecifier %>';

export { <%- enumFields.map(ef => ef.enumName).join(', ') %> };
<%_ } _%>

export const <%= entityNamePlural %> = pgTable(
  '<%= entityTableName %>',
  {
<%_ if (isInheritanceChild) { _%>
    id: uuid('id').primaryKey(), // the base row supplies it: a primary key that is also a foreign key
<%_ inheritedKeyColumns.forEach(c => { _%>
    <%- c.line %>,
<%_ }) _%>
<%_ } else { _%>
    id: uuid('id').primaryKey().defaultRandom(),
<%_ } _%>
<%_ belongsTo.forEach(rel => { _%>
<%_ /* PART-2: a part's key is not warned on: the part follows its owner's soft delete on every read (`ownerScope`). */ _%>
<%_ if (hasSoftDelete && !rel.owns) { _%>
    // WARNING: on_delete: '<%= rel.onDeleteYaml %>' is a no-op when this entity uses soft_delete.
    // The service's delete issues UPDATE … SET deleted_at = now(), not DELETE, so Postgres
    // cascade rules never fire for a soft-deleted parent. This FK constraint only applies on
    // hard-delete (e.g. admin purge). See ADR-021: docs/adrs/ADR-021-on-delete-semantics.md
<%_ } _%>
<%_ if (!rel.hasOwnReference) { _%>
    <%= rel.camelField %>: uuid('<%= rel.field %>')<%= rel.nullable ? '' : '.notNull()' %>,
<%_ } else { _%>
    <%= rel.camelField %>: uuid('<%= rel.field %>')<%= rel.nullable ? '' : '.notNull()' %><%- belongsToReference(rel.field) %>,
<%_ } _%>
<%_ }) _%>
<%_ matchDerivedColumns.forEach(c => { _%>
    // match: derived from the target column; never client input, filled by the insert (RFC-0006 §2.4)
    <%- c.line %>,
<%_ }) _%>
<%_ processedFields.forEach(field => { _%>
    <%= field.camelName %>: <%- field.drizzleChain %>,
<%_ }) _%>
<%_ if (versionColumnFields.length > 0) { _%>
    // version_of: the version's number and times are set by its operations only (freeze, goLive, publish, withdraw,
    // retire); label is a person's own name for it, and can always be written
<%_ versionColumnFields.forEach(field => { _%>
    <%= field.camelName %>: <%- field.drizzleChain %>,
<%_ }) _%>
<%_ } _%>
<%_ if (hasExternalIdTracking) { _%>
    // external_id_tracking behavior
    externalId: varchar('external_id'),
    provider: varchar('provider'),
    providerMetadata: jsonb('provider_metadata'),
<%_ } _%>
<%_ if (tenantColumnEmitted) { _%>
<%_ if (tenantColumnNullable) { _%>
    // tenant_scoped: { nullable: true } (ADR-042): some rows belong to no tenant.
<%_ } else { _%>
    // tenant_scoped (ADR-042): every row belongs to a tenant.
<%_ } _%>
    // No .references() — the tenants table is host-owned, and codegen emits a DB-level FK only for tables it
    // generates (#636).
    <%= tenantColumnProp %>: uuid('<%= tenantColumnName %>')<%= tenantColumnNullable ? '' : '.notNull()' %>,
<%_ } _%>
<%_ if (hasTimestamps) { _%>
    createdAt: <%- timestampColumn('created_at', timestampsWithTimezone) %>.notNull().defaultNow(),
    updatedAt: <%- timestampColumn('updated_at', timestampsWithTimezone) %>.notNull().defaultNow(),
<%_ } _%>
<%_ if (hasSoftDelete) { _%>
    deletedAt: <%- timestampColumn('deleted_at', softDeleteWithTimezone) %>,
<%_ } _%>
  },
<%_ /* #355/#356/#511/#784: pgTable extra-config — indexes + unique constraints (uniqueIndex / unique().nullsNotDistinct(), one or two per rule: IDENT-1), the external_id identity last */ _%>
<%_ if (tableConstraints.length > 0) { _%>
  (<%= tableCallbackParam %>)<%= hasCompositeFk ? ': PgTableExtraConfigValue[]' : '' %> => [
<%_ tableConstraints.forEach(c => { _%>
<%_ if (c.comment) { _%>
    // <%- c.comment %>
<%_ } _%>
    <%- c.expr %>,
<%_ }) _%>
  ],
<%_ } _%>
);

export type <%= classNames.entity %> = InferSelectModel<typeof <%= entityNamePlural %>>;
export type <%= classNames.entity %>Insert = typeof <%= entityNamePlural %>.$inferInsert;
