
import { z } from 'zod';
import { exampleOf } from '@shared/openapi';
import { SyncCursorOutputSchema } from './dto/sync-cursor-output.dto';
import { SyncCursorReference } from './sync-cursor.reference';
import { AccountReference, AccountReferenceSchema } from '../accounts/account.reference';
import type { SyncCursorColumns, SyncCursorInclude, SyncCursorNoInclude, SyncCursorResult } from './sync-cursor.repository';

/**
 * How `sync_cursor` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, SyncCursorShapes.detailed)`: one statement, every hop scoped.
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
export const SyncCursorShapes = {
  reference: SyncCursorReference,
  summary: { with: { account: AccountReference } },
  detailed: { with: { account: AccountReference } },
  http: {
    summary: { with: { account: AccountReference } },
    detailed: { with: { account: AccountReference } },
  },
} as const;

/** Any read option a `sync_cursor` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type SyncCursorReadOptions = {
  readonly with?: SyncCursorInclude;
  readonly columns?: SyncCursorColumns;
};

/** The row a read with options `R` resolves to. */
export type SyncCursorResultOfRead<R extends SyncCursorReadOptions> = SyncCursorResult<
  R extends { readonly with: infer W extends SyncCursorInclude } ? W : SyncCursorNoInclude,
  R extends { readonly columns: infer C extends SyncCursorColumns } ? C : undefined
>;

export type SyncCursorRef = SyncCursorResultOfRead<typeof SyncCursorShapes.reference>;
export type SyncCursorSummary = SyncCursorResultOfRead<typeof SyncCursorShapes.summary>;
export type SyncCursorDetailed = SyncCursorResultOfRead<typeof SyncCursorShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const SyncCursorSummarySchema = SyncCursorOutputSchema.extend({ account: AccountReferenceSchema }).meta({ example: { ...exampleOf(SyncCursorOutputSchema), account: exampleOf(AccountReferenceSchema) } });
export const SyncCursorDetailedSchema = SyncCursorOutputSchema.extend({ account: AccountReferenceSchema }).meta({ example: { ...exampleOf(SyncCursorOutputSchema), account: exampleOf(AccountReferenceSchema) } });
export type SyncCursorSummaryDto = z.infer<typeof SyncCursorSummarySchema>;
export type SyncCursorDetailedDto = z.infer<typeof SyncCursorDetailedSchema>;
