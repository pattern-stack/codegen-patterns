
import { examplePick } from '@shared/openapi';
import { UserOutputSchema } from './dto/user-output.dto';

/**
 * How `user` looks when something refers to it (ADR-048 §3): the id. user.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const UserReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const UserReferenceSchema = UserOutputSchema.pick({ id: true }).meta({
  example: examplePick(UserOutputSchema, ['id']),
});
