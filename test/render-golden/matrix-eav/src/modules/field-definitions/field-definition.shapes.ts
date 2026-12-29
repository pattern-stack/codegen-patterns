
import { z } from 'zod';
import { FieldDefinitionOutputSchema } from './dto/field-definition-output.dto';
import { FieldDefinitionReference } from './field-definition.reference';
import type { FieldDefinitionColumns, FieldDefinitionInclude, FieldDefinitionNoInclude, FieldDefinitionResult } from './field-definition.repository';

/**
 * How `field_definition` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, FieldDefinitionShapes.detailed)`: one statement, every hop scoped.
 *
 *  - `reference`: how it looks when something refers to it.
 *  - `summary`: a list row (none declared: every column), with each entity it refers to as its reference.
 *  - `detailed`: every column, each referred entity as its reference, and the parts in full.
 *  - `http`: the same for the HTTP defaults, without any hop to an
 *    entity with no way in (`api: false`), but for a person's reference (`seen_through`).
 *
 * A repository read with no options is still the plain row; the service's `get` and `page` default to `http.detailed`
 * and `http.summary` (HTTP-1).
 */
export const FieldDefinitionShapes = {
  reference: FieldDefinitionReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `field_definition` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type FieldDefinitionReadOptions = {
  readonly with?: FieldDefinitionInclude;
  readonly columns?: FieldDefinitionColumns;
};

/** The row a read with options `R` resolves to. */
export type FieldDefinitionResultOfRead<R extends FieldDefinitionReadOptions> = FieldDefinitionResult<
  R extends { readonly with: infer W extends FieldDefinitionInclude } ? W : FieldDefinitionNoInclude,
  R extends { readonly columns: infer C extends FieldDefinitionColumns } ? C : undefined
>;

export type FieldDefinitionRef = FieldDefinitionResultOfRead<typeof FieldDefinitionShapes.reference>;
export type FieldDefinitionSummary = FieldDefinitionResultOfRead<typeof FieldDefinitionShapes.summary>;
export type FieldDefinitionDetailed = FieldDefinitionResultOfRead<typeof FieldDefinitionShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const FieldDefinitionSummarySchema = FieldDefinitionOutputSchema;
export const FieldDefinitionDetailedSchema = FieldDefinitionOutputSchema;
export type FieldDefinitionSummaryDto = z.infer<typeof FieldDefinitionSummarySchema>;
export type FieldDefinitionDetailedDto = z.infer<typeof FieldDefinitionDetailedSchema>;
