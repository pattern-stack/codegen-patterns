
import { z } from 'zod';
import { ParcelOutputSchema } from './dto/parcel-output.dto';
import { ParcelReference } from './parcel.reference';
import type { ParcelColumns, ParcelInclude, ParcelNoInclude, ParcelResult } from './parcel.repository';

/**
 * How `parcel` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, ParcelShapes.detailed)`: one statement, every hop scoped.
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
export const ParcelShapes = {
  reference: ParcelReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `parcel` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type ParcelReadOptions = {
  readonly with?: ParcelInclude;
  readonly columns?: ParcelColumns;
};

/** The row a read with options `R` resolves to. */
export type ParcelResultOfRead<R extends ParcelReadOptions> = ParcelResult<
  R extends { readonly with: infer W extends ParcelInclude } ? W : ParcelNoInclude,
  R extends { readonly columns: infer C extends ParcelColumns } ? C : undefined
>;

export type ParcelRef = ParcelResultOfRead<typeof ParcelShapes.reference>;
export type ParcelSummary = ParcelResultOfRead<typeof ParcelShapes.summary>;
export type ParcelDetailed = ParcelResultOfRead<typeof ParcelShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const ParcelSummarySchema = ParcelOutputSchema;
export const ParcelDetailedSchema = ParcelOutputSchema;
export type ParcelSummaryDto = z.infer<typeof ParcelSummarySchema>;
export type ParcelDetailedDto = z.infer<typeof ParcelDetailedSchema>;
