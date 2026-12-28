
import { z } from 'zod';
import { FieldValueOutputSchema } from './dto/field-value-output.dto';
import { FieldValueReference } from './field-value.reference';
import type { FieldValueColumns, FieldValueInclude, FieldValueNoInclude, FieldValueResult } from './field-value.repository';

/**
 * How `field_value` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, FieldValueShapes.detailed)`: one statement, every hop scoped.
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
export const FieldValueShapes = {
  reference: FieldValueReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `field_value` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type FieldValueReadOptions = {
  readonly with?: FieldValueInclude;
  readonly columns?: FieldValueColumns;
};

/** The row a read with options `R` resolves to. */
export type FieldValueResultOfRead<R extends FieldValueReadOptions> = FieldValueResult<
  R extends { readonly with: infer W extends FieldValueInclude } ? W : FieldValueNoInclude,
  R extends { readonly columns: infer C extends FieldValueColumns } ? C : undefined
>;

export type FieldValueRef = FieldValueResultOfRead<typeof FieldValueShapes.reference>;
export type FieldValueSummary = FieldValueResultOfRead<typeof FieldValueShapes.summary>;
export type FieldValueDetailed = FieldValueResultOfRead<typeof FieldValueShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const FieldValueSummarySchema = FieldValueOutputSchema;
export const FieldValueDetailedSchema = FieldValueOutputSchema;
export type FieldValueSummaryDto = z.infer<typeof FieldValueSummarySchema>;
export type FieldValueDetailedDto = z.infer<typeof FieldValueDetailedSchema>;
