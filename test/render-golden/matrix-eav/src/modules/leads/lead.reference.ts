
import { examplePick } from '@shared/openapi';
import { LeadOutputSchema } from './dto/lead-output.dto';

/**
 * How `lead` looks when something refers to it (ADR-048 §3): the id. lead.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const LeadReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const LeadReferenceSchema = LeadOutputSchema.pick({ id: true }).meta({
  example: examplePick(LeadOutputSchema, ['id']),
});
