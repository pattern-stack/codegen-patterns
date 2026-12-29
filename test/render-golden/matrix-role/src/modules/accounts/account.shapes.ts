
import { z } from 'zod';
import { AccountOutputSchema } from './dto/account-output.dto';
import { AccountReference } from './account.reference';
import type { AccountColumns, AccountInclude, AccountNoInclude, AccountResult } from './account.repository';

/**
 * How `account` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, AccountShapes.detailed)`: one statement, every hop scoped.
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
export const AccountShapes = {
  reference: AccountReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `account` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type AccountReadOptions = {
  readonly with?: AccountInclude;
  readonly columns?: AccountColumns;
};

/** The row a read with options `R` resolves to. */
export type AccountResultOfRead<R extends AccountReadOptions> = AccountResult<
  R extends { readonly with: infer W extends AccountInclude } ? W : AccountNoInclude,
  R extends { readonly columns: infer C extends AccountColumns } ? C : undefined
>;

export type AccountRef = AccountResultOfRead<typeof AccountShapes.reference>;
export type AccountSummary = AccountResultOfRead<typeof AccountShapes.summary>;
export type AccountDetailed = AccountResultOfRead<typeof AccountShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const AccountSummarySchema = AccountOutputSchema;
export const AccountDetailedSchema = AccountOutputSchema;
export type AccountSummaryDto = z.infer<typeof AccountSummarySchema>;
export type AccountDetailedDto = z.infer<typeof AccountDetailedSchema>;
