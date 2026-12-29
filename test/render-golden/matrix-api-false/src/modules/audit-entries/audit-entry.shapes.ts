
import { z } from 'zod';
import { AuditEntryOutputSchema } from './dto/audit-entry-output.dto';
import { AuditEntryReference } from './audit-entry.reference';
import type { AuditEntryColumns, AuditEntryInclude, AuditEntryNoInclude, AuditEntryResult } from './audit-entry.repository';

/**
 * How `audit_entry` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, AuditEntryShapes.detailed)`: one statement, every hop scoped.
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
export const AuditEntryShapes = {
  reference: AuditEntryReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `audit_entry` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type AuditEntryReadOptions = {
  readonly with?: AuditEntryInclude;
  readonly columns?: AuditEntryColumns;
};

/** The row a read with options `R` resolves to. */
export type AuditEntryResultOfRead<R extends AuditEntryReadOptions> = AuditEntryResult<
  R extends { readonly with: infer W extends AuditEntryInclude } ? W : AuditEntryNoInclude,
  R extends { readonly columns: infer C extends AuditEntryColumns } ? C : undefined
>;

export type AuditEntryRef = AuditEntryResultOfRead<typeof AuditEntryShapes.reference>;
export type AuditEntrySummary = AuditEntryResultOfRead<typeof AuditEntryShapes.summary>;
export type AuditEntryDetailed = AuditEntryResultOfRead<typeof AuditEntryShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const AuditEntrySummarySchema = AuditEntryOutputSchema;
export const AuditEntryDetailedSchema = AuditEntryOutputSchema;
export type AuditEntrySummaryDto = z.infer<typeof AuditEntrySummarySchema>;
export type AuditEntryDetailedDto = z.infer<typeof AuditEntryDetailedSchema>;
