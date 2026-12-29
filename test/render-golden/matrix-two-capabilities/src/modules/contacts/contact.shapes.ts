
import { z } from 'zod';
import { ContactOutputSchema } from './dto/contact-output.dto';
import { ContactReference } from './contact.reference';
import type { ContactColumns, ContactInclude, ContactNoInclude, ContactResult } from './contact.repository';

/**
 * How `contact` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, ContactShapes.detailed)`: one statement, every hop scoped.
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
export const ContactShapes = {
  reference: ContactReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `contact` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type ContactReadOptions = {
  readonly with?: ContactInclude;
  readonly columns?: ContactColumns;
};

/** The row a read with options `R` resolves to. */
export type ContactResultOfRead<R extends ContactReadOptions> = ContactResult<
  R extends { readonly with: infer W extends ContactInclude } ? W : ContactNoInclude,
  R extends { readonly columns: infer C extends ContactColumns } ? C : undefined
>;

export type ContactRef = ContactResultOfRead<typeof ContactShapes.reference>;
export type ContactSummary = ContactResultOfRead<typeof ContactShapes.summary>;
export type ContactDetailed = ContactResultOfRead<typeof ContactShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const ContactSummarySchema = ContactOutputSchema;
export const ContactDetailedSchema = ContactOutputSchema;
export type ContactSummaryDto = z.infer<typeof ContactSummarySchema>;
export type ContactDetailedDto = z.infer<typeof ContactDetailedSchema>;
