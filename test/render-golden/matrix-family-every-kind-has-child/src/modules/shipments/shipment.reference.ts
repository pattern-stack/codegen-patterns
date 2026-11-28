
import { examplePick } from '@shared/openapi';
import { ShipmentOutputSchema } from './dto/shipment-output.dto';

/**
 * How `shipment` looks when something refers to it (ADR-048 §3): the id. shipment.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const ShipmentReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const ShipmentReferenceSchema = ShipmentOutputSchema.pick({ id: true }).meta({
  example: examplePick(ShipmentOutputSchema, ['id']),
});
