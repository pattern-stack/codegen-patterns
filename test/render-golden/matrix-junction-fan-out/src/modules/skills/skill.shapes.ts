
import { z } from 'zod';
import { SkillOutputSchema } from './dto/skill-output.dto';
import { SkillReference } from './skill.reference';
import type { SkillColumns, SkillInclude, SkillNoInclude, SkillResult } from './skill.repository';

/**
 * How `skill` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, SkillShapes.detailed)`: one statement, every hop scoped.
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
export const SkillShapes = {
  reference: SkillReference,
  summary: {},
  detailed: {},
  http: {
    summary: {},
    detailed: {},
  },
} as const;

/** Any read option a `skill` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type SkillReadOptions = {
  readonly with?: SkillInclude;
  readonly columns?: SkillColumns;
};

/** The row a read with options `R` resolves to. */
export type SkillResultOfRead<R extends SkillReadOptions> = SkillResult<
  R extends { readonly with: infer W extends SkillInclude } ? W : SkillNoInclude,
  R extends { readonly columns: infer C extends SkillColumns } ? C : undefined
>;

export type SkillRef = SkillResultOfRead<typeof SkillShapes.reference>;
export type SkillSummary = SkillResultOfRead<typeof SkillShapes.summary>;
export type SkillDetailed = SkillResultOfRead<typeof SkillShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const SkillSummarySchema = SkillOutputSchema;
export const SkillDetailedSchema = SkillOutputSchema;
export type SkillSummaryDto = z.infer<typeof SkillSummarySchema>;
export type SkillDetailedDto = z.infer<typeof SkillDetailedSchema>;
