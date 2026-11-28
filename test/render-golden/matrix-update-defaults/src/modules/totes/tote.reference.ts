
import { examplePick } from '@shared/openapi';
import { ToteOutputSchema } from './dto/tote-output.dto';

/**
 * How `tote` looks when something refers to it (ADR-048 §3): the id. tote.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const ToteReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const ToteReferenceSchema = ToteOutputSchema.pick({ id: true }).meta({
  example: examplePick(ToteOutputSchema, ['id']),
});
