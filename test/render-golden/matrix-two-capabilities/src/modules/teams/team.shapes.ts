
import { z } from 'zod';
import { exampleOf } from '@shared/openapi';
import { TeamOutputSchema } from './dto/team-output.dto';
import { TeamReference } from './team.reference';
import { ContactReference, ContactReferenceSchema } from '../contacts/contact.reference';
import type { TeamColumns, TeamInclude, TeamNoInclude, TeamResult } from './team.repository';

/**
 * How `team` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, TeamShapes.detailed)`: one statement, every hop scoped.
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
export const TeamShapes = {
  reference: TeamReference,
  summary: { with: { lead: ContactReference } },
  detailed: { with: { lead: ContactReference } },
  http: {
    summary: { with: { lead: ContactReference } },
    detailed: { with: { lead: ContactReference } },
  },
} as const;

/** Any read option a `team` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type TeamReadOptions = {
  readonly with?: TeamInclude;
  readonly columns?: TeamColumns;
};

/** The row a read with options `R` resolves to. */
export type TeamResultOfRead<R extends TeamReadOptions> = TeamResult<
  R extends { readonly with: infer W extends TeamInclude } ? W : TeamNoInclude,
  R extends { readonly columns: infer C extends TeamColumns } ? C : undefined
>;

export type TeamRef = TeamResultOfRead<typeof TeamShapes.reference>;
export type TeamSummary = TeamResultOfRead<typeof TeamShapes.summary>;
export type TeamDetailed = TeamResultOfRead<typeof TeamShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const TeamSummarySchema = TeamOutputSchema.extend({ lead: ContactReferenceSchema }).meta({ example: { ...exampleOf(TeamOutputSchema), lead: exampleOf(ContactReferenceSchema) } });
export const TeamDetailedSchema = TeamOutputSchema.extend({ lead: ContactReferenceSchema }).meta({ example: { ...exampleOf(TeamOutputSchema), lead: exampleOf(ContactReferenceSchema) } });
export type TeamSummaryDto = z.infer<typeof TeamSummarySchema>;
export type TeamDetailedDto = z.infer<typeof TeamDetailedSchema>;
