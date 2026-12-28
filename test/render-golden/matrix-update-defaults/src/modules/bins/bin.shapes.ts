
import { z } from 'zod';
import { BinOutputSchema } from './dto/bin-output.dto';
import { BinReference } from './bin.reference';
import type { BinColumns, BinInclude, BinNoInclude, BinResult } from './bin.repository';

/**
 * How `bin` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, BinShapes.detailed)`: one statement, every hop scoped.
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
export const BinShapes = {
  reference: BinReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `bin` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type BinReadOptions = {
  readonly with?: BinInclude;
  readonly columns?: BinColumns;
};

/** The row a read with options `R` resolves to. */
export type BinResultOfRead<R extends BinReadOptions> = BinResult<
  R extends { readonly with: infer W extends BinInclude } ? W : BinNoInclude,
  R extends { readonly columns: infer C extends BinColumns } ? C : undefined
>;

export type BinRef = BinResultOfRead<typeof BinShapes.reference>;
export type BinSummary = BinResultOfRead<typeof BinShapes.summary>;
export type BinDetailed = BinResultOfRead<typeof BinShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const BinSummarySchema = BinOutputSchema;
export const BinDetailedSchema = BinOutputSchema;
export type BinSummaryDto = z.infer<typeof BinSummarySchema>;
export type BinDetailedDto = z.infer<typeof BinDetailedSchema>;
