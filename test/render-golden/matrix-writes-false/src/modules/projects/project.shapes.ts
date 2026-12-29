
import { z } from 'zod';
import { exampleOf } from '@shared/openapi';
import { ProjectOutputSchema } from './dto/project-output.dto';
import { ProjectReference } from './project.reference';
import { AccountReference, AccountReferenceSchema } from '../accounts/account.reference';
import type { ProjectColumns, ProjectInclude, ProjectNoInclude, ProjectResult } from './project.repository';

/**
 * How `project` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, ProjectShapes.detailed)`: one statement, every hop scoped.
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
export const ProjectShapes = {
  reference: ProjectReference,
  summary: { with: { account: AccountReference } },
  detailed: { with: { account: AccountReference } },
  http: {
    summary: { with: { account: AccountReference } },
    detailed: { with: { account: AccountReference } },
  },
} as const;

/** Any read option a `project` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type ProjectReadOptions = {
  readonly with?: ProjectInclude;
  readonly columns?: ProjectColumns;
};

/** The row a read with options `R` resolves to. */
export type ProjectResultOfRead<R extends ProjectReadOptions> = ProjectResult<
  R extends { readonly with: infer W extends ProjectInclude } ? W : ProjectNoInclude,
  R extends { readonly columns: infer C extends ProjectColumns } ? C : undefined
>;

export type ProjectRef = ProjectResultOfRead<typeof ProjectShapes.reference>;
export type ProjectSummary = ProjectResultOfRead<typeof ProjectShapes.summary>;
export type ProjectDetailed = ProjectResultOfRead<typeof ProjectShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const ProjectSummarySchema = ProjectOutputSchema.extend({ account: AccountReferenceSchema }).meta({ example: { ...exampleOf(ProjectOutputSchema), account: exampleOf(AccountReferenceSchema) } });
export const ProjectDetailedSchema = ProjectOutputSchema.extend({ account: AccountReferenceSchema }).meta({ example: { ...exampleOf(ProjectOutputSchema), account: exampleOf(AccountReferenceSchema) } });
export type ProjectSummaryDto = z.infer<typeof ProjectSummarySchema>;
export type ProjectDetailedDto = z.infer<typeof ProjectDetailedSchema>;
