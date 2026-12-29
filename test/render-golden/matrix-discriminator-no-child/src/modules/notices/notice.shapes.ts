
import { z } from 'zod';
import { NoticeOutputSchema } from './dto/notice-output.dto';
import { NoticeReference } from './notice.reference';
import type { NoticeColumns, NoticeInclude, NoticeNoInclude, NoticeResult } from './notice.repository';

/**
 * How `notice` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, NoticeShapes.detailed)`: one statement, every hop scoped.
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
export const NoticeShapes = {
  reference: NoticeReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `notice` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type NoticeReadOptions = {
  readonly with?: NoticeInclude;
  readonly columns?: NoticeColumns;
};

/** The row a read with options `R` resolves to. */
export type NoticeResultOfRead<R extends NoticeReadOptions> = NoticeResult<
  R extends { readonly with: infer W extends NoticeInclude } ? W : NoticeNoInclude,
  R extends { readonly columns: infer C extends NoticeColumns } ? C : undefined
>;

export type NoticeRef = NoticeResultOfRead<typeof NoticeShapes.reference>;
export type NoticeSummary = NoticeResultOfRead<typeof NoticeShapes.summary>;
export type NoticeDetailed = NoticeResultOfRead<typeof NoticeShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const NoticeSummarySchema = NoticeOutputSchema;
export const NoticeDetailedSchema = NoticeOutputSchema;
export type NoticeSummaryDto = z.infer<typeof NoticeSummarySchema>;
export type NoticeDetailedDto = z.infer<typeof NoticeDetailedSchema>;
