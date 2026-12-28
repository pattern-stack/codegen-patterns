
import { z } from 'zod';
import { ShelfOutputSchema } from './dto/shelf-output.dto';
import { ShelfReference } from './shelf.reference';
import type { ShelfColumns, ShelfInclude, ShelfNoInclude, ShelfResult } from './shelf.repository';

/**
 * How `shelf` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, ShelfShapes.detailed)`: one statement, every hop scoped.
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
export const ShelfShapes = {
  reference: ShelfReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `shelf` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type ShelfReadOptions = {
  readonly with?: ShelfInclude;
  readonly columns?: ShelfColumns;
};

/** The row a read with options `R` resolves to. */
export type ShelfResultOfRead<R extends ShelfReadOptions> = ShelfResult<
  R extends { readonly with: infer W extends ShelfInclude } ? W : ShelfNoInclude,
  R extends { readonly columns: infer C extends ShelfColumns } ? C : undefined
>;

export type ShelfRef = ShelfResultOfRead<typeof ShelfShapes.reference>;
export type ShelfSummary = ShelfResultOfRead<typeof ShelfShapes.summary>;
export type ShelfDetailed = ShelfResultOfRead<typeof ShelfShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const ShelfSummarySchema = ShelfOutputSchema;
export const ShelfDetailedSchema = ShelfOutputSchema;
export type ShelfSummaryDto = z.infer<typeof ShelfSummarySchema>;
export type ShelfDetailedDto = z.infer<typeof ShelfDetailedSchema>;
