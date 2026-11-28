
import { examplePick } from '@shared/openapi';
import { TeamOutputSchema } from './dto/team-output.dto';

/**
 * How `team` looks when something refers to it (ADR-048 §3): the id. team.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const TeamReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const TeamReferenceSchema = TeamOutputSchema.pick({ id: true }).meta({
  example: examplePick(TeamOutputSchema, ['id']),
});
