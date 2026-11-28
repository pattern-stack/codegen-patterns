
import { examplePick } from '@shared/openapi';
import { FieldValueOutputSchema } from './dto/field-value-output.dto';

/**
 * How `field_value` looks when something refers to it (ADR-048 §3): the id. field_value.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const FieldValueReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const FieldValueReferenceSchema = FieldValueOutputSchema.pick({ id: true }).meta({
  example: examplePick(FieldValueOutputSchema, ['id']),
});
