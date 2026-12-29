
import { z } from 'zod';
import { UserOutputSchema } from './dto/user-output.dto';
import { UserReference } from './user.reference';
import type { UserColumns, UserInclude, UserNoInclude, UserResult } from './user.repository';

/**
 * How `user` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, UserShapes.detailed)`: one statement, every hop scoped.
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
export const UserShapes = {
  reference: UserReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `user` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type UserReadOptions = {
  readonly with?: UserInclude;
  readonly columns?: UserColumns;
};

/** The row a read with options `R` resolves to. */
export type UserResultOfRead<R extends UserReadOptions> = UserResult<
  R extends { readonly with: infer W extends UserInclude } ? W : UserNoInclude,
  R extends { readonly columns: infer C extends UserColumns } ? C : undefined
>;

export type UserRef = UserResultOfRead<typeof UserShapes.reference>;
export type UserSummary = UserResultOfRead<typeof UserShapes.summary>;
export type UserDetailed = UserResultOfRead<typeof UserShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const UserSummarySchema = UserOutputSchema;
export const UserDetailedSchema = UserOutputSchema;
export type UserSummaryDto = z.infer<typeof UserSummarySchema>;
export type UserDetailedDto = z.infer<typeof UserDetailedSchema>;
