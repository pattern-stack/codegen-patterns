
import { examplePick } from '@shared/openapi';
import { TaskOutputSchema } from './dto/task-output.dto';

/**
 * How `task` looks when something refers to it (ADR-048 §3): the id. task.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const TaskReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const TaskReferenceSchema = TaskOutputSchema.pick({ id: true }).meta({
  example: examplePick(TaskOutputSchema, ['id']),
});
