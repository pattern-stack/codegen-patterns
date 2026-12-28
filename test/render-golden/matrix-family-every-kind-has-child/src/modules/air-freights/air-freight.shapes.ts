
import { z } from 'zod';
import { AirFreightOutputSchema } from './dto/air-freight-output.dto';
import { AirFreightReference } from './air-freight.reference';
import type { AirFreightColumns, AirFreightInclude, AirFreightNoInclude, AirFreightResult } from './air-freight.repository';

/**
 * How `air_freight` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, AirFreightShapes.detailed)`: one statement, every hop scoped.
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
export const AirFreightShapes = {
  reference: AirFreightReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `air_freight` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type AirFreightReadOptions = {
  readonly with?: AirFreightInclude;
  readonly columns?: AirFreightColumns;
};

/** The row a read with options `R` resolves to. */
export type AirFreightResultOfRead<R extends AirFreightReadOptions> = AirFreightResult<
  R extends { readonly with: infer W extends AirFreightInclude } ? W : AirFreightNoInclude,
  R extends { readonly columns: infer C extends AirFreightColumns } ? C : undefined
>;

export type AirFreightRef = AirFreightResultOfRead<typeof AirFreightShapes.reference>;
export type AirFreightSummary = AirFreightResultOfRead<typeof AirFreightShapes.summary>;
export type AirFreightDetailed = AirFreightResultOfRead<typeof AirFreightShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const AirFreightSummarySchema = AirFreightOutputSchema;
export const AirFreightDetailedSchema = AirFreightOutputSchema;
export type AirFreightSummaryDto = z.infer<typeof AirFreightSummarySchema>;
export type AirFreightDetailedDto = z.infer<typeof AirFreightDetailedSchema>;
