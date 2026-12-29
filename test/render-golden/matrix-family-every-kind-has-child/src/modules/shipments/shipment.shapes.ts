
import { z } from 'zod';
import { ShipmentOutputSchema } from './dto/shipment-output.dto';
import { ShipmentReference } from './shipment.reference';
import type { ShipmentColumns, ShipmentInclude, ShipmentNoInclude, ShipmentResult } from './shipment.repository';

/**
 * How `shipment` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, ShipmentShapes.detailed)`: one statement, every hop scoped.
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
export const ShipmentShapes = {
  reference: ShipmentReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `shipment` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type ShipmentReadOptions = {
  readonly with?: ShipmentInclude;
  readonly columns?: ShipmentColumns;
};

/** The row a read with options `R` resolves to. */
export type ShipmentResultOfRead<R extends ShipmentReadOptions> = ShipmentResult<
  R extends { readonly with: infer W extends ShipmentInclude } ? W : ShipmentNoInclude,
  R extends { readonly columns: infer C extends ShipmentColumns } ? C : undefined
>;

export type ShipmentRef = ShipmentResultOfRead<typeof ShipmentShapes.reference>;
export type ShipmentSummary = ShipmentResultOfRead<typeof ShipmentShapes.summary>;
export type ShipmentDetailed = ShipmentResultOfRead<typeof ShipmentShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const ShipmentSummarySchema = ShipmentOutputSchema;
export const ShipmentDetailedSchema = ShipmentOutputSchema;
export type ShipmentSummaryDto = z.infer<typeof ShipmentSummarySchema>;
export type ShipmentDetailedDto = z.infer<typeof ShipmentDetailedSchema>;
