---
to: "<%= outputPaths.shapes %>"
skip_if: "<%= !outputPaths.shapes %>"
force: true
---
<%- generatedBanner %>
<%_ /* SHAPES-1 (ADR-048 §3): the entity's shapes as repository read options. Imports other entities' reference leaves and its parts' shapes files only, so there is no import cycle (references import nothing; parts have none, P3). */ _%>
import { z } from 'zod';
<%_ const _exampleHelpers = [...(shapes.usesExampleOf ? ['exampleOf'] : []), ...(shapes.summaryHasColumns ? ['examplePick'] : [])]; _%>
<%_ if (_exampleHelpers.length > 0) { _%>
import { <%= _exampleHelpers.join(', ') %> } from '<%= openApiImport %>';
<%_ } _%>
import { <%= classNames.outputSchema %> } from './dto/<%= outputDtoStem %>.dto';
<%_ shapes.imports.forEach((imp) => { _%>
import { <%= imp.names.join(', ') %> } from '<%= imp.from %>';
<%_ }) _%>
<%_ if (customFieldStore) { _%>
import type { FieldsRead as RuntimeFieldsRead, ReadsCustomFields as RuntimeReadsCustomFields } from '<%= customFieldsImport %>';
<%_ } _%>
import type { <%= classNames.entity %>Columns, <%= classNames.entity %>Include, <%= classNames.entity %>NoInclude, <%= classNames.entity %>Result } from './<%= entityFileStem %>.repository';

/**
 * How `<%= entityName %>` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, <%= shapes.shapesConst %>.detailed)`: one statement, every hop scoped.
 *
 *  - `reference`: how it looks when something refers to it.
 *  - `summary`: a list row<% if (shapes.summaryOrigin) { %> (`<%= shapes.summaryOrigin %>`)<% } else { %> (none declared: every column)<% } %>, with each entity it refers to as its reference.
 *  - `detailed`: every column, each referred entity as its reference, and the parts in full.
<%_ if (shapes.internal.asPart !== null) { _%>
 *  - `asPart`: `detailed` without the edge back to its owner, which is what the owner nests.
<%_ } _%>
 *  - `http`: the same for the HTTP defaults, without<% if (shapes.hidesColumns) { %> the columns the output schema leaves out and<% } %> any hop to an
 *    entity with no way in (`api: false`), but for a person's reference (`seen_through`).
 *
 * A repository read with no options is still the plain row; the service's `get` and `page` default to `http.detailed`
 * and `http.summary` (HTTP-1).
 */
export const <%= shapes.shapesConst %> = {
  reference: <%= shapes.referenceConst %>,
  summary: <%- shapes.internal.summary %>,
  detailed: <%- shapes.internal.detailed %>,
<%_ if (shapes.internal.asPart !== null) { _%>
  asPart: <%- shapes.internal.asPart %>,
<%_ } _%>
  http: {
    summary: <%- shapes.http.summary %>,
    detailed: <%- shapes.http.detailed %>,
<%_ if (shapes.http.asPart !== null) { _%>
    asPart: <%- shapes.http.asPart %>,
<%_ } _%>
  },
} as const;

/** Any read option a `<%= entityName %>` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type <%= classNames.entity %>ReadOptions = {
<%_ if (serviceAccess.readApart !== '') { _%>
  /** Never what asks for a read of its own beside a <%= entityName %>'s: that is read through its own service (ACCESS-2c-2). */
<%_ } _%>
  readonly with?: <%= classNames.entity %>Include<%- serviceAccess.readApart %>;
  readonly columns?: <%= classNames.entity %>Columns;
<%_ if (customFieldStore) { _%>
  /** `<%= customFieldStore.extrasConst %>`: the custom fields, as `fields`. */
  readonly extras?: RuntimeReadsCustomFields;
<%_ } _%>
};

/** The row a read with options `R` resolves to. */
export type <%= classNames.entity %>ResultOfRead<R extends <%= classNames.entity %>ReadOptions> = <%= classNames.entity %>Result<
  R extends { readonly with: infer W extends <%= classNames.entity %>Include } ? W : <%= classNames.entity %>NoInclude,
  R extends { readonly columns: infer C extends <%= classNames.entity %>Columns } ? C : undefined
><% if (customFieldStore) { %> &
  RuntimeFieldsRead<R extends { readonly extras: infer X } ? X : undefined><% } %>;

export type <%= classNames.entity %>Ref = <%= classNames.entity %>ResultOfRead<typeof <%= shapes.shapesConst %>.reference>;
export type <%= classNames.entity %>Summary = <%= classNames.entity %>ResultOfRead<typeof <%= shapes.shapesConst %>.summary>;
export type <%= classNames.entity %>Detailed = <%= classNames.entity %>ResultOfRead<typeof <%= shapes.shapesConst %>.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
<%_ [['summary', shapes.summarySchema], ['detailed', shapes.detailedSchema], ['asPart', shapes.asPartSchema]].forEach(([k, name]) => { _%>
<%_ const sch = shapes.schemas[k]; if (sch === null) return; _%>
<%_ if (sch.example === null) { _%>
export const <%= name %> = <%= sch.expr %>;
<%_ } else { _%>
export const <%= name %> = <%- sch.expr %>.meta({ example: <%- sch.example %><%- descriptionMeta %> });
<%_ } _%>
<%_ }) _%>
export type <%= shapes.summaryDto %> = z.infer<typeof <%= shapes.summarySchema %>>;
export type <%= shapes.detailedDto %> = z.infer<typeof <%= shapes.detailedSchema %>>;
