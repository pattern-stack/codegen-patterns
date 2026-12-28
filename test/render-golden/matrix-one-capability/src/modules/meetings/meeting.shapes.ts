
import { z } from 'zod';
import { exampleOf } from '@shared/openapi';
import { MeetingOutputSchema } from './dto/meeting-output.dto';
import { MeetingReference } from './meeting.reference';
import { ContactReference, ContactReferenceSchema } from '../contacts/contact.reference';
import type { MeetingColumns, MeetingInclude, MeetingNoInclude, MeetingResult } from './meeting.repository';

/**
 * How `meeting` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, MeetingShapes.detailed)`: one statement, every hop scoped.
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
export const MeetingShapes = {
  reference: MeetingReference,
  summary: { with: { host: ContactReference } },
  detailed: { with: { host: ContactReference } },
  http: {
    summary: { with: { host: ContactReference } },
    detailed: { with: { host: ContactReference } },
  },
} as const;

/** Any read option a `meeting` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type MeetingReadOptions = {
  readonly with?: MeetingInclude;
  readonly columns?: MeetingColumns;
};

/** The row a read with options `R` resolves to. */
export type MeetingResultOfRead<R extends MeetingReadOptions> = MeetingResult<
  R extends { readonly with: infer W extends MeetingInclude } ? W : MeetingNoInclude,
  R extends { readonly columns: infer C extends MeetingColumns } ? C : undefined
>;

export type MeetingRef = MeetingResultOfRead<typeof MeetingShapes.reference>;
export type MeetingSummary = MeetingResultOfRead<typeof MeetingShapes.summary>;
export type MeetingDetailed = MeetingResultOfRead<typeof MeetingShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const MeetingSummarySchema = MeetingOutputSchema.extend({ host: ContactReferenceSchema }).meta({ example: { ...exampleOf(MeetingOutputSchema), host: exampleOf(ContactReferenceSchema) } });
export const MeetingDetailedSchema = MeetingOutputSchema.extend({ host: ContactReferenceSchema }).meta({ example: { ...exampleOf(MeetingOutputSchema), host: exampleOf(ContactReferenceSchema) } });
export type MeetingSummaryDto = z.infer<typeof MeetingSummarySchema>;
export type MeetingDetailedDto = z.infer<typeof MeetingDetailedSchema>;
