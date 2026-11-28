
import { examplePick } from '@shared/openapi';
import { ContactOutputSchema } from './dto/contact-output.dto';

/**
 * How `contact` looks when something refers to it (ADR-048 §3): the id. contact.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const ContactReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const ContactReferenceSchema = ContactOutputSchema.pick({ id: true }).meta({
  example: examplePick(ContactOutputSchema, ['id']),
});
