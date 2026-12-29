
import { z } from 'zod';
import { WorkspaceOutputSchema } from './dto/workspace-output.dto';
import { WorkspaceReference } from './workspace.reference';
import type { WorkspaceColumns, WorkspaceInclude, WorkspaceNoInclude, WorkspaceResult } from './workspace.repository';

/**
 * How `workspace` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, WorkspaceShapes.detailed)`: one statement, every hop scoped.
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
export const WorkspaceShapes = {
  reference: WorkspaceReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `workspace` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type WorkspaceReadOptions = {
  readonly with?: WorkspaceInclude;
  readonly columns?: WorkspaceColumns;
};

/** The row a read with options `R` resolves to. */
export type WorkspaceResultOfRead<R extends WorkspaceReadOptions> = WorkspaceResult<
  R extends { readonly with: infer W extends WorkspaceInclude } ? W : WorkspaceNoInclude,
  R extends { readonly columns: infer C extends WorkspaceColumns } ? C : undefined
>;

export type WorkspaceRef = WorkspaceResultOfRead<typeof WorkspaceShapes.reference>;
export type WorkspaceSummary = WorkspaceResultOfRead<typeof WorkspaceShapes.summary>;
export type WorkspaceDetailed = WorkspaceResultOfRead<typeof WorkspaceShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const WorkspaceSummarySchema = WorkspaceOutputSchema;
export const WorkspaceDetailedSchema = WorkspaceOutputSchema;
export type WorkspaceSummaryDto = z.infer<typeof WorkspaceSummarySchema>;
export type WorkspaceDetailedDto = z.infer<typeof WorkspaceDetailedSchema>;
