
import { z } from 'zod';
import { CreateShelfSchema } from './create-shelf.dto';

export const UpdateShelfSchema = CreateShelfSchema.partial().extend({
  // A PATCH leaves an omitted field as it is: these restate the create schema's fields without what only a create says
  // of them, a default (ZOD-1a) or how a number left out is given.
  active: z.boolean().optional(),
  archived: z.boolean().optional(),
})
  // A minimal PATCH is what Swagger's "Try it out" prefills (src/derived/examples/).
  .meta({ example: { label: 'Example label', active: true } });

export type UpdateShelfDto = z.infer<typeof UpdateShelfSchema>;
