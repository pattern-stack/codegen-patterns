
import { examplePick } from '@shared/openapi';
import { AirFreightOutputSchema } from './dto/air-freight-output.dto';

/**
 * How `air_freight` looks when something refers to it (ADR-048 §3): the id. air_freight.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const AirFreightReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const AirFreightReferenceSchema = AirFreightOutputSchema.pick({ id: true }).meta({
  example: examplePick(AirFreightOutputSchema, ['id']),
});
