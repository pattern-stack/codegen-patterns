
import { examplePick } from '@shared/openapi';
import { TicketOutputSchema } from './dto/ticket-output.dto';

/**
 * How `ticket` looks when something refers to it (ADR-048 §3): the id. ticket.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const TicketReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const TicketReferenceSchema = TicketOutputSchema.pick({ id: true }).meta({
  example: examplePick(TicketOutputSchema, ['id']),
});
