
import { z } from 'zod';
import { LeadOutputSchema } from './dto/lead-output.dto';
import { LeadReference } from './lead.reference';
import type { LeadColumns, LeadInclude, LeadNoInclude, LeadResult } from './lead.repository';

/**
 * How `lead` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, LeadShapes.detailed)`: one statement, every hop scoped.
 *
 *  - `reference`: how it looks when something refers to it.
 *  - `summary`: a list row (none declared: every column), with each entity it refers to as its reference.
 *  - `detailed`: every column, each referred entity as its reference, and the parts in full.
 *  - `http`: the same for the HTTP defaults, without the columns the output schema leaves out and any hop to an
 *    entity with no way in (`api: false`), but for a person's reference (`seen_through`).
 *
 * A repository read with no options is still the plain row; the service's `get` and `page` default to `http.detailed`
 * and `http.summary` (HTTP-1).
 */
export const LeadShapes = {
  reference: LeadReference,
  summary: {},
  detailed: {},
  http: {
    summary: { columns: { id: true, name: true, userId: true, externalId: true, createdAt: true, updatedAt: true } },
    detailed: { columns: { id: true, name: true, userId: true, externalId: true, createdAt: true, updatedAt: true } },
  },
} as const;

/** Any read option a `lead` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type LeadReadOptions = {
  readonly with?: LeadInclude;
  readonly columns?: LeadColumns;
};

/** The row a read with options `R` resolves to. */
export type LeadResultOfRead<R extends LeadReadOptions> = LeadResult<
  R extends { readonly with: infer W extends LeadInclude } ? W : LeadNoInclude,
  R extends { readonly columns: infer C extends LeadColumns } ? C : undefined
>;

export type LeadRef = LeadResultOfRead<typeof LeadShapes.reference>;
export type LeadSummary = LeadResultOfRead<typeof LeadShapes.summary>;
export type LeadDetailed = LeadResultOfRead<typeof LeadShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const LeadSummarySchema = LeadOutputSchema;
export const LeadDetailedSchema = LeadOutputSchema;
export type LeadSummaryDto = z.infer<typeof LeadSummarySchema>;
export type LeadDetailedDto = z.infer<typeof LeadDetailedSchema>;
