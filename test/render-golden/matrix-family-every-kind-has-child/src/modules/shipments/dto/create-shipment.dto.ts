
import { z } from 'zod';
import { requestInteger, requestSchema } from '@shared/http/request';

// A body holds these keys and no other: one the server sets, or a misspelt one, is refused by name (HTTP-1).
export const CreateShipmentSchema = requestSchema({
  kind: z.never(),
  weight: requestInteger,
})
  // What Swagger's "Try it out" prefills (src/derived/examples/).
  .meta({ example: { weight: 1 } });

export type CreateShipmentDto = z.infer<typeof CreateShipmentSchema>;
