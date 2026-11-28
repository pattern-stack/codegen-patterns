
import { examplePick } from '@shared/openapi';
import { SeaFreightOutputSchema } from './dto/sea-freight-output.dto';

/**
 * How `sea_freight` looks when something refers to it (ADR-048 §3): the id. sea_freight.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const SeaFreightReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const SeaFreightReferenceSchema = SeaFreightOutputSchema.pick({ id: true }).meta({
  example: examplePick(SeaFreightOutputSchema, ['id']),
});
