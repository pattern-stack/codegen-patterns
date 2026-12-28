
import { z } from 'zod';
import { exampleOf } from '@shared/openapi';
import { TaskOutputSchema } from './dto/task-output.dto';
import { TaskReference } from './task.reference';
import { ProjectReference, ProjectReferenceSchema } from '../projects/project.reference';
import type { TaskColumns, TaskInclude, TaskNoInclude, TaskResult } from './task.repository';

/**
 * How `task` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, TaskShapes.detailed)`: one statement, every hop scoped.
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
export const TaskShapes = {
  reference: TaskReference,
  summary: { with: { project: ProjectReference } },
  detailed: { with: { project: ProjectReference } },
  http: {
    summary: { with: { project: ProjectReference } },
    detailed: { with: { project: ProjectReference } },
  },
} as const;

/** Any read option a `task` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type TaskReadOptions = {
  readonly with?: TaskInclude;
  readonly columns?: TaskColumns;
};

/** The row a read with options `R` resolves to. */
export type TaskResultOfRead<R extends TaskReadOptions> = TaskResult<
  R extends { readonly with: infer W extends TaskInclude } ? W : TaskNoInclude,
  R extends { readonly columns: infer C extends TaskColumns } ? C : undefined
>;

export type TaskRef = TaskResultOfRead<typeof TaskShapes.reference>;
export type TaskSummary = TaskResultOfRead<typeof TaskShapes.summary>;
export type TaskDetailed = TaskResultOfRead<typeof TaskShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const TaskSummarySchema = TaskOutputSchema.extend({ project: ProjectReferenceSchema }).meta({ example: { ...exampleOf(TaskOutputSchema), project: exampleOf(ProjectReferenceSchema) } });
export const TaskDetailedSchema = TaskOutputSchema.extend({ project: ProjectReferenceSchema }).meta({ example: { ...exampleOf(TaskOutputSchema), project: exampleOf(ProjectReferenceSchema) } });
export type TaskSummaryDto = z.infer<typeof TaskSummarySchema>;
export type TaskDetailedDto = z.infer<typeof TaskDetailedSchema>;
