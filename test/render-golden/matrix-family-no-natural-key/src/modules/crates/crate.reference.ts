
import { examplePick } from '@shared/openapi';
import { CrateOutputSchema } from './dto/crate-output.dto';

/**
 * How `crate` looks when something refers to it (ADR-048 §3): the id. crate.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const CrateReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const CrateReferenceSchema = CrateOutputSchema.pick({ id: true }).meta({
  example: examplePick(CrateOutputSchema, ['id']),
});
