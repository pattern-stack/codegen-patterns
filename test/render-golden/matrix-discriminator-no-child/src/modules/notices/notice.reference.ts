
import { examplePick } from '@shared/openapi';
import { NoticeOutputSchema } from './dto/notice-output.dto';

/**
 * How `notice` looks when something refers to it (ADR-048 §3): the id. notice.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const NoticeReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const NoticeReferenceSchema = NoticeOutputSchema.pick({ id: true }).meta({
  example: examplePick(NoticeOutputSchema, ['id']),
});
