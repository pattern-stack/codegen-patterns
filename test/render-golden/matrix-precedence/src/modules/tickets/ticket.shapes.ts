
import { z } from 'zod';
import { exampleOf } from '@shared/openapi';
import { TicketOutputSchema } from './dto/ticket-output.dto';
import { TicketReference } from './ticket.reference';
import { AccountReference, AccountReferenceSchema } from '../accounts/account.reference';
import { UserReference, UserReferenceSchema } from '../users/user.reference';
import type { TicketColumns, TicketInclude, TicketNoInclude, TicketResult } from './ticket.repository';

/**
 * How `ticket` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, TicketShapes.detailed)`: one statement, every hop scoped.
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
export const TicketShapes = {
  reference: TicketReference,
  summary: { with: { account: AccountReference, assignee: UserReference } },
  detailed: { with: { account: AccountReference, assignee: UserReference } },
  http: {
    summary: { with: { account: AccountReference, assignee: UserReference } },
    detailed: { with: { account: AccountReference, assignee: UserReference } },
  },
} as const;

/** Any read option a `ticket` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type TicketReadOptions = {
  readonly with?: TicketInclude;
  readonly columns?: TicketColumns;
};

/** The row a read with options `R` resolves to. */
export type TicketResultOfRead<R extends TicketReadOptions> = TicketResult<
  R extends { readonly with: infer W extends TicketInclude } ? W : TicketNoInclude,
  R extends { readonly columns: infer C extends TicketColumns } ? C : undefined
>;

export type TicketRef = TicketResultOfRead<typeof TicketShapes.reference>;
export type TicketSummary = TicketResultOfRead<typeof TicketShapes.summary>;
export type TicketDetailed = TicketResultOfRead<typeof TicketShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const TicketSummarySchema = TicketOutputSchema.extend({ account: AccountReferenceSchema, assignee: UserReferenceSchema }).meta({ example: { ...exampleOf(TicketOutputSchema), account: exampleOf(AccountReferenceSchema), assignee: exampleOf(UserReferenceSchema) } });
export const TicketDetailedSchema = TicketOutputSchema.extend({ account: AccountReferenceSchema, assignee: UserReferenceSchema }).meta({ example: { ...exampleOf(TicketOutputSchema), account: exampleOf(AccountReferenceSchema), assignee: exampleOf(UserReferenceSchema) } });
export type TicketSummaryDto = z.infer<typeof TicketSummarySchema>;
export type TicketDetailedDto = z.infer<typeof TicketDetailedSchema>;
