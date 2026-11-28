
import { examplePick } from '@shared/openapi';
import { WorkspaceOutputSchema } from './dto/workspace-output.dto';

/**
 * How `workspace` looks when something refers to it (ADR-048 §3): the id. workspace.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const WorkspaceReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const WorkspaceReferenceSchema = WorkspaceOutputSchema.pick({ id: true }).meta({
  example: examplePick(WorkspaceOutputSchema, ['id']),
});
