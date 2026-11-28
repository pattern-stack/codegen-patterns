
import { examplePick } from '@shared/openapi';
import { BinOutputSchema } from './dto/bin-output.dto';

/**
 * How `bin` looks when something refers to it (ADR-048 §3): the id. bin.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const BinReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const BinReferenceSchema = BinOutputSchema.pick({ id: true }).meta({
  example: examplePick(BinOutputSchema, ['id']),
});
