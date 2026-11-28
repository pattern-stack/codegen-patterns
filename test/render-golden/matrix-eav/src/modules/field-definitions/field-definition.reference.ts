
import { examplePick } from '@shared/openapi';
import { FieldDefinitionOutputSchema } from './dto/field-definition-output.dto';

/**
 * How `field_definition` looks when something refers to it (ADR-048 §3): the id. field_definition.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const FieldDefinitionReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const FieldDefinitionReferenceSchema = FieldDefinitionOutputSchema.pick({ id: true }).meta({
  example: examplePick(FieldDefinitionOutputSchema, ['id']),
});
