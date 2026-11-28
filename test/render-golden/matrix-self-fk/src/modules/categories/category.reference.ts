
import { examplePick } from '@shared/openapi';
import { CategoryOutputSchema } from './dto/category-output.dto';

/**
 * How `category` looks when something refers to it (ADR-048 §3): the id. category.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const CategoryReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const CategoryReferenceSchema = CategoryOutputSchema.pick({ id: true }).meta({
  example: examplePick(CategoryOutputSchema, ['id']),
});
