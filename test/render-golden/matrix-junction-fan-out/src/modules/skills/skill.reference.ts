
import { examplePick } from '@shared/openapi';
import { SkillOutputSchema } from './dto/skill-output.dto';

/**
 * How `skill` looks when something refers to it (ADR-048 §3): the id. skill.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const SkillReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const SkillReferenceSchema = SkillOutputSchema.pick({ id: true }).meta({
  example: examplePick(SkillOutputSchema, ['id']),
});
