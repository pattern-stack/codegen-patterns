
import { examplePick } from '@shared/openapi';
import { ShelfOutputSchema } from './dto/shelf-output.dto';

/**
 * How `shelf` looks when something refers to it (ADR-048 §3): the id. shelf.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const ShelfReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const ShelfReferenceSchema = ShelfOutputSchema.pick({ id: true }).meta({
  example: examplePick(ShelfOutputSchema, ['id']),
});
