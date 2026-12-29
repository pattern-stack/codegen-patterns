
import { z } from 'zod';
import { CrateOutputSchema } from './dto/crate-output.dto';
import { CrateReference } from './crate.reference';
import type { CrateColumns, CrateInclude, CrateNoInclude, CrateResult } from './crate.repository';

/**
 * How `crate` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, CrateShapes.detailed)`: one statement, every hop scoped.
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
export const CrateShapes = {
  reference: CrateReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `crate` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type CrateReadOptions = {
  readonly with?: CrateInclude;
  readonly columns?: CrateColumns;
};

/** The row a read with options `R` resolves to. */
export type CrateResultOfRead<R extends CrateReadOptions> = CrateResult<
  R extends { readonly with: infer W extends CrateInclude } ? W : CrateNoInclude,
  R extends { readonly columns: infer C extends CrateColumns } ? C : undefined
>;

export type CrateRef = CrateResultOfRead<typeof CrateShapes.reference>;
export type CrateSummary = CrateResultOfRead<typeof CrateShapes.summary>;
export type CrateDetailed = CrateResultOfRead<typeof CrateShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const CrateSummarySchema = CrateOutputSchema;
export const CrateDetailedSchema = CrateOutputSchema;
export type CrateSummaryDto = z.infer<typeof CrateSummarySchema>;
export type CrateDetailedDto = z.infer<typeof CrateDetailedSchema>;
