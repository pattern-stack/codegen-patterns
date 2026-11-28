
import { examplePick } from '@shared/openapi';
import { ProjectOutputSchema } from './dto/project-output.dto';

/**
 * How `project` looks when something refers to it (ADR-048 §3): the id. project.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const ProjectReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const ProjectReferenceSchema = ProjectOutputSchema.pick({ id: true }).meta({
  example: examplePick(ProjectOutputSchema, ['id']),
});
