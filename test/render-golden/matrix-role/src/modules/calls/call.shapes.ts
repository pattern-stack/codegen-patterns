
import { z } from 'zod';
import { exampleOf } from '@shared/openapi';
import { CallOutputSchema } from './dto/call-output.dto';
import { CallReference } from './call.reference';
import { AccountReference, AccountReferenceSchema } from '../accounts/account.reference';
import { ContactReference, ContactReferenceSchema } from '../contacts/contact.reference';
import type { CallColumns, CallInclude, CallNoInclude, CallResult } from './call.repository';

/**
 * How `call` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, CallShapes.detailed)`: one statement, every hop scoped.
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
export const CallShapes = {
  reference: CallReference,
  summary: { with: { account: AccountReference, caller: ContactReference, regarding: AccountReference } },
  detailed: { with: { account: AccountReference, caller: ContactReference, regarding: AccountReference } },
  http: {
    summary: { with: { account: AccountReference, caller: ContactReference, regarding: AccountReference } },
    detailed: { with: { account: AccountReference, caller: ContactReference, regarding: AccountReference } },
  },
} as const;

/** Any read option a `call` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type CallReadOptions = {
  readonly with?: CallInclude;
  readonly columns?: CallColumns;
};

/** The row a read with options `R` resolves to. */
export type CallResultOfRead<R extends CallReadOptions> = CallResult<
  R extends { readonly with: infer W extends CallInclude } ? W : CallNoInclude,
  R extends { readonly columns: infer C extends CallColumns } ? C : undefined
>;

export type CallRef = CallResultOfRead<typeof CallShapes.reference>;
export type CallSummary = CallResultOfRead<typeof CallShapes.summary>;
export type CallDetailed = CallResultOfRead<typeof CallShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const CallSummarySchema = CallOutputSchema.extend({ account: AccountReferenceSchema, caller: ContactReferenceSchema.nullable(), regarding: AccountReferenceSchema }).meta({ example: { ...exampleOf(CallOutputSchema), account: exampleOf(AccountReferenceSchema), caller: exampleOf(ContactReferenceSchema), regarding: exampleOf(AccountReferenceSchema) } });
export const CallDetailedSchema = CallOutputSchema.extend({ account: AccountReferenceSchema, caller: ContactReferenceSchema.nullable(), regarding: AccountReferenceSchema }).meta({ example: { ...exampleOf(CallOutputSchema), account: exampleOf(AccountReferenceSchema), caller: exampleOf(ContactReferenceSchema), regarding: exampleOf(AccountReferenceSchema) } });
export type CallSummaryDto = z.infer<typeof CallSummarySchema>;
export type CallDetailedDto = z.infer<typeof CallDetailedSchema>;
