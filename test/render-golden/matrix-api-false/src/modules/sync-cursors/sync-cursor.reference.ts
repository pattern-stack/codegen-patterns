
import { examplePick } from '@shared/openapi';
import { SyncCursorOutputSchema } from './dto/sync-cursor-output.dto';

/**
 * How `sync_cursor` looks when something refers to it (ADR-048 §3): the id. sync_cursor.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const SyncCursorReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const SyncCursorReferenceSchema = SyncCursorOutputSchema.pick({ id: true }).meta({
  example: examplePick(SyncCursorOutputSchema, ['id']),
});
