
import { examplePick } from '@shared/openapi';
import { MemberOutputSchema } from './dto/member-output.dto';

/**
 * How `member` looks when something refers to it (ADR-048 §3): the id. member.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const MemberReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const MemberReferenceSchema = MemberOutputSchema.pick({ id: true }).meta({
  example: examplePick(MemberOutputSchema, ['id']),
});
