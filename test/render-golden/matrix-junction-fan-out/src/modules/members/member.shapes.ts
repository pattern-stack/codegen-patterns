
import { z } from 'zod';
import { MemberOutputSchema } from './dto/member-output.dto';
import { MemberReference } from './member.reference';
import type { MemberColumns, MemberInclude, MemberNoInclude, MemberResult } from './member.repository';

/**
 * How `member` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, MemberShapes.detailed)`: one statement, every hop scoped.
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
export const MemberShapes = {
  reference: MemberReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `member` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type MemberReadOptions = {
  readonly with?: MemberInclude;
  readonly columns?: MemberColumns;
};

/** The row a read with options `R` resolves to. */
export type MemberResultOfRead<R extends MemberReadOptions> = MemberResult<
  R extends { readonly with: infer W extends MemberInclude } ? W : MemberNoInclude,
  R extends { readonly columns: infer C extends MemberColumns } ? C : undefined
>;

export type MemberRef = MemberResultOfRead<typeof MemberShapes.reference>;
export type MemberSummary = MemberResultOfRead<typeof MemberShapes.summary>;
export type MemberDetailed = MemberResultOfRead<typeof MemberShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const MemberSummarySchema = MemberOutputSchema;
export const MemberDetailedSchema = MemberOutputSchema;
export type MemberSummaryDto = z.infer<typeof MemberSummarySchema>;
export type MemberDetailedDto = z.infer<typeof MemberDetailedSchema>;
