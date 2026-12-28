
import { z } from 'zod';
import { requestInteger, requestSchema } from '@shared/http/request';

// A body holds these keys and no other: one the server sets, or a misspelt one, is refused by name (HTTP-1).
export const CreateParcelSchema = requestSchema({
  kind: z.enum(['loose']),
  weight: requestInteger,
})
  // What Swagger's "Try it out" prefills (src/derived/examples/).
  .meta({ example: { kind: 'loose', weight: 1 } });

export type CreateParcelDto = z.infer<typeof CreateParcelSchema>;
