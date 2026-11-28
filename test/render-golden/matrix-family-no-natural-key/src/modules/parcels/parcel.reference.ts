
import { examplePick } from '@shared/openapi';
import { ParcelOutputSchema } from './dto/parcel-output.dto';

/**
 * How `parcel` looks when something refers to it (ADR-048 §3): the id. parcel.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const ParcelReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const ParcelReferenceSchema = ParcelOutputSchema.pick({ id: true }).meta({
  example: examplePick(ParcelOutputSchema, ['id']),
});
