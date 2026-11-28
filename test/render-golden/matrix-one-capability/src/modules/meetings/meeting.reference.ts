
import { examplePick } from '@shared/openapi';
import { MeetingOutputSchema } from './dto/meeting-output.dto';

/**
 * How `meeting` looks when something refers to it (ADR-048 §3): the id. meeting.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const MeetingReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const MeetingReferenceSchema = MeetingOutputSchema.pick({ id: true }).meta({
  example: examplePick(MeetingOutputSchema, ['id']),
});
