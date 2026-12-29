
import { z } from 'zod';
import { exampleOf } from '@shared/openapi';
import { CategoryOutputSchema } from './dto/category-output.dto';
import { CategoryReference, CategoryReferenceSchema } from './category.reference';
import type { CategoryColumns, CategoryInclude, CategoryNoInclude, CategoryResult } from './category.repository';

/**
 * How `category` looks when read (ADR-048 §3). Each is a repository read option, `{ columns, with }`, so a read
 * is `repository.findById(id, CategoryShapes.detailed)`: one statement, every hop scoped.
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
export const CategoryShapes = {
  reference: CategoryReference,
  summary: { with: { parent: CategoryReference } },
  detailed: { with: { parent: CategoryReference } },
  http: {
    summary: { with: { parent: CategoryReference } },
    detailed: { with: { parent: CategoryReference } },
  },
} as const;

/** Any read option a `category` read takes (READ-1 §2): the shapes above, or the caller's own. */
export type CategoryReadOptions = {
  readonly with?: CategoryInclude;
  readonly columns?: CategoryColumns;
};

/** The row a read with options `R` resolves to. */
export type CategoryResultOfRead<R extends CategoryReadOptions> = CategoryResult<
  R extends { readonly with: infer W extends CategoryInclude } ? W : CategoryNoInclude,
  R extends { readonly columns: infer C extends CategoryColumns } ? C : undefined
>;

export type CategoryRef = CategoryResultOfRead<typeof CategoryShapes.reference>;
export type CategorySummary = CategoryResultOfRead<typeof CategoryShapes.summary>;
export type CategoryDetailed = CategoryResultOfRead<typeof CategoryShapes.detailed>;

// The HTTP bodies (OpenAPI components): the `http` shapes, as Zod.
export const CategorySummarySchema = CategoryOutputSchema.extend({ parent: CategoryReferenceSchema }).meta({ example: { ...exampleOf(CategoryOutputSchema), parent: exampleOf(CategoryReferenceSchema) } });
export const CategoryDetailedSchema = CategoryOutputSchema.extend({ parent: CategoryReferenceSchema }).meta({ example: { ...exampleOf(CategoryOutputSchema), parent: exampleOf(CategoryReferenceSchema) } });
export type CategorySummaryDto = z.infer<typeof CategorySummarySchema>;
export type CategoryDetailedDto = z.infer<typeof CategoryDetailedSchema>;
