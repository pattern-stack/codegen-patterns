
import { z } from 'zod';
import { ToteOutputSchema } from './dto/tote-output.dto';
import { ToteReference } from './tote.reference';
import type { ToteColumns, ToteInclude, ToteNoInclude, ToteResult } from './tote.repository';

/**
 * How `tote` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, ToteShapes.detailed)`: one statement, every hop scoped.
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
export const ToteShapes = {
  reference: ToteReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `tote` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type ToteReadOptions = {
  readonly with?: ToteInclude;
  readonly columns?: ToteColumns;
};

/** The row a read with options `R` resolves to. */
export type ToteResultOfRead<R extends ToteReadOptions> = ToteResult<
  R extends { readonly with: infer W extends ToteInclude } ? W : ToteNoInclude,
  R extends { readonly columns: infer C extends ToteColumns } ? C : undefined
>;

export type ToteRef = ToteResultOfRead<typeof ToteShapes.reference>;
export type ToteSummary = ToteResultOfRead<typeof ToteShapes.summary>;
export type ToteDetailed = ToteResultOfRead<typeof ToteShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const ToteSummarySchema = ToteOutputSchema;
export const ToteDetailedSchema = ToteOutputSchema;
export type ToteSummaryDto = z.infer<typeof ToteSummarySchema>;
export type ToteDetailedDto = z.infer<typeof ToteDetailedSchema>;
