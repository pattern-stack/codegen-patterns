
import { z } from 'zod';
import { SeaFreightOutputSchema } from './dto/sea-freight-output.dto';
import { SeaFreightReference } from './sea-freight.reference';
import type { SeaFreightColumns, SeaFreightInclude, SeaFreightNoInclude, SeaFreightResult } from './sea-freight.repository';

/**
 * How `sea_freight` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, SeaFreightShapes.detailed)`: one statement, every hop scoped.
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
export const SeaFreightShapes = {
  reference: SeaFreightReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `sea_freight` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type SeaFreightReadOptions = {
  readonly with?: SeaFreightInclude;
  readonly columns?: SeaFreightColumns;
};

/** The row a read with options `R` resolves to. */
export type SeaFreightResultOfRead<R extends SeaFreightReadOptions> = SeaFreightResult<
  R extends { readonly with: infer W extends SeaFreightInclude } ? W : SeaFreightNoInclude,
  R extends { readonly columns: infer C extends SeaFreightColumns } ? C : undefined
>;

export type SeaFreightRef = SeaFreightResultOfRead<typeof SeaFreightShapes.reference>;
export type SeaFreightSummary = SeaFreightResultOfRead<typeof SeaFreightShapes.summary>;
export type SeaFreightDetailed = SeaFreightResultOfRead<typeof SeaFreightShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const SeaFreightSummarySchema = SeaFreightOutputSchema;
export const SeaFreightDetailedSchema = SeaFreightOutputSchema;
export type SeaFreightSummaryDto = z.infer<typeof SeaFreightSummarySchema>;
export type SeaFreightDetailedDto = z.infer<typeof SeaFreightDetailedSchema>;
